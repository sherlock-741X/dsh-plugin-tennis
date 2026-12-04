/** 订场引擎（纯 TS 移植 tennis.py v2）：目标校验/匹配、下单+自动支付、rush 定点开火、watch 捡漏。
 *  语义保持：一场=1小时；晚场 2 小时起点非 18:00/20:00 只软提示；票池开放但目标连续 8s 不可订 → 提前收枪。 */
import { Api, COURT, EVENING_STARTS, dateWindow, hhPlus, localIsoDate, openDayOf, sjNameOf, slotKey, type Slot, type SlotIndex } from './api.js'
import { isTokenDead } from './http.js'
import { loadSamples, loadState, saveState, type Mission, type Target } from './store.js'

export class TokenDeadError extends Error {}

export interface BookOutcome {
  oid: string | null
  desc: string
}

export interface RushOptions {
  dry: boolean
  now?: boolean
  autoPay: boolean
  earlyMs?: number
  windowSec?: number
  dataDir?: string
  log: (msg: string, event?: boolean) => void
}

export interface RushResult {
  ok: boolean
  status: 'ok' | 'empty' | 'error' | 'skipped'
  stage?: string
  placed?: BookOutcome
  text: string
  elapsed_ms: number
}

export interface BookNowOptions {
  dry: boolean
  autoPay: boolean
  dataDir?: string
  /** 入场门槛：距开场不足该分钟数就拒绝下单（默认 60）。 */
  leadMin?: number
  log: (msg: string, event?: boolean) => void
}

export interface BookNowResult {
  ok: boolean
  status: 'ok' | 'taken' | 'error'
  placed?: BookOutcome
  text: string
  elapsed_ms: number
}

export interface WatchResult {
  ok: boolean
  status: 'ok' | 'empty' | 'error' | 'skipped'
  placed?: BookOutcome
  text: string
  elapsed_ms: number
}

export function validateTarget(t: Target): string | null {
  const hours = Number(t.hours ?? 1)
  if (!t.date || !/^\d{4}-\d{2}-\d{2}$/.test(t.date)) return `date 非法: ${t.date}`
  if (!t.start || !/^\d{1,2}:\d{2}$/.test(t.start)) return `start 非法: ${t.start}`
  if (!Number.isInteger(hours) || hours < 1 || hours > 2) return `hours 仅支持 1 或 2，当前 ${t.hours}`
  const h = parseInt(t.start.split(':')[0], 10)
  if (h + hours > 22) return `${t.start}x${hours}h 超出 22:00 闭馆`
  if (h >= 18 && hours === 2 && !EVENING_STARTS.has(t.start)) {
    // 软提示，不拒绝（服务端 API 实测接受任意组合）
  }
  return null
}

export function targetWarnings(t: Target): string[] {
  const hours = Number(t.hours ?? 1)
  const h = parseInt(t.start.split(':')[0], 10)
  const out: string[] = []
  if (h >= 18 && hours === 2 && !EVENING_STARTS.has(t.start)) {
    out.push(`提示：${t.start}x2h 非标准组合（小程序 UI 只认 18:00/20:00 起），API 大概率接受`)
  }
  return out
}

/** 按 targets 优先级顺序找第一个全空闲的目标；场内按 courts 顺序。 */
export function findTarget(slots: SlotIndex, targets: Target[], log: (m: string, e?: boolean) => void): { target: Target; svs: Slot[] } | null {
  for (const t of targets) {
    const err = validateTarget(t)
    if (err) {
      log(`目标 ${JSON.stringify(t)} 违规跳过：${err}`)
      continue
    }
    const need = needsOf(t)
    for (const c of courtsOf(t)) {
      const pid = COURT[c]
      if (pid === undefined) continue
      const svs = need.map((a) => slots.get(slotKey(pid, sjNameOf(a))))
      if (svs.length > 0 && svs.every((s): boolean => s !== undefined && s.type === 0)) {
        return { target: t, svs: svs.filter((s): s is Slot => s !== undefined) }
      }
    }
  }
  return null
}

export function needsOf(t: Target): string[] {
  const out: string[] = []
  let hh = t.start
  for (let i = 0; i < Number(t.hours ?? 1); i += 1) {
    out.push(hh)
    hh = hhPlus(hh)
  }
  return out
}

export function courtsOf(t: Target): string[] {
  const c = Array.isArray(t.courts) && t.courts.length > 0 ? t.courts : ['西', '东']
  return c
}

