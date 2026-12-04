/** 无 GUI 冒烟：①工具注册（9 个）②对时 + token 探活 + 场地可读（只读，不下单）。
 *  用法：node scripts/smoke.mjs [dataDir]
 *  默认 dataDir = 插件自己的宿主数据目录（$DSH_HOME/data/dsh-plugin-tennis），
 *  只读 token.txt / samples.json，不写任何文件，不引用任何外部工具目录。 */
import { join } from 'node:path'
import { homedir } from 'node:os'
import { registerTennisTools } from '../lib/tools.js'
import { __test } from '../lib/index.js'

const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), '.dsh')
const dataDir = process.argv[2] ?? process.env.TENNIS_DATA_DIR ?? join(home, 'data', 'dsh-plugin-tennis')

const registered = []
const ctx = { tools: { register: (t) => registered.push(t) } }
const cfg = { dataDir, baseUrl: 'https://jntyzx.cn:8443/GYM-JN', timeoutMs: 10000, autoPay: false, maxOrders: 1, dryRun: true }
const fakeScheduler = { refresh() {}, status: () => ({ busy: null, rush: { armed: false }, watch: { armed: false }, token: {} }) }
registerTennisTools(ctx, cfg, fakeScheduler)

const names = registered.map((t) => t.name).sort()
console.log('[1] 注册工具数:', registered.length)
console.log('    ', names.join(', '))
const expected = ['tennis_abort', 'tennis_fire', 'tennis_orders', 'tennis_plan', 'tennis_schedule', 'tennis_slots', 'tennis_status', 'tennis_token', 'tennis_watch_tick']
const missing = expected.filter((n) => !names.includes(n))
let fail = 0
if (missing.length > 0) { console.log('    ✗ 缺少:', missing.join(', ')); fail = 1 } else console.log('    ✓ 9 个工具齐全')

const r = await __test.selftest(cfg)
console.log('[2] 自检:', r.ok ? '✓' : '✗', r.text)
if (!r.ok) fail = 1

if (fail === 0) {
  const slotsTool = registered.find((t) => t.name === 'tennis_slots')
  const out = await slotsTool.execute({}, {})
  console.log('[3] tennis_slots:', out.status, out.text)
  if (out.status === 'ok' && out.data?.courts) {
    const c = out.data.courts
    console.log('    东:', (c['东']?.free ?? []).join(',') || '(无空闲)', '| 西:', (c['西']?.free ?? []).join(',') || '(无空闲)')
  }
}

process.exit(fail)
