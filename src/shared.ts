/** 工具与路由共用的小件：Api 构造、token 守卫、JSON 响应体。 */
import { Api } from './api.js'
import { loadToken } from './store.js'
import type { Config } from './config.js'

export const TOKEN_MISSING = '未配置 token：请先在 PC 微信打开一次「江南体育中心」小程序抓取，然后用 tennis_token(action=set, token=...) 写入；token 只接受真实微信客户端签发'

export function makeApi(cfg: Config): Api {
  return new Api({
    baseUrl: String(cfg.baseUrl ?? 'https://jntyzx.cn:8443/GYM-JN'),
    timeoutMs: Number(cfg.timeoutMs ?? 10000),
    token: loadToken(cfg),
  })
}

export function requireToken(cfg: Config): string | null {
  const t = loadToken(cfg)
  return t.length > 0 ? t : null
}

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const v = await request.json()
    return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}