/** 下单 + 自动支付。返回订单号与人类可读描述。 */
export async function executeBook(api: Api, svs: Slot[], dry: boolean, autoPay: boolean, dataDir?: string): Promise<BookOutcome> {
  const first = svs[0]
  const span = `${String(first.sjName).split('-')[0]}~${String(svs[svs.length - 1].sjName).split('-')[1]}`
  const court = String(first.placeName ?? '')
  if (dry) return { oid: null, desc: `[dry] ${court}${span} 订单构造OK(未提交)` }
  const r = await api.book(svs, loadSamples({ dataDir }))
  if (r.code !== 200) return { oid: null, desc: `下单失败:${String(r.message ?? '')}` }
  const result = (r.result ?? {}) as Record<string, unknown>
  const oid = String(result.id ?? '')
  if (!oid) return { oid: null, desc: '下单返回缺少订单号' }
  if (!autoPay) return { oid, desc: `${court}${span} 下单OK(未自动支付) → 3分钟内手动付` }
  try {
    const pr = await api.pay(oid, first.classCode)
    if (pr.code === 200) return { oid, desc: `${court}${span} 下单+自动支付✅` }
    const deadline = String(result.countDownNum ?? '')
    return { oid, desc: `${court}${span} 下单OK但支付失败:${String(pr.message ?? '')} → 3分钟内手动付，截止${deadline}` }
  } catch (e) {
    const deadline = String(result.countDownNum ?? '')
    return { oid, desc: `${court}${span} 下单OK但支付异常:${e instanceof Error ? e.message : String(e)} → 3分钟内手动付，截止${deadline}` }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.max(0, ms)))

/** 一条 target 的唯一键：日期+时段+首选场地。
 *  带场地是为了「同一时段东/西各抢一场」——抢走西边不能把东边那条也判成已处理。 */
function targetKeyOf(t: Target): string {
  return `${t.date}|${t.start}|${(t.courts ?? [])[0] ?? ''}`
}

/** rush：对时 → 定点开火 → 黄金窗口快打 + 续抢，直到抢到 / 被抢空 / 硬上限。 */
/** 目标在「开抢时刻」是否已经处在可抢窗口：场馆只放今明两天，D 日场次的开放日 = D-1。
 *  rush 定时每天都会唤醒，早于开放日就该安静跳过（而不是报错、更不能 deactivate 任务）。 */
export function rushWindowOf(targets: Target[], today: string): { ready: Target[]; waiting: Target[] } {
  const ready: Target[] = []
  const waiting: Target[] = []
  for (const t of targets) {
    const w = dateWindow(t.date, today)
    if (w === 'today' || w === 'tomorrow') ready.push(t)
    else waiting.push(t)
  }
  return { ready, waiting }
}

