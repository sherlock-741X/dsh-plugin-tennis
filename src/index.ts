/** dsh-plugin-tennis —— 江南体育中心网球场地助手（纯 TS，无 Python、无浏览器）。
 *  三项能力：查询（slots/status/orders）、订阅（plan/fire/watch_tick/abort/token）、
 *  定时（宿主内 rush 开火 / watch 轮询 / token 探针）。定时器挂在 effect 上，卸载即清理。 */
import type { Context } from '@deepseek-ai/cordis'
import { Config, CONFIG_DEFAULTS, SettingsConfig, liveConfig } from './config.js'
import type { Config as ConfigType } from './config.js'
import { registerTennisTools } from './tools.js'
import { registerTennisRoutes } from './routes.js'
import { Scheduler } from './timers.js'
import { Api } from './api.js'
import { hardenTokenFile, loadToken, tokenStatus } from './store.js'

export const name = 'dsh-plugin-tennis'
export const inject = ['tools']
export { Config }

/** 无 GUI 自检探针：对时 + 场地可读性 + token 存活，供装机后命令行复核。 */
export const __test = {
  async selftest(cfg?: ConfigType): Promise<{ ok: boolean; server_time?: string; slots_date?: string; token_configured: boolean; token_alive: boolean | null; text: string }> {
    const c = liveConfig(cfg ?? ({ ...CONFIG_DEFAULTS } as ConfigType))
    const baseUrl = String(c.baseUrl ?? CONFIG_DEFAULTS.baseUrl)
    const token = loadToken(c)
    const api = new Api({ baseUrl, timeoutMs: Number(c.timeoutMs ?? 10000), token })
    try {
      const srv = await api.serverNow()
      const date = new Date(srv.getTime() + 86400000).toISOString().slice(0, 10)
      const alive = token.length > 0 ? await api.alive() : null
      return {
        ok: true,
        server_time: srv.toISOString(),
        slots_date: date,
        token_configured: tokenStatus(c).configured,
        token_alive: alive,
        text: `对时 ok（服务器 ${srv.toISOString()}）；token ${token.length > 0 ? (alive ? '有效' : '失效') : '未配置'}`,
      }
    } catch (e) {
      return { ok: false, token_configured: tokenStatus(c).configured, token_alive: null, text: e instanceof Error ? e.message : String(e) }
    }
  },
}

export function apply(ctx: Context, config: ConfigType = {} as ConfigType): void {
  const cfg = liveConfig(config)
  const scheduler = new Scheduler(cfg)

  // 自愈：token.txt 若是软链接（旧布局指向外部工具目录），升级后立刻收敛成插件自持的
  // 普通文件（0600），保证插件不依赖插件目录之外的任何东西。
  const hardened = hardenTokenFile(cfg)
  if (hardened.migrated) {
    console.warn(`[dsh-plugin-tennis] token.txt 原本是软链接${hardened.source ? `（→ ${hardened.source}）` : ''}，已复制成本地文件（0600）并删除软链接`)
  }

  registerTennisTools(ctx as unknown as { tools: { register: (t: unknown) => void } }, cfg, scheduler)
  registerTennisRoutes(ctx as unknown as { inject: (deps: string[], cb: (cctx: unknown) => void) => void }, cfg, scheduler)

  // 定时器随插件 effect 安装/卸载（能力 3 的全部生命周期都在这里）。
  const c = ctx as unknown as { effect?: (fn: () => () => void, label?: string) => unknown }
  if (typeof c.effect === 'function') {
    c.effect(() => {
      scheduler.start()
      return () => scheduler.stop()
    }, 'tennis: scheduler')
  } else {
    scheduler.start()
  }

  // 旧代设置页兜底（新代环境无 settings 服务 → 回调不触发，静默跳过）
  const cx = ctx as unknown as { inject?: (deps: string[], cb: (sctx: unknown) => void) => void }
  if (typeof cx.inject === 'function') {
    cx.inject(['settings'], (sctxRaw: unknown) => {
      const sctx = sctxRaw as { settings?: { register?: (id: string, schema: unknown, opts: unknown) => void } }
      const register = sctx.settings?.register
      if (typeof register !== 'function') return
      register.call(sctx.settings, 'dsh-plugin-tennis', SettingsConfig, { base: { ...CONFIG_DEFAULTS }, applies: 'live' })
    })
  }
}
