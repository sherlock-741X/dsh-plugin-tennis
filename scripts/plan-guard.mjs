/** 派发守卫离线自检（无网络、无宿主，数据写临时目录）：
 *  ① 未来日期 + watch → 必须拒绝并提示改 rush
 *  ② 未来日期 + rush → 允许，且给出开放日（D-1）提示
 *  ③ 过去日期 → 拒绝
 *  ④ rushWindowOf：只把 今/明 算作「可抢」，其余进 waiting
 *  ⑤ bookNow：已开场/不足入场门槛 → 直接拒绝，不打网络
 *  用法：node scripts/plan-guard.mjs */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dispatchPlan } from '../lib/plan.js'
import { bookNow, runRush, rushWindowOf } from '../lib/engine.js'

const dataDir = mkdtempSync(join(tmpdir(), 'tennis-guard-'))
const cfg = {
  dataDir,
  baseUrl: 'https://jntyzx.cn:8443/GYM-JN',
  defaultFireAt: '08:59:58',
  bookLeadMin: 60,
  maxOrders: 1,
  watchMinSec: 120,
  watchMaxSec: 180,
  dryRun: true,
  autoPay: false,
}
const scheduler = {
  refresh() {},
  status: () => ({ busy: null, rush: {}, watch: {}, token: {} }),
}

const SERVER_NOW = new Date('2026-11-26T15:38:00Z') // 本地 = 2026-11-26 23:38（Asia/Shanghai）
const api = {
  async serverNow() { return SERVER_NOW },
  async orders() { return [] },
  async balance() { return 880 },
  async alive() { return true },
  async slots() { throw new Error('不该走到网络') },
}

const TODAY = '2026-11-26'
const TOMORROW = '2026-11-27'
const FUTURE = '2026-12-01'
const PAST = '2026-11-20'

let fail = 0
const check = (name, cond, detail = '') => {
  console.log(`${cond ? '✓' : '✗'} ${name}${detail === '' ? '' : ` — ${detail}`}`)
  if (!cond) fail = 1
}

// ① watch + 未来日期
const r1 = await dispatchPlan(cfg, api, scheduler, { mode: 'watch', targets: [{ date: FUTURE, start: '20:00' }] })
check('watch + 未来日期被拒', r1.ok === false && r1.stage === 'not_open_yet', r1.text.slice(0, 60))

// ② rush + 未来日期
const r2 = await dispatchPlan(cfg, api, scheduler, {
  mode: 'rush', targets: [{ date: FUTURE, start: '20:00', courts: ['西'] }], force: true, dry: true,
})
check('rush + 未来日期允许', r2.ok === true, r2.text.split('\n')[0])
check('并给出开放日提示', (r2.notes ?? []).some((n) => n.includes('开放日 2026-11-30')), JSON.stringify(r2.notes ?? []))
check('默认开抢时刻 = 08:59:58', r2.mission?.rush?.fire_at === '08:59:58', String(r2.mission?.rush?.fire_at))

// ③ 过去日期
const r3 = await dispatchPlan(cfg, api, scheduler, { mode: 'rush', targets: [{ date: PAST, start: '20:00' }], force: true })
check('过去日期被拒', r3.ok === false && r3.stage === 'past_date', r3.text)

// ④ 窗口划分
const w = rushWindowOf(
  [{ date: TODAY, start: '20:00' }, { date: TOMORROW, start: '20:00' }, { date: FUTURE, start: '20:00' }],
  TODAY,
)
check('rushWindowOf：今/明 进 ready、未来进 waiting', w.ready.length === 2 && w.waiting.length === 1,
  `ready=${w.ready.length} waiting=${w.waiting.length}`)

// ⑤ bookNow 时间守卫（不打网络）
const r5 = await bookNow(api, { date: TODAY, start: '20:00', courts: ['西'] }, {
  dry: true, autoPay: false, dataDir, leadMin: 60, log: () => {},
})
check('bookNow 已开场/超门槛被拒', r5.ok === false && /已开场|分钟/.test(r5.text), r5.text)

const r6 = await bookNow(api, { date: TODAY, start: '23:00', courts: ['西'] }, {
  dry: true, autoPay: false, dataDir, leadMin: 60, log: () => {},
})
check('bookNow 非法时段被 validateTarget 拦下', r6.ok === false, r6.text)

// ⑥ rush 多单：期望 2 场 → 同晚东/西各抢一场后立即收手（不再抢第三格）
const today = new Date()
const pad = (n) => String(n).padStart(2, '0')
const DATE = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`
const taken = new Set()
const nameOf = (h) => `${h}:00-${h + 1}:00`
const fakeRushApi = {
  async alive() { return true },
  async serverNow() { return new Date() },
  async slots(date) {
    const m = new Map()
    for (const pid of [33, 34]) {
      for (const h of [16, 17, 18]) {
        const sjName = nameOf(h)
        m.set(`${pid}|${sjName}`, {
          placeId: pid, sjName, type: taken.has(`${pid}|${sjName}`) ? 1 : 0, appointments: date,
          placeName: pid === 33 ? '东边场地' : '西边场地',
        })
      }
    }
    return m
  },
  async book(svs) {
    for (const s of svs) taken.add(`${s.placeId}|${s.sjName}`)
    return { code: 200, result: { id: `o${taken.size}` } }
  },
  async pay() { return { code: 200, message: 'ok' } },
}
const mission = {
  mode: 'go', mission: 'rush',
  targets: [
    { date: DATE, start: '16:00', hours: 1, courts: ['西'] },
    { date: DATE, start: '16:00', hours: 1, courts: ['东'] },
    { date: DATE, start: '17:00', hours: 1, courts: ['西'] },
  ],
  rush: { fire_at: '08:59:58', window_s: 5 },
  watch: { max_orders: 2 },
}
const rRush = await runRush(fakeRushApi, mission, {
  dry: false, now: true, autoPay: true, dataDir, windowSec: 5, log: () => {},
})
check('rush 期望2场：抢到 2 场即停', rRush.status === 'ok' && taken.size === 2, `${rRush.text} / 已下单 ${taken.size}`)
check('rush 多单用的是东+西同晚两片', taken.has('34|16:00-17:00') && taken.has('33|16:00-17:00'), [...taken].join(' , '))

taken.clear()
const rOne = await runRush(fakeRushApi, { ...mission, watch: { max_orders: 1 } }, {
  dry: false, now: true, autoPay: true, dataDir, windowSec: 5, log: () => {},
})
check('rush 期望1场：只下一单', rOne.status === 'ok' && taken.size === 1, `${rOne.text} / 已下单 ${taken.size}`)

console.log(fail === 0 ? '\n全部通过' : '\n有失败项')
process.exit(fail)
