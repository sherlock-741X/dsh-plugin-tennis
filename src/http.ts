/** 出网收口：所有请求经这里（超时、错误归类、token 头）。
 *  场馆证书是正常公网证书，走系统校验；不做任何 TLS 关闭。 */

export class HttpError extends Error {
  readonly status: number
  readonly body: string
  constructor(status: number, body: string) {
    super(`HTTP ${status}: ${body.slice(0, 200)}`)
    this.status = status
    this.body = body
  }
}

export function isTokenDead(err: unknown): boolean {
  if (err instanceof HttpError) return /Token失效|重新登录/i.test(err.body)
  return false
}

export interface CallOptions {
  baseUrl: string
  token?: string
  timeoutMs: number
}

async function request(method: 'GET' | 'POST', path: string, opts: CallOptions, body?: unknown): Promise<unknown> {
  const url = opts.baseUrl.replace(/\/+$/, '') + path
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (opts.token) headers['X-Access-Token'] = opts.token
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  let res: Response
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs),
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    throw new Error(`网络异常(${method} ${path}): ${msg}`)
  }
  const text = await res.text()
  if (!res.ok) throw new HttpError(res.status, text)
  try {
    return text.length > 0 ? JSON.parse(text) : {}
  } catch {
    throw new Error(`响应不是 JSON(${method} ${path}): ${text.slice(0, 120)}`)
  }
}

export function getJson(path: string, opts: CallOptions): Promise<unknown> {
  return request('GET', path, opts)
}

export function postJson(path: string, opts: CallOptions, body: unknown): Promise<unknown> {
  return request('POST', path, opts, body)
}
