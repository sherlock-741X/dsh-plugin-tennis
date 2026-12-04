/** 客户端包自检 + 离线渲染预览（无宿主、无网络）。
 *  ① loader id / 注册声明 / 导出完整性
 *  ② 用 mock 数据渲染 TennisView → preview/index.html（可直接用浏览器打开看观感）
 *  用法：node scripts/client-ssr.mjs [--no-preview] */
import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const require = createRequire(new URL('../package.json', import.meta.url))
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

let def = null
globalThis.window = { __ModuleLoader__: { load: (d) => { def = d } } }
require(fileURLToPath(new URL('../lib/client.js', import.meta.url)))
console.log('loader id =', def?.id)
const mod = def.factory((id) => (id === 'react' ? React : require(id)))
console.log('导出:', Object.keys(mod).join(', '))

// ── ① 注册声明（不依赖真实宿主）──
const calls = []
const dispose = mod.apply({
  slots: {
    inject: (name, cb) => { calls.push(['inject', name]); cb() },
    register: (decl, comp) => { calls.push(['register', decl.name, decl.id ?? decl.key, decl.order ?? '-', typeof comp]); return () => {} },
  },
})
for (const c of calls) console.log('  ', JSON.stringify(c))
if (typeof dispose !== 'function') { console.log('  ✗ apply 未返回 dispose'); process.exitCode = 1 }

// ── ② mock 数据 + 离线渲染 ──
const HOURS = ['8:00-9:00', '9:00-10:00', '10:00-11:00', '11:00-12:00', '12:00-13:00', '13:00-14:00', '14:00-15:00', '15:00-16:00', '16:00-17:00', '17:00-18:00', '18:00-19:00', '19:00-20:00', '20:00-21:00', '21:00-22:00']
const TODAY = '2026-11-26'
const TOMORROW = '2026-11-27'
const cal = [TODAY, '2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'].map((date, i) => ({
  date,
  weekday: '日一二三四五六'[new Date(`${date}T00:00:00`).getDay()],
  state: i === 0 ? 'today' : i === 1 ? 'tomorrow' : 'future',
  openDay: new Date(new Date(`${date}T00:00:00`).getTime() - 86400000).toISOString().slice(0, 10),
}))

const hours = (freeHours) => ({
  东: { free: freeHours.东, booked: HOURS.filter((h) => !freeHours.东.includes(h)) },
  西: { free: freeHours.西, booked: HOURS.filter((h) => !freeHours.西.includes(h)) },
})

const baseData = {
  now: '2026-11-26T15:38:02.000Z',
  serverTime: '2026-11-26T15:38:02.000Z',
  dates: [TODAY, TOMORROW],
  hours: HOURS,
  prices: Object.fromEntries(HOURS.map((h) => [h, Number(String(h).split(':')[0]) >= 18 ? 80 : 50])),
  rules: { leadMin: 60, advanceDays: 8, fireAt: '08:59:58', autoPay: true, courts: ['东', '西'] },
  calendar: cal,
  courts: {
    [TODAY]: hours({ 东: [], 西: [] }),
    [TOMORROW]: hours({ 东: ['8:00-9:00', '20:00-21:00'], 西: ['14:00-15:00', '18:00-19:00'] }),
  },
  token: { configured: true, alive: true, updatedAt: '2026-11-26T15:26:47.453Z', symlink: false },
  balance: 880,
  mission: { mission: 'none', mode: 'go', targets: [], done_reason: '无活跃任务' },
  missionLines: ['无活跃任务（上次：已抢到:西边场地20:00-21:00 下单+自动支付✅）'],
  timers: {
    busy: null,
    rush: { armed: false, fireAt: '08:59:58' },
    watch: { armed: false, intervalSec: 0 },
    token: { alive: true, probeMin: 30, configured: true },
  },
  orders: {
    pending: [],
    paid: [
      { id: '2110904367252021249', status: 1, content: '2026-10-17网球晚场,西边场地,21:00-22:00', payMoney: 80, createTime: '2026-10-16 09:23:14' },
      { id: '2091120208560300034', status: 1, content: '2026-08-23网球日场,西边场地,17:00-18:00', payMoney: 50, createTime: '2026-08-22 19:08:03' },
      { id: '2045434646742740994', status: 1, content: '2026-04-18网球晚场,西边场地,21:00-22:00', payMoney: 80, createTime: '2026-04-18 17:29:56' },
    ],
  },
  errors: [],
}

