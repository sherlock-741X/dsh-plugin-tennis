/** 9 个工具：查询（slots/status/orders）、订阅（plan/fire/watch_tick/abort/token）、定时（schedule）。
 *  三值语义与既有插件一致：status=ok/empty/error，stage 只在 error 分支出现。 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { COURT_NAME, localIsoDate } from './api.js'
import { runRush, runWatchOnce, TokenDeadError } from './engine.js'
import { loadMission, loadSamples, saveToken, deactivateMission, tokenStatus } from './store.js'
import { describeMission, type Scheduler } from './timers.js'
import { dispatchPlan, normalizeTargets, type PlanInput } from './plan.js'
import { makeApi, requireToken, TOKEN_MISSING } from './shared.js'
import type { Config } from './config.js'

type TextBlock = { type: 'text'; text: string }

interface ToolResult {
  [k: string]: JsonValue
  ok: boolean
  status: 'ok' | 'empty' | 'error'
  stage: string
  count: number
  elapsed_ms: number
  text: string
  data: JsonValue
}

const resultOutput = {
  schema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      ok: { type: 'boolean', required: true },
      status: { type: 'string', required: true },
      stage: { type: 'string' },
      count: { type: 'number', required: true },
      elapsed_ms: { type: 'number', required: true },
      text: { type: 'string' },
      data: { type: 'json' },
    },
  },
  render: (_args: unknown, value: unknown): TextBlock[] => [{ type: 'text', text: JSON.stringify(value) }],
} as const

function ok(text: string, data?: unknown, count = 0): ToolResult {
  return { ok: true, status: 'ok', stage: '', count, elapsed_ms: 0, text, data: (data ?? null) as JsonValue }
}

function empty(text: string, data?: unknown): ToolResult {
  return { ok: true, status: 'empty', stage: '', count: 0, elapsed_ms: 0, text, data: (data ?? null) as JsonValue }
}

function fail(stage: string, text: string): ToolResult {
  return { ok: false, status: 'error', stage, count: 0, elapsed_ms: 0, text, data: null }
}

function roundtrip(t0: number, r: ToolResult): ToolResult {
  return { ...r, elapsed_ms: Date.now() - t0 }
}

export function registerTennisTools(ctx: { tools: { register: (t: unknown) => void } }, cfg: Config, scheduler: Scheduler): void {
  const reg = (t: unknown) => ctx.tools.register(t)

  // ---------- 能力 1：查询 ----------

  reg(defineTool({
    name: 'tennis_slots',
    description: '只读：查江南体育中心网球场今/明两天场地空闲。date 省略=明天（与场馆口径一致，只开放今明两天）。返回东/西两片场地按小时段的空闲/已订，以及服务器对时。判读：status=ok 有数据 / empty 无空闲 / error 看 stage（token_invalid=需换 token、bad_input=日期超范围）。',
    parameters: {
      date: { type: 'string', description: '日期 YYYY-MM-DD；省略=明天' },
    },
    output: resultOutput,
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
    async execute(args): Promise<ToolResult> {
      const t0 = Date.now()
      const token = requireToken(cfg)
      if (!token) return fail('config_missing', TOKEN_MISSING)
      const api = makeApi(cfg)
      try {
        const srv = await api.serverNow()
        const date = args.date && args.date.length > 0 ? args.date : localIsoDate(new Date(srv.getTime() + 86400000))
        const slots = await api.slots(date)
        const data: Record<string, unknown> = { date, server_time: srv.toISOString(), courts: {} }
        let freeCount = 0
        for (const pid of [34, 33]) {
          const free: string[] = []
          const booked: string[] = []
          for (const s of slots.values()) {
            if (s.placeId !== pid) continue
            if (s.type === 0) free.push(s.sjName)
            else booked.push(s.sjName)
          }
          free.sort()
          booked.sort()
          freeCount += free.length
          ;(data.courts as Record<string, unknown>)[COURT_NAME[pid]] = { free, booked }
        }
        if (freeCount === 0) return roundtrip(t0, empty(`${date} 无空闲场地`, data))
        return roundtrip(t0, ok(`${date} 空闲时段共 ${freeCount} 个`, data, freeCount))
      } catch (e) {
        if (e instanceof TokenDeadError) return fail('token_invalid', 'token 失效：需重新抓取')
        return fail('api_error', e instanceof Error ? e.message : String(e))
      }
    },
  }))

  reg(defineTool({
    name: 'tennis_status',
    description: '只读：网球订场总览——token 是否存活、会员卡余额、待付款/已付款订单、当前任务、宿主定时器状态（rush 下次开火 / watch 下次探测）。不产生任何写操作。',
    parameters: {},
    output: resultOutput,
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
    async execute(): Promise<ToolResult> {
      const t0 = Date.now()
      const token = requireToken(cfg)
      const mission = loadMission(cfg)
      const data: Record<string, unknown> = {
        token: { ...tokenStatus(cfg), alive: false },
        mission: { ...mission, summary: describeMission(mission) },
        orders: { pending: [], paid: [] },
        balance: null,
        timers: scheduler.status(),
      }
      if (!token) return roundtrip(t0, ok('token 未配置；其余状态见 data', data))
      const api = makeApi(cfg)
      const alive = await api.alive()
      ;(data.token as Record<string, unknown>).alive = alive
      if (!alive) return roundtrip(t0, ok('token 已失效，需重新抓取', data))
      try {
        data.balance = await api.balance(loadSamples(cfg))
      } catch { /* 余额查询失败不阻断 */ }
      try {
        data.orders = { pending: await api.orders('0', loadSamples(cfg)), paid: await api.orders('1', loadSamples(cfg)) }
      } catch { /* 订单查询失败不阻断 */ }
      return roundtrip(t0, ok('状态已刷新', data))
    },
  }))

  reg(defineTool({
    name: 'tennis_orders',
    description: '只读：查订场订单。status 省略=全部（待付款/已付款/退款/失效）。只读，不支付、不取消。',
    parameters: {
      status: { type: 'string', description: '0 待付款 / 1 已付款 / 9 已失效；省略=全部' },
    },
    output: resultOutput,
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
    async execute(args): Promise<ToolResult> {
      const t0 = Date.now()
      const token = requireToken(cfg)
      if (!token) return fail('config_missing', TOKEN_MISSING)
      const api = makeApi(cfg)
      try {
        const statuses = args.status && args.status.length > 0 ? [args.status] : ['0', '1', '2', '3', '4', '9']
        const rows: Array<Record<string, unknown>> = []
        for (const s of statuses) rows.push(...(await api.orders(s, loadSamples(cfg))))
        if (rows.length === 0) return roundtrip(t0, empty('无订单', []))
        return roundtrip(t0, ok(`共 ${rows.length} 条订单`, rows, rows.length))
      } catch (e) {
        return fail('api_error', e instanceof Error ? e.message : String(e))
      }
    },
  }))

  // ---------- 能力 2：订阅 ----------

  reg(defineTool({
    name: 'tennis_plan',
    description: '派发订场任务（写入 missions.json 并自动排程）。mode=rush 定点开抢（每日 fireAt 蹲守；未来日期会在其开放日 D-1 的 09:00 自动开抢），mode=watch 余票捡漏（定时轮询，仅限已开放的今/明）。派发前做三重守卫：目标规则校验、目标日期已有生效订单查重（force 可跳过）、会员卡余额预估。dry=true 时只构造订单不提交。',
    parameters: {
      mode: { type: 'string', required: true, description: 'rush 定点开抢 / watch 余票捡漏' },
      targets: {
        type: 'array',
        required: true,
        description: '目标列表（优先级从上到下）',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            date: { type: 'string', required: true, description: 'YYYY-MM-DD' },
            start: { type: 'string', required: true, description: '开始时刻 HH:MM，如 20:00' },
            hours: { type: 'number', description: '1（默认）或 2' },
            courts: { type: 'array', items: { type: 'string' }, description: '场地优先级，如 ["西","东"]' },
          },
        },
      },
      fireAt: { type: 'string', description: 'rush 开火时刻 HH:MM:SS，默认 08:59:58（09:00 放场前蹲守）' },
      windowSec: { type: 'number', description: 'rush 黄金窗口秒，默认 25' },
      minIntervalSec: { type: 'number', description: 'watch 轮询下限秒，默认 120' },
      maxIntervalSec: { type: 'number', description: 'watch 轮询上限秒，默认 180' },
      leadMin: { type: 'number', description: '提前量分钟：距开场不足此值不再订，默认 60（立即预订/监控共用）' },
      maxOrders: { type: 'number', description: '期望场次（最多成单数，1-9，默认 1）：rush 一次开火内连续抢够即停，watch 达上限即停' },
      until: { type: 'string', description: 'watch 到期时间 ISO，如 2026-12-01T22:00:00' },
      force: { type: 'boolean', description: '跳过查重/覆盖在跑任务' },
      dry: { type: 'boolean', description: 'dry 模式：只构造不提交' },
    },
    output: resultOutput,
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    async execute(args): Promise<ToolResult> {
      const t0 = Date.now()
      if (args.mode !== 'rush' && args.mode !== 'watch') return fail('bad_input', 'mode 只能是 rush 或 watch')
      if (requireToken(cfg) === null) return fail('config_missing', TOKEN_MISSING)
      const parsed = normalizeTargets(args.targets)
      if (parsed.error !== undefined) return fail('bad_input', parsed.error)
      const input: PlanInput = {
        mode: args.mode,
        targets: parsed.targets,
        ...(args.fireAt !== undefined ? { fireAt: args.fireAt } : {}),
        ...(args.windowSec !== undefined ? { windowSec: args.windowSec } : {}),
        ...(args.minIntervalSec !== undefined ? { minIntervalSec: args.minIntervalSec } : {}),
        ...(args.maxIntervalSec !== undefined ? { maxIntervalSec: args.maxIntervalSec } : {}),
        ...(args.leadMin !== undefined ? { leadMin: args.leadMin } : {}),
        ...(args.maxOrders !== undefined ? { maxOrders: args.maxOrders } : {}),
        ...(args.until !== undefined ? { until: args.until } : {}),
        force: args.force === true,
        dry: args.dry === true,
      }
      try {
        const r = await dispatchPlan(cfg, makeApi(cfg), scheduler, input)
        if (!r.ok) return fail(r.stage ?? 'error', r.text)
        return roundtrip(t0, ok(r.text, {
          mission: r.mission ?? null,
          balance: r.balance ?? null,
          cost: r.cost ?? 0,
          nextFire: r.nextFire ?? null,
        }))
      } catch (e) {
        return fail('api_error', e instanceof Error ? e.message : String(e))
      }
    },
  }))

  reg(defineTool({
    name: 'tennis_fire',
    description: '按当前 missions.json 立即执行 rush（不等到 fireAt）。now=true 跳过对时等待直接开火；dry=true 只构造订单不提交。执行结果会写日志并刷新定时器。',
    parameters: {
      now: { type: 'boolean', description: '立即开火（不等待 fireAt）' },
      dry: { type: 'boolean', description: '只构造订单不提交' },
    },
    output: resultOutput,
    timeoutMs: 240000,
    isConcurrencySafe: () => false,
    async execute(args): Promise<ToolResult> {
      const t0 = Date.now()
      const token = requireToken(cfg)
      if (!token) return fail('config_missing', TOKEN_MISSING)
      const m = loadMission(cfg)
      if (m.mission === 'none') return fail('bad_input', '当前没有任务（mission=none）：先 tennis_plan')
      if (m.targets.length === 0) return fail('bad_input', '任务没有 targets')
      const api = makeApi(cfg)
      try {
        const r = await runRush(api, m, {
          dry: args.dry === true || m.mode === 'dry' || cfg.dryRun === true,
          now: args.now === true,
          autoPay: cfg.autoPay !== false,
          earlyMs: Number(cfg.rushEarlyMs ?? 5),
          windowSec: Number(m.rush?.window_s ?? 25),
          log: () => { /* 引擎日志由 timers 侧统一落盘；工具调用只回结果 */ },
        })
        scheduler.refresh()
        const status = r.status === 'ok' ? ok(r.text, { placed: r.placed ?? null }, r.placed ? 1 : 0)
          : r.status === 'empty' ? empty(r.text)
          : r.status === 'skipped' ? empty(r.text, { stage: r.stage })
          : fail(r.stage ?? 'error', r.text)
        return roundtrip(t0, status)
      } catch (e) {
        if (e instanceof TokenDeadError) return fail('token_invalid', 'token 失效：rush 中止（不烧窗口）')
        return fail('engine_error', e instanceof Error ? e.message : String(e))
      }
    },
  }))

  reg(defineTool({
    name: 'tennis_watch_tick',
    description: '对当前任务手动推一轮捡漏探测（等价 watch 的一次 tick，最多下一单）。dry=true 只构造不提交。适合临时补一次探测，不改变定时排程。',
    parameters: {
      dry: { type: 'boolean', description: '只构造订单不提交' },
    },
    output: resultOutput,
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    async execute(args): Promise<ToolResult> {
      const t0 = Date.now()
      const token = requireToken(cfg)
      if (!token) return fail('config_missing', TOKEN_MISSING)
      const m = loadMission(cfg)
      if (m.mission === 'none') return fail('bad_input', '当前没有任务（mission=none）：先 tennis_plan')
      try {
        const r = await runWatchOnce(makeApi(cfg), m, {
          dry: args.dry === true || m.mode === 'dry' || cfg.dryRun === true,
          autoPay: cfg.autoPay !== false,
          maxOrders: Number(cfg.maxOrders ?? 1),
        log: () => { /* 同上 */ },
        })
        if (r.status === 'ok') return roundtrip(t0, ok(r.text, { placed: r.placed ?? null }, 1))
        return roundtrip(t0, empty(r.text))
      } catch (e) {
        if (e instanceof TokenDeadError) return fail('token_invalid', 'token 失效：本轮中止')
        return fail('engine_error', e instanceof Error ? e.message : String(e))
      }
    },
  }))

  reg(defineTool({
    name: 'tennis_abort',
    description: '中止当前任务：把 mission 置为 none 并解除定时排程（防止次日同目标意外复抢）。不取消已下订单。',
    parameters: {
      reason: { type: 'string', description: '中止原因（写入 missions.json 的 done_reason）' },
    },
    output: resultOutput,
    timeoutMs: 15000,
    isConcurrencySafe: () => false,
    async execute(args): Promise<ToolResult> {
      const t0 = Date.now()
      const reason = args.reason && args.reason.length > 0 ? args.reason : '用户中止'
      deactivateMission(cfg, reason)
      scheduler.refresh()
      return roundtrip(t0, ok(`已中止：${reason}（定时排程已解除）`))
    },
  }))

  reg(defineTool({
    name: 'tennis_token',
    description: '管理场馆 token。action=set 写入真实微信客户端抓到的 JWT（只写不打印）；action=check 探测是否存活。token 由微信 code2session 强校验签发，插件不能自造。',
    parameters: {
      action: { type: 'string', required: true, description: 'set 写入 / check 探测' },
      token: { type: 'string', description: 'action=set 时必填：抓到的 JWT 原文' },
    },
    output: resultOutput,
    timeoutMs: 20000,
    isConcurrencySafe: () => false,
    async execute(args): Promise<ToolResult> {
      const t0 = Date.now()
      if (args.action === 'set') {
        const t = (args.token ?? '').trim()
        if (t.length < 20) return fail('bad_input', 'token 太短，疑似不是 JWT（应为一长串 eyJ... 开头）')
        saveToken(cfg, t)
        scheduler.refresh()
        return roundtrip(t0, ok('token 已写入（0600），定时器已重新排程'))
      }
      if (args.action === 'check') {
        const token = requireToken(cfg)
        if (!token) return fail('config_missing', TOKEN_MISSING)
        const alive = await makeApi(cfg).alive()
        return roundtrip(t0, alive ? ok('token 有效') : fail('token_invalid', 'token 已失效，需重新抓取'))
      }
      return fail('bad_input', 'action 只能是 set 或 check')
    },
  }))

  // ---------- 能力 3：定时 ----------

  reg(defineTool({
    name: 'tennis_schedule',
    description: '查看或刷新宿主定时器。action=list 看到 rush 下次开火时刻、watch 下次探测、token 探针状态；action=refresh 按 missions.json 重建排程（改完映射文件或换 token 后用）。定时器随插件卸载自动清理。',
    parameters: {
      action: { type: 'string', description: 'list（默认）/ refresh' },
    },
    output: resultOutput,
    timeoutMs: 15000,
    isConcurrencySafe: () => false,
    async execute(args): Promise<ToolResult> {
      const t0 = Date.now()
      const action = args.action ?? 'list'
      if (action === 'refresh') {
        scheduler.refresh()
        return roundtrip(t0, ok('排程已按当前任务重建', scheduler.status()))
      }
      if (action !== 'list') return fail('bad_input', 'action 只能是 list 或 refresh')
      const st = scheduler.status()
      const m = loadMission(cfg)
      return roundtrip(t0, ok(`定时器状态（任务 ${m.mission}）`, st))
    },
  }))
}
