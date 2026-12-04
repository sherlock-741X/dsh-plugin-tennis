/** 任务派发（工具与页签共用的唯一实现，避免两套守卫逻辑漂移）：
 *  ① 规则校验 ② 生效订单查重 ③ 余额预估 ④ 写 missions.json + 清状态 ⑤ 重建定时排程。 */
import type { Api } from './api.js'
import { loadMission, loadSamples, saveMission, saveState, type Mission, type Target } from './store.js'
import { describeMission, type Scheduler } from './timers.js'
import { targetWarnings, validateTarget } from './engine.js'
import { dateWindow, localIsoDate, openDayOf } from './api.js'
import type { Config } from './config.js'

export interface PlanInput {
  mode: 'rush' | 'watch'
  targets: Target[]
  fireAt?: string
  windowSec?: number
  minIntervalSec?: number
  maxIntervalSec?: number
  leadMin?: number
  /** 期望场次（最多成单数）：rush 一次开火内连续抢、watch 达上限即停。 */
  maxOrders?: number
  until?: string
  force?: boolean
  dry?: boolean
}

export interface PlanResult {
  ok: boolean
  stage?: string
  text: string
  mission?: Mission
  balance?: number | null
  cost?: number
  nextFire?: string | null
  duplicates?: string[]
  notes?: string[]
}

export function normalizeTargets(raw: unknown): { targets: Target[]; error?: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { targets: [], error: 'targets 必须是非空数组' }
  const out: Target[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') return { targets: [], error: 'targets 每项必须是对象' }
    const o = item as Record<string, unknown>
    const t: Target = {
      date: String(o.date ?? ''),
      start: String(o.start ?? ''),
      ...(o.hours !== undefined ? { hours: Number(o.hours) } : {}),
      ...(Array.isArray(o.courts) ? { courts: o.courts.map(String) } : {}),
    }
    const err = validateTarget(t)
    if (err) return { targets: [], error: err }
    out.push(t)
  }
  return { targets: out }
}

export async function dispatchPlan(cfg: Config, api: Api, scheduler: Scheduler, input: PlanInput): Promise<PlanResult> {
  const cur = loadMission(cfg)
  if (input.force !== true && cur.mission !== 'none') {
    return {
      ok: false,
      stage: 'busy',
      text: `已有进行中的 [${cur.mission}] 任务（targets=${cur.targets.length}）；确认替换请带 force=true`,
    }
  }

  const notes: string[] = []
  for (const t of input.targets) notes.push(...targetWarnings(t))

  // 窗口守卫：场馆只放今明两天，watch 只能盯已开放的场次；未来日期只有 rush 有意义。
  let today = ''
  try {
    // 必须用服务器日期：本机时区/时钟与场馆不一致时，今/明判断会错一天。
    today = localIsoDate(await api.serverNow())
  } catch (e) {
    notes.push(`对时失败，跳过日期窗口校验（${e instanceof Error ? e.message : String(e)}）`)
  }
  if (today !== '') {
    const past = input.targets.filter((t) => dateWindow(t.date, today) === 'past')
    if (past.length > 0) return { ok: false, stage: 'past_date', text: `目标日期已过去：${past.map((t) => t.date).join('、')}` }
    const future = input.targets.filter((t) => dateWindow(t.date, today) === 'future')
    if (future.length > 0 && input.mode === 'watch') {
      return {
        ok: false,
        stage: 'not_open_yet',
        text: `未来日期（${future.map((t) => t.date).join('、')}）场馆还没放场，watch 盯不到；请用 rush 预约开抢（开放日 ${[...new Set(future.map((t) => openDayOf(t.date)))].join(' / ')} 09:00）`,
      }
    }
    for (const t of future) notes.push(`预约：${t.date} 于开放日 ${openDayOf(t.date)} ${input.fireAt ?? String(cfg.defaultFireAt ?? '08:59:58')} 自动开抢`)
  }

  const dates = input.targets.map((t) => t.date)
  const duplicates: string[] = []
  try {
    const active = [...(await api.orders('0', loadSamples(cfg))), ...(await api.orders('1', loadSamples(cfg)))]
    for (const o of active) {
      const content = String(o.content ?? o.title ?? '')
      if (dates.some((d) => content.includes(d))) {
        duplicates.push(`[${o.status === 0 ? '待付款' : '已付款'}] ${content} (订单…${String(o.id ?? '').slice(-6)})`)
      }
    }
  } catch (e) {
    notes.push(`查重接口异常（${e instanceof Error ? e.message : String(e)}），已跳过查重`)
  }
  if (duplicates.length > 0 && input.force !== true) {
    return { ok: false, stage: 'duplicate_order', text: `目标日期已有生效订单，疑似重复订场：\n${duplicates.join('\n')}`, duplicates }
  }

  const sessions = Math.max(1, Math.min(9, Number(input.maxOrders ?? cfg.maxOrders ?? 1)))
  let balance: number | null = null
  let cost = 0
  try {
    balance = await api.balance(loadSamples(cfg))
    // 费用按「最贵的那个目标单价 × 期望场次」估上界（宁高不宁低，好在余额不足时提醒）。
    let perOrder = 0
    for (const t of input.targets) {
      const h0 = parseInt(t.start.split(':')[0], 10)
      const rate = h0 >= 18 ? 80 : 50
      perOrder = Math.max(perOrder, rate * Number(t.hours ?? 1))
    }
    cost = perOrder * sessions
  } catch (e) {
    notes.push(`余额查询跳过（${e instanceof Error ? e.message : String(e)}）`)
  }

  const mission: Mission = {
    mode: input.dry === true ? 'dry' : 'go',
    mission: input.mode,
    targets: input.targets,
    rush: { fire_at: input.fireAt ?? String(cfg.defaultFireAt ?? '08:59:58'), window_s: input.windowSec ?? 25 },
    watch: {
      interval_s: [input.minIntervalSec ?? Number(cfg.watchMinSec ?? 120), input.maxIntervalSec ?? Number(cfg.watchMaxSec ?? 180)],
      max_orders: sessions,
      until: input.until ?? null,
      lead_min: input.leadMin ?? Number(cfg.bookLeadMin ?? 60),
    },
  }
  saveMission(cfg, mission)
  saveState(cfg, { orders: 0 })
  scheduler.refresh()

  const lines = [`✓ 任务已派发：${mission.mission}/${mission.mode}`, ...describeMission(mission).slice(1)]
  if (sessions > 1) lines.push(`场次：期望 ${sessions} 场（${input.targets.length} 个候选目标，抢够即停）`)
  if (balance !== null) {
    const mark = balance >= cost ? '✓充足' : '⚠️不足！到时自动支付会失败，请先充值或准备 3 分钟内手动付'
    lines.push(`余额：会员卡 ¥${balance.toFixed(0)} | 本次预估 ¥${cost} ${mark}`)
  }
  if (duplicates.length > 0) lines.push(`⚠️ 已按要求跳过查重，注意可能重复：\n${duplicates.join('\n')}`)
  for (const n of notes) lines.push(`· ${n}`)

  return {
    ok: true,
    text: lines.join('\n'),
    mission,
    balance,
    cost,
    nextFire: scheduler.status().rush.nextAt ?? null,
    duplicates,
    notes,
  }
}
