/** 页签宿主半边路由（同源 /api/dsh-plugin-tennis/*）：只做数据聚合与动作转发，
 *  写盘一律经 store 原子写，业务守卫复用 plan.ts，不重复实现第二套逻辑。 */
import { COURT_NAME, localIsoDate, openDayOf, priceOf, SLOT_ROWS, type Slot } from './api.js'
import { bookNow, runRush, runWatchOnce, TokenDeadError } from './engine.js'
import { dispatchPlan, normalizeTargets, type PlanInput } from './plan.js'
import {
  deactivateMission, loadMission, loadSamples, loadToken, saveToken, tokenStatus, type Target,
} from './store.js'
import { describeMission, type Scheduler } from './timers.js'
import { jsonResponse, makeApi, readJsonBody, requireToken } from './shared.js'
import type { Config } from './config.js'

type CourtTable = { free: string[]; booked: string[] }
type CourtsView = Record<string, { 东: CourtTable; 西: CourtTable }>

function summarize(slots: Map<string, Slot>): { 东: CourtTable; 西: CourtTable } {
  const out: { 东: CourtTable; 西: CourtTable } = { 东: { free: [], booked: [] }, 西: { free: [], booked: [] } }
  for (const s of slots.values()) {
    const name = COURT_NAME[s.placeId]
    if (name !== '东' && name !== '西') continue
    if (s.type === 0) out[name].free.push(s.sjName)
    else out[name].booked.push(s.sjName)
  }
  const byHour = (a: string, b: string): number => parseInt(a, 10) - parseInt(b, 10)
  out.东.free.sort(byHour)
  out.东.booked.sort(byHour)
  out.西.free.sort(byHour)
  out.西.booked.sort(byHour)
  return out
}

function trimOrder(o: Record<string, unknown>): Record<string, unknown> {
  return {
    id: o.id ?? null,
    status: o.status ?? null,
    content: o.content ?? o.title ?? '',
    payMoney: o.payMoney ?? null,
    createTime: o.createTime ?? '',
  }
}