/** rush：对时 → 定点开火 → 黄金窗口快打 + 续抢，直到抢到 / 被抢空 / 硬上限。 */
export async function runRush(api: Api, m: Mission, opts: RushOptions): Promise<RushResult> {
  const t0 = Date.now()
  const log = opts.log
  if (m.targets.length === 0) return { ok: false, status: 'error', stage: 'bad_input', text: '任务没有 targets', elapsed_ms: 0 }
  if (!(await api.alive())) throw new TokenDeadError('token 失效，rush 中止')

  // ① 先判窗口：只抢今天/明天（已开放）的目标；更远的日期等到开放日那天再抢。
  const server0 = await api.serverNow()
  const today0 = localIsoDate(server0)
  const { ready, waiting } = rushWindowOf(m.targets, today0)
  if (ready.length === 0) {
    const days = [...new Set(waiting.map((t) => openDayOf(t.date)))].join(' / ')
    return {
      ok: true,
      status: 'skipped',
      stage: 'not_open_yet',
      text: `目标 ${waiting.map((t) => t.date).join('、')} 尚未开放（场馆只放今明），开放日 ${days} 09:00 再抢`,
      elapsed_ms: Date.now() - t0,
    }
  }

  const fireAt = m.rush?.fire_at ?? '09:00:00'
  const windowSec = Math.max(1, Math.min(180, Number(opts.windowSec ?? m.rush?.window_s ?? 25)))
  if (!opts.now) {
    const server = await api.serverNow()
    const offset = server.getTime() - Date.now()
    const [hh, mm, ss = '0'] = fireAt.split(':')
    const fire = new Date(server)
    fire.setHours(parseInt(hh, 10), parseInt(mm, 10), parseInt(ss, 10), 0)
    const target = fire.getTime() - offset - Number(opts.earlyMs ?? 5)
    const wait = target - Date.now()
    if (wait < -windowSec * 1000) {
      return { ok: false, status: 'skipped', stage: 'fire_passed', text: `开火时刻 ${fireAt} 已过（偏移 ${(offset / 1000).toFixed(2)}s），今日跳过`, elapsed_ms: Date.now() - t0 }
    }
    log(`服务器偏移 ${(offset / 1000).toFixed(2)}s，本地开火 ${new Date(target).toISOString()}（${fireAt}）`)
    if (wait > 1200) await sleep(wait - 1000)
    while (Date.now() < target - 8) await sleep(Math.min(200, target - Date.now() - 8))
    while (Date.now() < target) await sleep(1)
  }

  const tGold = Date.now() + windowSec * 1000
  const tHard = Date.now() + Math.max(windowSec, 180) * 1000
  const poolOpenSeen = new Map<string, boolean>()
  let goneSince: number | null = null
  const dates = [...new Set(ready.map((t) => t.date))]
  const state = loadState({ dataDir: opts.dataDir })
  // 期望场次：一次开火内连续成单，直到抢够 or 窗口内确实没票（8s 收枪）。
  const maxOrders = Math.max(1, Math.min(9, Number(m.watch?.max_orders ?? 1)))
  const placed: BookOutcome[] = []
  const doneKeys = new Set<string>()
  let stateOrders = state.orders
  while (Date.now() < tHard && placed.length < maxOrders) {
    try {
      // 多日期目标：逐日取场地（今/明最多两次请求），命中即下单。
      let hit: { target: Target; svs: Slot[] } | null = null
      for (const d of dates) {
        const slots = await api.slots(d)
        const hasFree = [...slots.values()].some((s) => s && s.type === 0)
        if (hasFree) poolOpenSeen.set(d, true)
        const todo = ready.filter((t) => t.date === d && !doneKeys.has(targetKeyOf(t)))
        hit = findTarget(slots, todo, log)
        if (hit !== null) break
      }
      if (hit !== null) {
        goneSince = null
        const out = await executeBook(api, hit.svs, opts.dry, opts.autoPay, opts.dataDir)
        log(`${out.desc} 订单号=${out.oid ?? '-'}`, true)
        if (opts.dry) {
          placed.push(out)
          break
        }
        if (out.oid) {
          placed.push(out)
          doneKeys.add(targetKeyOf(hit.target))
          stateOrders += 1
          saveState({ dataDir: opts.dataDir }, { ...state, orders: stateOrders })
          if (placed.length >= maxOrders) break
          await sleep(300)
          continue
        }
        await sleep(200)
      } else if (poolOpenSeen.size > 0) {
        goneSince ??= Date.now()
        if (Date.now() - goneSince > 8000) {
          log('目标时段已被抢空（票池开放但目标连续 8s 不可订），提前收枪', true)
          break
        }
      }
    } catch (e) {
      if (isTokenDead(e)) throw new TokenDeadError('token 失效，rush 提前中止（不烧窗口）')
      log(`重试：${e instanceof Error ? e.message : String(e)}`)
      await sleep(200)
      continue
    }
    await sleep(Date.now() < tGold ? 150 : 1000)
  }
  if (placed.length > 0) {
    const head = opts.dry ? 'rush dry 结果' : `已抢 ${placed.length}/${maxOrders} 场`
    const text = `${head}：${placed.map((p) => p.desc).join('；')}`
    log(text, true)
    return { ok: true, status: 'ok', placed: placed[0], text, elapsed_ms: Date.now() - t0 }
  }
  const text = `rush 结束（${windowSec}s 黄金窗口 + 续抢），未抢到目标`
  log(`${text}`, true)
  return { ok: true, status: 'empty', stage: 'not_grabbed', text, elapsed_ms: Date.now() - t0 }
}

