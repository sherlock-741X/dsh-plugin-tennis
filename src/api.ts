/** 江南体育中心（jeecg-boot 改造）场地 API，纯 TS 移植自 tennis.py 的 Api 类。
 *  端点与语义逐条对齐：认证头 X-Access-Token，业务失效表现为 HTTP 500 + 「Token失效」。 */
import { getJson, isTokenDead, postJson, type CallOptions } from './http.js'
import { loadSamples, type Samples } from './store.js'

export const COURT: Record<string, number> = { 东: 33, 西: 34 }
export const COURT_NAME: Record<number, string> = { 33: '东', 34: '西' }
/** 晚场（18-22）小程序 UI 只认 18:00 / 20:00 起 2 小时；服务端实测接受任意组合。 */
export const EVENING_STARTS = new Set(['18:00', '20:00'])

/** 场馆营业时段：08:00 起、22:00 收场，一行 = 1 小时。行名与 API 的 sjName 完全一致（小时无前导零）。 */
export const SLOT_HOURS = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]
export const SLOT_ROWS: string[] = SLOT_HOURS.map((h) => `${h}:00-${h + 1}:00`)

/** 价格规则（与场馆一致：日场 50、晚场 18:00 起 80）。 */
export function priceOf(sjName: string): number {
  return parseInt(String(sjName).split(':')[0] ?? '0', 10) >= 18 ? 80 : 50
}

/** 开抢日：场馆每天 09:00 放「次日」的场，所以 D 日场次的开放日 = D-1。 */
export function openDayOf(date: string): string {
  const d = new Date(`${date}T00:00:00`)
  d.setDate(d.getDate() - 1)
  return localIsoDate(d)
}

/** 相对「今天」的可订状态：today/bookable（已开放，能直接订）、future（还没开放，等开放日 09:00 抢）。 */
export function dateWindow(date: string, today: string): 'today' | 'tomorrow' | 'future' | 'past' {
  if (date === today) return 'today'
  const t = new Date(`${today}T00:00:00`)
  t.setDate(t.getDate() + 1)
  if (date === localIsoDate(t)) return 'tomorrow'
  return date < today ? 'past' : 'future'
}


export interface Slot {
  placeId: number
  sjName: string
  type: number
  placeName?: string
  classCode?: string
  appointments?: string
  [k: string]: unknown
}

export type SlotIndex = Map<string, Slot>

export function slotKey(placeId: number, sjName: string): string {
  return `${placeId}|${sjName}`
}

export interface ApiOptions {
  baseUrl: string
  timeoutMs: number
  token: string
  /** 测试注入口（默认全局 fetch 的包装已由 http.ts 承担）。 */
  now?: () => number
}

/** "8:00-9:00" / "20:00-21:00"：小时无前导零。 */
export function sjNameOf(hh: string): string {
  const [h, m] = hh.split(':').map((x) => parseInt(x, 10))
  return `${h}:${String(m).padStart(2, '0')}-${h + 1}:${String(m).padStart(2, '0')}`
}

