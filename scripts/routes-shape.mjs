/** 路由形状守卫（无网络、无宿主）：
 *  ① 四条 /api 路由都注册上了；② 每条都声明了 requestBody。
 *
 *  为什么必须查 requestBody：宿主（dsh-client-connection）的 bridge() 只在
 *  requestBody === 'buffered' 时走「无 body 组 Request」的分支；缺省会落到 streaming
 *  分支，用 GET + 流式 body 组 Request 直接抛 TypeError（Request with GET/HEAD method
 *  cannot have body），宿主回 400 + 空 body，页签只看到
 *  「读取失败：Unexpected end of JSON input」。这个坑曾经真实发生过，所以固化成守卫。 */
import { registerTennisRoutes } from '../lib/routes.js'

const registered = []
const injected = []
const ctx = {
  inject(deps, cb) {
    injected.push(deps)
    cb({
      effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
      connection: { fetch: { register: (def) => registered.push(def) } },
    })
  },
}
const cfg = { dataDir: '/tmp/nonexistent-tennis-datadir', baseUrl: 'https://jntyzx.cn:8443/GYM-JN', timeoutMs: 10000 }
const scheduler = {
  refresh() {},
  status: () => ({ busy: null, rush: { armed: false }, watch: { armed: false }, token: {} }),
}

registerTennisRoutes(ctx, cfg, scheduler)

const expected = [
  '/api/dsh-plugin-tennis/overview',
  '/api/dsh-plugin-tennis/plan',
  '/api/dsh-plugin-tennis/action',
  '/api/dsh-plugin-tennis/token',
]

let fail = 0
console.log('[1] injected deps:', JSON.stringify(injected))
if (injected.length !== 1 || injected[0][0] !== 'connection') { console.log('    ✗ 应只 inject connection 一次'); fail = 1 }

console.log('[2] 注册路由数:', registered.length)
const paths = registered.map((r) => r.path)
for (const p of expected) {
  if (!paths.includes(p)) { console.log('    ✗ 缺路由:', p); fail = 1 }
}
if (paths.length !== expected.length) { console.log('    ✗ 路由数不符:', paths.join(', ')); fail = 1 }

console.log('[3] requestBody 声明:')
for (const r of registered) {
  const rb = r.requestBody
  const okBody = rb === 'buffered' || rb === 'streaming'
  const okPath = typeof r.path === 'string' && r.path.startsWith('/api/dsh-plugin-tennis/')
  const okMethods = Array.isArray(r.methods) && r.methods.length > 0 && typeof r.fetch === 'function'
  console.log(`    ${okBody && okPath && okMethods ? '✓' : '✗'} ${r.path} ${JSON.stringify(r.methods)} requestBody=${String(rb)}`)
  if (!okBody) { console.log('      ↳ 缺 requestBody：GET 也会 400 + 空 body'); fail = 1 }
  if (!okPath || !okMethods) { console.log('      ↳ path / methods / fetch 不合法'); fail = 1 }
}

console.log(fail === 0 ? '\n全部通过' : '\n有失败项')
process.exit(fail)