/** watch 单次探测（供定时器与工具复用）：最多下一单。 */
export async function runWatchOnce(api: Api, m: Mission, opts: { dry: boolean; autoPay: boolean; maxOrders?: number; leadMin?: number; dataDir?: string; log: (m: string, e?: boolean) => void }): Promise<WatchResult> {
  const t0 = Date.now()
  const log = opts.log
  const maxOrders = opts.maxOrders ?? Number(m.watch?.max_orders ?? 1)
  const leadMin = Number(opts.leadMin ?? m.watch?.lead_min ?? 60)
  const st = loadState({ dataDir: opts.dataDir })
  if (st.orders >= maxOrders) return { ok: true, status: 'empty', text: `已达 maxOrders=${maxOrders}，watch 结束`, elapsed_ms: 0 }
  for (const t of m.targets) {
    const startDt = new Date(`${t.date}T${t.start.length === 5 ? t.start : t.start}:00`)
    if (Number.isNaN(startDt.getTime())) continue
    if (Date.now() >= startDt.getTime() - leadMin * 60_000) continue
    let slots: SlotIndex
    try {
      slots = await api.slots(t.date)
    } catch (e) {
      if (isTokenDead(e)) throw new TokenDeadError('token 失效，watch 中止')
      log(`查询失败：${e instanceof Error ? e.message : String(e)}`)
      continue
    }
    const hit = findTarget(slots, [t], log)
    if (!hit) continue
    const out = await executeBook(api, hit.svs, opts.dry, opts.autoPay, opts.dataDir)
    log(`${out.desc} 订单号=${out.oid ?? '-'}`, true)
    if (out.oid || opts.dry) {
      if (!opts.dry) saveState({ dataDir: opts.dataDir }, { ...st, orders: st.orders + 1 })
      return { ok: true, status: 'ok', placed: out, text: out.desc, elapsed_ms: Date.now() - t0 }
    }
  }
  return { ok: true, status: 'empty', text: '本轮无空闲目标', elapsed_ms: Date.now() - t0 }
}

/** 立即预订（用户点「马上订」）：只在「此刻确实空闲」时下单，不排任何定时器。
 *  与 watch 的区别：watch 是长期轮询等退单；这里是单次动作，失败即回报「已被订走」。 */
export async function bookNow(api: Api, target: Target, opts: BookNowOptions): Promise<BookNowResult> {
  const t0 = Date.now()
  const log = opts.log
  const err = validateTarget(target)
  if (err !== null) return { ok: false, status: 'error', text: err, elapsed_ms: 0 }
  const leadMin = Number(opts.leadMin ?? 60)
  const startMs = new Date(`${target.date}T${String(target.start).padStart(5, '0')}:00`).getTime()
  if (Number.isFinite(startMs) && Date.now() >= startMs - leadMin * 60_000) {
    const mins = Math.round((startMs - Date.now()) / 60_000)
    return {
      ok: false,
      status: 'error',
      text: mins <= 0 ? `${target.date} ${target.start} 已开场，不能再下单` : `距开场仅 ${mins} 分钟（<${leadMin} 分钟入场门槛），建议改用监控/预约`,
      elapsed_ms: Date.now() - t0,
    }
  }
  let slots: SlotIndex
  try {
    slots = await api.slots(target.date)
  } catch (e) {
    if (isTokenDead(e)) throw new TokenDeadError('token 失效，立即预订中止')
    return { ok: false, status: 'error', text: `取场地失败：${e instanceof Error ? e.message : String(e)}`, elapsed_ms: Date.now() - t0 }
  }
  const hit = findTarget(slots, [target], log)
  if (hit === null) {
    return {
      ok: false,
      status: 'taken',
      text: `${target.date} ${target.start} ${courtsOf(target).join('/')}边 已不可订（可能刚被订走）→ 可改用监控模式等退单`,
      elapsed_ms: Date.now() - t0,
    }
  }
  const out = await executeBook(api, hit.svs, opts.dry, opts.autoPay, opts.dataDir)
  log(`立即预订：${out.desc} 订单号=${out.oid ?? '-'}`, true)
  return { ok: out.oid !== null || opts.dry, status: 'ok', placed: out, text: out.desc, elapsed_ms: Date.now() - t0 }
}

/** 计算下一个 rush 开火时刻（服务器时对齐），返回本地时间戳。 */
export function nextFireTs(serverNow: Date, fireAt: string, earlyMs = 5): number {
  const offset = serverNow.getTime() - Date.now()
  const [hh, mm, ss = '0'] = fireAt.split(':')
  const fire = new Date(serverNow)
  fire.setHours(parseInt(hh, 10), parseInt(mm, 10), parseInt(ss, 10), 0)
  let target = fire.getTime() - offset - earlyMs
  if (target < Date.now() - 1000) target += 24 * 3600 * 1000
  return target
}

export { localIsoDate }