export function hhPlus(hh: string, dh = 1): string {
  const [h, m] = hh.split(':').map((x) => parseInt(x, 10))
  return `${String((h + dh) % 24).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

const pad = (n: number, w = 2): string => String(n).padStart(w, '0')

export function localIsoDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export class Api {
  constructor(private readonly opts: ApiOptions) {}

  private callOpts(): CallOptions {
    return { baseUrl: this.opts.baseUrl, token: this.opts.token, timeoutMs: this.opts.timeoutMs }
  }

  private async call(path: string, body?: unknown): Promise<Record<string, unknown>> {
    const raw = body === undefined
      ? await getJson(path, this.callOpts())
      : await postJson(path, this.callOpts(), body)
    return (raw ?? {}) as Record<string, unknown>
  }

  /** 服务器时间（免鉴权，对时基准）。 */
  async serverNow(): Promise<Date> {
    const r = await this.call('/multi/Subscribe/getNowTime')
    const t = (r.result as { time?: string } | undefined)?.time
    if (!t) throw new Error('getNowTime 响应缺少 result.time')
    const ms = Date.parse(t.replace(' ', 'T'))
    if (!Number.isFinite(ms)) throw new Error(`服务器时间无法解析: ${t}`)
    return new Date(ms)
  }

  /** 指定日期场地（场馆只开放今天/明天）；返回 placeId|sjName → slot。 */
  async slots(date: string): Promise<SlotIndex> {
    const today = localIsoDate(await this.serverNow())
    let ep: string
    if (date === today) ep = 'getSubscribeByToday'
    else {
      const t = new Date(`${today}T00:00:00`)
      t.setDate(t.getDate() + 1)
      if (date !== localIsoDate(t)) throw new Error(`无法查询${date}:场馆只开放今明两天`)
      ep = 'getSubscribeByTomorrow'
    }
    const r = await this.call(`/multi/Subscribe/${ep}?gid=09&isWeekend=0`)
    const result = (r.result ?? {}) as { venue?: Array<{ placeId: number; sitePosition?: Slot[]; placeName?: string }> }
    const out: SlotIndex = new Map()
    for (const v of result.venue ?? []) {
      for (const s of v.sitePosition ?? []) {
        if (s.appointments === date) {
          out.set(slotKey(v.placeId, s.sjName), { ...s, placeId: v.placeId, placeName: s.placeName ?? v.placeName })
        }
      }
    }
    return out
  }

  /** token 探测：alive / dead（业务 500「Token失效」）/ unknown（网络或其它异常，不能据此判死）。
   *  这条 GET 同时就是「保活」：场馆会话是服务端滑动续期，每 30 分钟戳一次即可维持
   *  （2026-10~12 实测：JWT 的 exp 字段不生效，靠活动续期活了 50 多天）。
   *  探测失败必须是 unknown 而不是 dead —— 否则一次网络抖动就会被误报成 token 失效。 */
  async probe(): Promise<'alive' | 'dead' | 'unknown'> {
    try {
      const r = await this.call('/multi/Subscribe/getSubscribeByToday?gid=09&isWeekend=0')
      return r.code === 200 ? 'alive' : 'dead'
    } catch (e) {
      return isTokenDead(e) ? 'dead' : 'unknown'
    }
  }

  /** token 是否可用（业务 500 视为失效；网络异常一律视为不可用）。 */
  async alive(): Promise<boolean> {
    return (await this.probe()) === 'alive'
  }

  /**
   * 下单。svs 为场地 slot 原样对象（服务端字段原样回传）。
   * svCiphertext 为客户端混淆：JSON → base64 → 按服务器日期(月/日)插入两个随机字符。
   */
  async book(svs: Slot[], samples?: Samples | null): Promise<Record<string, unknown>> {
    const s = samples ?? loadSamples({})
    const user = s?.user_jsonObject
    if (!user) throw new Error('缺少 samples.json 的 user_jsonObject（下单用户样本），无法下单')
    if (svs.length === 0) throw new Error('svs 为空')
    const payload = svs.map((x) => ({ ...x, type: '1' }))
    const b64 = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64')
    const now = await this.serverNow()
    const mo = pad(now.getMonth() + 1)
    const dy = pad(now.getDate())
    const junk = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
    const a = junk[Math.floor(Math.random() * junk.length)]
    const i = junk[Math.floor(Math.random() * junk.length)]
    const posM = parseInt(mo, 10) - 1
    const posD = parseInt(dy, 10) - 1
    let f = b64.slice(0, posM) + a + b64.slice(posM)
    f = f.slice(0, posD) + i + f.slice(posD)
    return this.call('/multi/Subscribe/addSubscribe', {
      jsonObject: user,
      subscribeVos: payload,
      bookTime: svs[0].appointments,
      paymentMethod: 1,
      svCiphertext: f,
    })
  }

  async pay(orderId: string | number, classCode: string | undefined): Promise<Record<string, unknown>> {
    return this.call(`/multi/Subscribe/payment?id=${encodeURIComponent(String(orderId))}&code=${encodeURIComponent(String(classCode ?? ''))}`)
  }

  /** 订单列表（status: '' 全部 / 0 待付款 / 1 已付款 / 9 已失效）。 */
  async orders(status = '', samples?: Samples | null): Promise<Array<Record<string, unknown>>> {
    const s = samples ?? loadSamples({})
    const openid = (s?.user_jsonObject as { openId?: string } | undefined)?.openId
    if (!openid) throw new Error('缺少 samples.json 的 openId，无法查订单')
    const q = new URLSearchParams({ orderType: '', status, openId: openid, pageNo: '1', pageSize: '50' })
    const r = await this.call(`/multi/busiOrder/list?${q.toString()}`)
    return ((r.result as { records?: Array<Record<string, unknown>> } | undefined)?.records) ?? []
  }

  /** 会员卡余额（queryXfCardList 的 lastPrice 求和）。 */
  async balance(samples?: Samples | null): Promise<number> {
    const s = samples ?? loadSamples({})
    const openid = (s?.user_jsonObject as { openId?: string } | undefined)?.openId
    if (!openid) throw new Error('缺少 samples.json 的 openId，无法查余额')
    const r = await this.call(`/multi/xfLast/queryXfCardList?openId=${encodeURIComponent(openid)}`)
    const list = ((r.result as Array<{ lastPrice?: string | number }> | undefined) ?? [])
    return list.reduce((sum, c) => sum + Number(c.lastPrice ?? 0), 0)
  }
}