const noop = () => {}
const actions = {
  onRefresh: noop, onDay: noop, onSelect: noop, onBook: noop, onWatch: noop, onRush: noop,
  onFire: noop, onTick: noop, onAbort: noop, onTokenCheck: noop, onTokenDraft: noop,
  onSaveToken: noop, onDry: noop, onSched: noop, onDispatch: noop, onSort: noop,
}
const baseVm = {
  error: '', busy: '', message: '', dry: false, tokenDraft: '',
  sched: { dates: ['2026-11-29', '2026-11-30'], from: '18:00', to: '22:00', hours: 1, sessions: 2, court: '西', fireAt: '08:59:58', open: false, direction: 'late', order: ['2026-11-29|21:00|西', '2026-11-29|20:00|东'] },
  sort: { key: 'createTime', dir: -1 },
}

const viewTomorrow = React.createElement(mod.TennisView, {
  ...baseVm,
  data: baseData,
  nowMs: Date.parse('2026-11-26T23:38:02+08:00'),
  day: 'tomorrow',
  selected: { date: TOMORROW, start: '8:00-9:00', court: '东' },
  ...actions,
})
const allBooked = {
  ...baseData,
  courts: { ...baseData.courts, [TOMORROW]: hours({ 东: [], 西: [] }) },
}
const viewSoldOut = React.createElement(mod.TennisView, {
  ...baseVm,
  data: allBooked,
  nowMs: Date.parse('2026-11-26T23:38:02+08:00'),
  day: 'tomorrow',
  selected: { date: TOMORROW, start: '20:00-21:00', court: '西' },
  ...actions,
})

// ③ 明天还没放场（08:30 蹲守中）
const beforeRelease = {
  ...baseData,
  courts: { ...baseData.courts, [TOMORROW]: { 东: { free: [], booked: [] }, 西: { free: [], booked: [] } } },
  calendar: cal,
}
const viewPre = React.createElement(mod.TennisView, {
  ...baseVm,
  data: beforeRelease,
  nowMs: Date.parse('2026-11-27T08:30:00+08:00'),
  day: 'tomorrow',
  selected: null,
  ...actions,
})
// ④ 今天有排期但全部已过（全部 已过态，仍然画表）
const todayAllPast = {
  ...baseData,
  courts: { ...baseData.courts, [TODAY]: hours({ 东: [], 西: [] }) },
}
const viewToday = React.createElement(mod.TennisView, {
  ...baseVm,
  data: todayAllPast,
  nowMs: Date.parse('2026-11-26T23:38:02+08:00'),
  day: 'today',
  selected: null,
  ...actions,
})

// ⑤ 今天收场且接口无排期（真实 API 现状）
const todayNoData = {
  ...baseData,
  courts: { ...baseData.courts, [TODAY]: { 东: { free: [], booked: [] }, 西: { free: [], booked: [] } } },
}
const viewTodayEmpty = React.createElement(mod.TennisView, {
  ...baseVm,
  data: todayNoData,
  nowMs: Date.parse('2026-11-26T23:38:02+08:00'),
  day: 'today',
  selected: null,
  ...actions,
})

// 窗口 × 场次 × 优先级 → targets
const mk = (over) => ({ dates: ['2026-11-29'], from: '16:00', to: '19:00', hours: 1, sessions: 1, court: '西', fireAt: '08:59:58', open: false, direction: 'early', order: [], ...over })
const t1 = mod.buildRushTargets(mk({}))                                            // 期望1场：每个时段一条，含双场地优先
const t2 = mod.buildRushTargets(mk({ hours: 2 }))                                  // 每单2h：16/17
const t3 = mod.buildRushTargets(mk({ sessions: 2 }))                               // 期望2场：每时段按场地各一条 → 6
const t4 = mod.buildRushTargets(mk({ direction: 'late' }))                         // 先抢晚的 → 18:00 优先
const t5 = mod.buildRushTargets(mk({ order: ['2026-11-29|17:00|西'] }))            // 手动置顶 17:00
const t6 = mod.buildRushTargets(mk({ dates: ['2026-11-29', '2026-11-30'], sessions: 2 }))
const t7 = mod.buildRushTargets(mk({ direction: 'late', order: ['2026-11-29|17:00|西', '2026-11-29|16:00|西'] }))
console.log('[窗口→目标] 1场:', t1.map((t) => t.start).join(','), '| 2h:', t2.map((t) => t.start).join(','),
  '| 2场:', t3.length, '| 晚优先:', t4[0].start, '| 手动:', t5[0].start, '| 两天×2场:', t6.length)
