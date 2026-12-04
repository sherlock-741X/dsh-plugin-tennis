/** dsh-plugin-tennis 配置面（全部 volatile：改配置即时生效，不重载插件）。
 * 零密钥字段：token 与用户样本落在数据目录（token.txt 0600 / samples.json），
 * 机器资产不进配置面，与 xfetch / zhihu 的既有约定一致。 */
import Schema from '@deepseek-ai/schemastery'

export interface Config {
  /** 场馆 API 根地址（末尾无斜杠）。 */
  readonly baseUrl?: string
  /** 单次 HTTP 预算 ms。 */
  readonly timeoutMs?: number
  /** 数据目录；空 = $DSH_HOME/data/dsh-plugin-tennis。 */
  readonly dataDir?: string
  /** 下单后自动会员卡支付（false = 只下单，留 3 分钟手动付）。 */
  readonly autoPay?: boolean
  /** 默认场地优先级，逗号分隔（西,东）。 */
  readonly defaultCourts?: string
  /** watch 轮询下限秒。 */
  readonly watchMinSec?: number
  /** watch 轮询上限秒。 */
  readonly watchMaxSec?: number
  /** 单任务最多成单数。 */
  readonly maxOrders?: number
  /** token 探针间隔分钟；0 = 关闭。 */
  readonly tokenProbeMin?: number
  /** 开火提前量 ms（对时误差补偿）。 */
  readonly rushEarlyMs?: number
  /** 默认开抢时刻（放场 09:00 前 ~2s 蹲守；UI 与工具默认值都取这里）。 */
  readonly defaultFireAt?: string
  /** 距开场不足多少分钟就不再接单（立即预订/监控共用，默认 60）。 */
  readonly bookLeadMin?: number
  /** 「预约开抢」最远可选到第几天（默认 7）。 */
  readonly advanceDays?: number
  /** 事件通知 webhook（飞书自定义机器人 URL；空 = 只写本地日志）。 */
  readonly notifyWebhook?: string
  /** 全局 dry：只构造订单不提交。 */
  readonly dryRun?: boolean
}

const fields = () => ({
  baseUrl: Schema.string().default('https://jntyzx.cn:8443/GYM-JN').description('场馆 API 根地址'),
  timeoutMs: Schema.number().default(10000).description('单次 HTTP 预算（毫秒）'),
  dataDir: Schema.string().default('').description('数据目录（空 = 宿主数据目录）'),
  autoPay: Schema.boolean().default(true).description('下单后自动会员卡支付'),
  defaultCourts: Schema.string().default('西,东').description('默认场地优先级（逗号分隔）'),
  watchMinSec: Schema.number().default(120).description('捡漏轮询下限（秒）'),
  watchMaxSec: Schema.number().default(180).description('捡漏轮询上限（秒）'),
  maxOrders: Schema.number().default(1).description('单任务最多成单数'),
  tokenProbeMin: Schema.number().default(30).description('token 探针间隔（分钟，0=关闭）'),
  rushEarlyMs: Schema.number().default(5).description('开火提前量（毫秒）'),
  defaultFireAt: Schema.string().default('08:59:58').description('默认开抢时刻（09:00 放场前蹲守）'),
  bookLeadMin: Schema.number().default(60).description('距开场不足 N 分钟不再接单'),
  advanceDays: Schema.number().default(7).description('预约开抢最远天数'),
  notifyWebhook: Schema.string().default('').description('事件通知 webhook（飞书机器人；空=只写日志）'),
  dryRun: Schema.boolean().default(false).description('全局 dry：只构造订单不提交'),
})

/** 新代（dsh >= 0.1.7）：全部 volatile。 */
export const Config = Schema.object(
  Object.fromEntries(Object.entries(fields()).map(([k, s]) => [k, s.volatile()])),
)

/** 旧代兜底（apply 内可选注册；新代环境不会用到）。 */
export const SettingsConfig = Schema.object(fields())

export const CONFIG_DEFAULTS = {
  baseUrl: 'https://jntyzx.cn:8443/GYM-JN',
  timeoutMs: 10000,
  dataDir: '',
  autoPay: true,
  defaultCourts: '西,东',
  watchMinSec: 120,
  watchMaxSec: 180,
  maxOrders: 1,
  tokenProbeMin: 30,
  rushEarlyMs: 5,
  defaultFireAt: '08:59:58',
  bookLeadMin: 60,
  advanceDays: 7,
  notifyWebhook: '',
  dryRun: false,
} as const

/** 新代字段是 volatile 引用，取值要经 .get()。 */
export function readLive(v: unknown): unknown {
  if (v !== null && typeof v === 'object' && typeof (v as { get?: unknown }).get === 'function') {
    return (v as { get: () => unknown }).get()
  }
  return v
}

/** 摊平成可直接读的 live 视图（改配置即时生效，不是快照）。 */
export function liveConfig(raw: Config | undefined): Config {
  const src = (raw ?? {}) as Record<string, unknown>
  return new Proxy({} as Record<string, unknown>, {
    get: (_t, k) => (typeof k === 'string' ? readLive(src[k]) : undefined),
    has: (_t, k) => typeof k === 'string' && k in src,
    ownKeys: () => Reflect.ownKeys(src),
    getOwnPropertyDescriptor: (_t, k) => ({
      enumerable: true,
      configurable: true,
      value: typeof k === 'string' ? readLive(src[k]) : undefined,
    }),
  }) as Config
}