/** 页签首屏数据：token / 余额 / 今明两天场地 / 任务 / 定时器 / 订单。 */
export async function buildOverview(cfg: Config, scheduler: Scheduler): Promise<Record<string, unknown>> {
  const mission = loadMission(cfg)
  const leadMin = Number(cfg.bookLeadMin ?? 60)
  const advanceDays = Math.max(1, Math.min(30, Number(cfg.advanceDays ?? 7)))
  const out: Record<string, unknown> = {
    now: new Date().toISOString(),
    token: { ...tokenStatus(cfg), alive: null as boolean | null },
    balance: null,
    courts: {} as CourtsView,
    dates: [] as string[],
    /** 固定时段行（营业 8:00-22:00），空场地也要能画表。 */
    hours: SLOT_ROWS,
    prices: Object.fromEntries(SLOT_ROWS.map((h) => [h, priceOf(h)])),
    rules: {
      leadMin,
      advanceDays,
      fireAt: String(cfg.defaultFireAt ?? '08:59:58'),
      autoPay: cfg.autoPay !== false,
      courts: ['东', '西'],
    },
    calendar: [] as Array<Record<string, unknown>>,
    mission,
    missionLines: describeMission(mission),
    timers: scheduler.status(),
    orders: { pending: [] as unknown[], paid: [] as unknown[] },
    errors: [] as string[],
  }
  const errors = out.errors as string[]
  const token = loadToken(cfg)
  if (token.length === 0) {
    errors.push('token_missing')
    return out
  }
  const api = makeApi(cfg)
  const alive = await api.alive()
  ;(out.token as Record<string, unknown>).alive = alive
  if (!alive) {
    errors.push('token_invalid')
    return out
  }
  try {
    const srv = await api.serverNow()
    out.serverTime = srv.toISOString()
    const today = localIsoDate(srv)
    const tomorrow = localIsoDate(new Date(srv.getTime() + 86400_000))
    out.dates = [today, tomorrow]
    // 「预约开抢」用的日历：今/明已开放，其余是未来日期（开放日 = 前一天 09:00）。
    const cal: Array<Record<string, unknown>> = []
    for (let i = 0; i < advanceDays; i += 1) {
      const d = new Date(`${today}T00:00:00`)
      d.setDate(d.getDate() + i)
      const date = localIsoDate(d)
      cal.push({
        date,
        weekday: '日一二三四五六'[d.getDay()],
        state: i === 0 ? 'today' : i === 1 ? 'tomorrow' : 'future',
        openDay: openDayOf(date),
      })
    }
    out.calendar = cal
    const courts = out.courts as CourtsView
    for (const d of [today, tomorrow]) {
      try {
        courts[d] = summarize(await api.slots(d))
      } catch (e) {
        errors.push(`slots ${d}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  } catch (e) {
    errors.push(`server_time: ${e instanceof Error ? e.message : String(e)}`)
  }
  try {
    out.balance = await api.balance(loadSamples(cfg))
  } catch {
    errors.push('balance')
  }
  try {
    out.orders = {
      pending: (await api.orders('0', loadSamples(cfg))).map(trimOrder),
      paid: (await api.orders('1', loadSamples(cfg))).map(trimOrder),
    }
  } catch {
    errors.push('orders')
  }
  return out
}

export function registerTennisRoutes(
  ctx: { inject: (deps: string[], cb: (cctx: unknown) => void) => void },
  cfg: Config,
  scheduler: Scheduler,
): void {
  ctx.inject(['connection'], (cctxRaw: unknown) => {
    const cctx = cctxRaw as {
      effect: (fn: () => () => void, label?: string) => unknown
      connection?: { fetch?: { register?: (def: Record<string, unknown>) => unknown } }
    }
    const register = cctx.connection?.fetch?.register
    if (typeof register !== 'function') {
      // 静默跳过会让页签拿到 404/空响应（浏览器侧只报 "Unexpected end of JSON input"），
      // 这类失败必须显式可见。
      console.warn('[dsh-plugin-tennis] connection 服务不可用：/api 路由未注册，页签将无法取数')
      return
    }
    const reg = (def: Record<string, unknown>): void => {
      cctx.effect(() => { register.call(null, def); return () => {} }, 'tennis: ' + String(def.path))
    }

    // ① 首屏聚合（只读）
    reg({
      path: '/api/dsh-plugin-tennis/overview',
      methods: ['GET'],
      // 必填，GET 也不例外：宿主 bridge 只在 requestBody === 'buffered' 时走
      // 「无 body 组 Request」的分支；缺省会落到 streaming 分支，用 GET + 流式 body
      // 组 Request 直接抛 TypeError（Request with GET/HEAD method cannot have body），
      // 宿主随即回 400 + 空 body，页签侧表现为 "Unexpected end of JSON input"。
      requestBody: 'buffered',
      fetch: async () => {
        try {
          return jsonResponse(200, await buildOverview(cfg, scheduler))
        } catch (e) {
          return jsonResponse(500, { error: e instanceof Error ? e.message : String(e) })
        }
      },
    })

    // ② 派发任务
    reg({
      path: '/api/dsh-plugin-tennis/plan',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request: Request) => {
        const body = await readJsonBody(request)
        if (body === null) return jsonResponse(400, { error: '请求体不是合法 JSON' })
        const mode = body.mode === 'watch' ? 'watch' : 'rush'
        const token = requireToken(cfg)
        if (token === null) return jsonResponse(400, { error: 'token 未配置' })
        const rawTargets = Array.isArray(body.targets)
          ? body.targets
          : [{ date: body.date, start: body.start, hours: body.hours, courts: body.court ? [body.court] : undefined }]
        const parsed = normalizeTargets(rawTargets)
        if (parsed.error !== undefined) return jsonResponse(400, { error: parsed.error })
        const input: PlanInput = {
          mode,
          targets: parsed.targets as Target[],
          ...(typeof body.fireAt === 'string' ? { fireAt: body.fireAt } : {}),
          ...(typeof body.windowSec === 'number' ? { windowSec: body.windowSec } : {}),
          ...(typeof body.maxOrders === 'number' ? { maxOrders: body.maxOrders } : {}),
          ...(typeof body.leadMin === 'number' ? { leadMin: body.leadMin } : {}),
          dry: body.dry === true,
          force: body.force === true,
        }
        try {
          const r = await dispatchPlan(cfg, makeApi(cfg), scheduler, input)
          return jsonResponse(r.ok ? 200 : 400, r)
        } catch (e) {
          return jsonResponse(500, { error: e instanceof Error ? e.message : String(e) })
        }
      },
    })

    // ③ 动作：立即开火 / 推一轮捡漏 / 中止 / 重排 / token 探测
    reg({
      path: '/api/dsh-plugin-tennis/action',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request: Request) => {
        const body = await readJsonBody(request)
        if (body === null) return jsonResponse(400, { error: '请求体不是合法 JSON' })
        const action = String(body.action ?? '')
        const dry = body.dry === true
        const token = requireToken(cfg)
        if (token === null && action !== 'abort' && action !== 'refresh') {
          return jsonResponse(400, { error: 'token 未配置' })
        }
        const api = makeApi(cfg)
        const m = loadMission(cfg)
        try {
          if (action === 'refresh') {
            scheduler.refresh()
            return jsonResponse(200, { ok: true, text: '排程已重建', timers: scheduler.status() })
          }
          if (action === 'abort') {
            deactivateMission(cfg, String(body.reason ?? '页签中止'))
            scheduler.refresh()
            return jsonResponse(200, { ok: true, text: '已中止，排程已解除' })
          }
          if (action === 'token_check') {
            const alive = await api.alive()
            return jsonResponse(200, { ok: alive, text: alive ? 'token 有效' : 'token 已失效' })
          }
          if (m.mission === 'none' && action !== 'book') return jsonResponse(400, { error: '当前没有任务，先派发' })
          if (action === 'fire') {
            const r = await runRush(api, m, {
              dry: dry || m.mode === 'dry' || cfg.dryRun === true,
              now: body.now === true,
              autoPay: cfg.autoPay !== false,
              earlyMs: Number(cfg.rushEarlyMs ?? 5),
              windowSec: Number(m.rush?.window_s ?? 25),
              dataDir: cfg.dataDir,
              log: () => { /* 日志由定时器侧统一落盘 */ },
            })
            scheduler.refresh()
            return jsonResponse(200, { ok: r.status === 'ok', status: r.status, text: r.text })
          }
          if (action === 'book') {
            const rawTargets = [{
              date: String(body.date ?? ''),
              start: String(body.start ?? ''),
              hours: Number(body.hours ?? 1),
              courts: Array.isArray(body.courts) ? body.courts.map(String) : (body.court !== undefined ? [String(body.court)] : undefined),
            }]
            const parsed = normalizeTargets(rawTargets)
            if (parsed.error !== undefined) return jsonResponse(400, { error: parsed.error })
            const t = parsed.targets[0]
            // 用服务器时间判断（本机时钟偏了也不能误下已开场的场次）。
            let nowMs = Date.now()
            try { nowMs = (await api.serverNow()).getTime() } catch { /* 取不到就用本机时间 */ }
            const startMs = new Date(`${t.date}T${String(t.start).padStart(5, '0')}:00`).getTime()
            const leadMs = Number(cfg.bookLeadMin ?? 60) * 60_000
            if (Number.isFinite(startMs) && nowMs > startMs - leadMs) {
              const mins = Math.round((startMs - nowMs) / 60_000)
              return jsonResponse(400, {
                error: mins <= 0
                  ? `${t.date} ${t.start} 已开场，不能再订`
                  : `距开场仅 ${mins} 分钟（<${Number(cfg.bookLeadMin ?? 60)} 分钟入场门槛），建议改用监控/预约`,
              })
            }
            const r = await bookNow(api, t, {
              dry: dry || m.mode === 'dry' || cfg.dryRun === true,
              autoPay: cfg.autoPay !== false,
              dataDir: cfg.dataDir,
              leadMin: Number(cfg.bookLeadMin ?? 60),
              log: () => { /* 日志由定时器侧统一落盘 */ },
            })
            scheduler.refresh()
            return jsonResponse(r.ok ? 200 : 400, { ok: r.ok, status: r.status, text: r.text })
          }
          if (action === 'tick') {
            const r = await runWatchOnce(api, m, {
              dry: dry || m.mode === 'dry' || cfg.dryRun === true,
              autoPay: cfg.autoPay !== false,
              maxOrders: Number(cfg.maxOrders ?? 1),
              dataDir: cfg.dataDir,
              log: () => { /* 同上 */ },
            })
            return jsonResponse(200, { ok: true, status: r.status, text: r.text })
          }
          return jsonResponse(400, { error: `未知动作: ${action}` })
        } catch (e) {
          if (e instanceof TokenDeadError) return jsonResponse(400, { error: 'token 失效：需重新抓取' })
          return jsonResponse(500, { error: e instanceof Error ? e.message : String(e) })
        }
      },
    })

    // ④ 写入 token（只写不打印）
    reg({
      path: '/api/dsh-plugin-tennis/token',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request: Request) => {
        const body = await readJsonBody(request)
        if (body === null) return jsonResponse(400, { error: '请求体不是合法 JSON' })
        const t = typeof body.token === 'string' ? body.token.trim() : ''
        if (t.length < 20) return jsonResponse(400, { error: 'token 太短，疑似不是 JWT' })
        saveToken(cfg, t)
        scheduler.refresh()
        return jsonResponse(200, { ok: true, text: 'token 已写入' })
      },
    })
  })
}