const checks = [
  ['1场 = 3 条且首选西→东', t1.length === 3 && JSON.stringify(t1[0].courts) === JSON.stringify(['西', '东'])],
  ['2h = 2 条', t2.length === 2 && t2[0].hours === 2],
  ['期望2场 = 每时段两片 → 6 条', t3.length === 6],
  ['先抢晚的 → 18:00 排第一', t4[0].start === '18:00'],
  ['手动 order 置顶 17:00', t5[0].start === '17:00'],
  ['两天 × 期望2场 = 12 条', t6.length === 12],
  ['点选顺序即抢票顺序（17:00 → 16:00 → 其余按方向）', t7[0].start === '17:00' && t7[1].start === '16:00' && t7[2].start === '18:00'],
]
for (const [name, ok] of checks) { console.log(`  ${ok ? '✓' : '✗'} ${name}`); if (!ok) process.exitCode = 1 }

const htmlT = renderToStaticMarkup(viewTomorrow)
const htmlD = renderToStaticMarkup(viewToday)
const htmlS = renderToStaticMarkup(viewSoldOut)
const htmlP = renderToStaticMarkup(viewPre)
const htmlE = renderToStaticMarkup(viewTodayEmpty)
console.log('SSR 长度:', htmlT.length, '/', htmlD.length)
for (const probe of ['场地预订', '立即预订', '监控捡漏', '预约开抢', '今天已收场', '任务中', '会员卡余额']) {
  const hit = htmlT.includes(probe) || htmlD.includes(probe)
  console.log(`  包含「${probe}」:`, hit)
  if (!hit) process.exitCode = 1
}

if (!process.argv.includes('--no-preview')) {
  // 宿主 ui-theme 的真实 token 值（design-platform.css 的亮/暗两套），
  // 预览必须注入它们，否则只能看到 CSS 兜底色，等于没验证主题适配。
  const LIGHT = `--dsw-alias-bg-base:#fff;--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#fff;
    --dsw-alias-label-primary:#0f1115;--dsw-alias-label-secondary:#61666b;
    --dsw-alias-border-l2:rgba(0,0,0,.10);--dsw-alias-border-l3:rgba(0,0,0,.12);
    --dsw-alias-brand-primary:#0f1115;--dsw-alias-button-primary-fill:#0f1115;
    --dsw-alias-label-primary-foreground:#fff;
    --dsw-alias-state-success-primary:#22c55e;--dsw-alias-state-warn-primary:#f59e0b;
    --dsw-alias-state-error-primary:#ec1313;`
  const DARK = `--dsw-alias-bg-base:#151517;--dsw-alias-bg-layer-1:#232324;--dsw-alias-bg-layer-2:#2c2c2e;
    --dsw-alias-label-primary:#f9fafb;--dsw-alias-label-secondary:#a8adb5;
    --dsw-alias-border-l2:rgba(255,255,255,.12);--dsw-alias-border-l3:rgba(255,255,255,.16);
    --dsw-alias-brand-primary:#f9fafb;--dsw-alias-button-primary-fill:#f9fafb;
    --dsw-alias-label-primary-foreground:#151517;
    --dsw-alias-state-success-primary:#22c55e;--dsw-alias-state-warn-primary:#f59e0b;
    --dsw-alias-state-error-primary:#f25a5a;`

  const page = (label, body, scheme) => `<section class="preview"><h2>${label}</h2>
<div class="frame ${scheme}" style="--tn-scheme-bg:${scheme === 'light' ? '#fff' : '#151517'}">${body}</div></section>`

  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>网球订场 · 离线渲染预览（亮/暗双主题）</title>
<style>
  body{margin:0;background:#0f1012;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,"PingFang SC","Microsoft YaHei",sans-serif;
    padding:28px 20px 60px;color:#8b93a1}
  .preview{max-width:1080px;margin:0 auto 30px}
  .preview h2{font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;margin:0 0 10px 4px;color:#7c8492}
  .frame{border:1px solid #2b2b31;border-radius:18px;overflow:hidden;display:flex;background:var(--dsw-alias-bg-base)}
  .frame.light{color-scheme:light;${LIGHT}}
  .frame.dark{color-scheme:dark;${DARK}}
  .frame>div{flex:1;min-width:0}
</style></head><body>
${page('① 明天 · 选中 8:00-9:00 东边（亮色主题）', htmlT, 'light')}
${page('② 同一视图（暗色主题）', htmlT, 'dark')}
${page('③ 明天全被抢光 · 选中已订时段（亮色）', htmlS, 'light')}
${page('④ 今天已收场 · 紧凑块（亮色）', htmlE, 'light')}
${page('⑤ 明天 08:30 未放场 · 等 09:00 开抢（亮色）', htmlP, 'light')}
${page('⑥ 今天有排期但全部已过（亮色）', htmlD, 'light')}
</body></html>`
  mkdirSync(fileURLToPath(new URL('../preview', import.meta.url)), { recursive: true })
  const out = fileURLToPath(new URL('../preview/index.html', import.meta.url))
  writeFileSync(out, html, 'utf8')
  console.log('预览已写入', out)
}
