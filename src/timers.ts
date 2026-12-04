/** 宿主内定时能力（能力 3）：rush 定点开火、watch 轮询捡漏、token 探针。
 *  全部定时器挂在插件 effect 上，卸载即清理；任务来自数据目录 missions.json，
 *  插件重启后按同一份任务恢复排程（幂等：先清后建）。 */
import { Api } from './api.js'
import { nextFireTs, runRush, runWatchOnce, TokenDeadError } from './engine.js'
import { deactivateMission, loadMission, loadState, loadToken, logLine, saveMission, tokenStatus, type Mission } from './store.js'
import type { Config } from './config.js'

export interface SchedulerStatus {
  busy: string | null
  rush: { armed: boolean; fireAt?: string; nextAt?: string }
  watch: { armed: boolean; nextAt?: string; intervalSec?: number }
  token: { lastCheckAt?: string; alive?: boolean | null; probeMin: number; configured: boolean; updatedAt?: string | null }
}

export class Scheduler {
  private rushTimer: NodeJS.Timeout | null = null
  private watchTimer: NodeJS.Timeout | null = null
  private tokenTimer: NodeJS.Timeout | null = null
  private busy: string | null = null
  private disposed = false
  private lastTokenAlive: boolean | null = null
  private lastTokenAt = 0
  private nextRushAt: number | null = null
  private nextWatchAt: number | null = null
  private watchIntervalSec = 0
  /** 「目标尚未开放」提示去重（每天只记一次，避免刷日志）。 */
  private waitedNotice = ''

  constructor(private readonly cfg: Config) {}

  start(): void {
    this.armAll()
  }

  stop(): void {
    this.disposed = true
    this.clearTimers()
  }

  /** 任务变更后重新排程（tools 在派发/中止后调用）。 */
  refresh(): void {
    if (this.disposed) return
    this.armAll()
  }

  status(): SchedulerStatus {
    const tok = tokenStatus(this.cfg)
    return {
      busy: this.busy,
      rush: {
        armed: this.rushTimer !== null,
        ...(this.nextRushAt !== null ? { nextAt: new Date(this.nextRushAt).toISOString() } : {}),
        fireAt: loadMission(this.cfg).rush?.fire_at ?? String(this.cfg.defaultFireAt ?? '08:59:58'),
      },
      watch: {
        armed: this.watchTimer !== null,
        ...(this.nextWatchAt !== null ? { nextAt: new Date(this.nextWatchAt).toISOString() } : {}),
        intervalSec: this.watchIntervalSec,
      },
      token: {
        ...(this.lastTokenAt > 0 ? { lastCheckAt: new Date(this.lastTokenAt).toISOString() } : {}),
        alive: this.lastTokenAlive,
        probeMin: Number(this.cfg.tokenProbeMin ?? 30),
        configured: tok.configured,
        updatedAt: tok.updatedAt,
      },
    }
  }

  // ---------- 内部 ----------

  private api(): Api {
    return new Api({
      baseUrl: String(this.cfg.baseUrl ?? 'https://jntyzx.cn:8443/GYM-JN'),
      timeoutMs: Number(this.cfg.timeoutMs ?? 10000),
      token: loadToken(this.cfg),
    })
  }

  private log(msg: string, event = false): void {
    logLine(this.cfg, msg, event)
    if (event) void this.notify(msg)
  }

  /** 事件通知：配置了 webhook 才发，失败静默。 */
  private async notify(text: string): Promise<void> {
    const url = String(this.cfg.notifyWebhook ?? '').trim()
    if (!url) return
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msg_type: 'text', content: { text: `🎾网球订场\n${text}` } }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      /* 通知失败不阻断主流程 */
    }
  }

  private clearTimers(): void {
    for (const t of [this.rushTimer, this.watchTimer, this.tokenTimer]) {
      if (t !== null) clearTimeout(t)
    }
    this.rushTimer = null
    this.watchTimer = null
    this.tokenTimer = null
    this.nextRushAt = null
    this.nextWatchAt = null
  }

  private armAll(): void {
    this.clearTimers()
    if (this.disposed) return
    const m = loadMission(this.cfg)
    if (m.mission === 'rush') this.armRush(m)
    else if (m.mission === 'watch') this.armWatch(m)
    this.armTokenProbe()
  }

  private armRush(m: Mission): void {
    void (async () => {
      try {
        const srv = await this.api().serverNow()
        const fireAt = m.rush?.fire_at ?? '09:00:00'
        const ts = nextFireTs(srv, fireAt, Number(this.cfg.rushEarlyMs ?? 5))
        this.nextRushAt = ts
        const delay = Math.max(0, ts - Date.now() - 1500)
        this.rushTimer = setTimeout(() => {
          void this.onRushWake(m)
        }, delay)
        this.log(`已排定 rush：每日 ${fireAt}（本地唤醒 ${new Date(ts - 1500).toISOString()}）`)
      } catch (e) {
        this.log(`排定 rush 失败，60s 后重试：${e instanceof Error ? e.message : String(e)}`)
        this.rushTimer = setTimeout(() => this.armAll(), 60_000)
      }
    })()
  }

  private async onRushWake(m: Mission): Promise<void> {
    this.rushTimer = null
    if (this.busy !== null) {
      this.log(`已有任务在跑（${this.busy}），rush 本轮跳过`, true)
      return
    }
    this.busy = 'rush'
    const dry = this.cfg.dryRun === true || m.mode === 'dry'
    try {
      const r = await runRush(this.api(), m, {
        dry,
        autoPay: this.cfg.autoPay !== false,
        earlyMs: Number(this.cfg.rushEarlyMs ?? 5),
        windowSec: Number(m.rush?.window_s ?? 25),
        dataDir: this.cfg.dataDir,
        log: (msg, ev) => this.log(msg, ev === true),
      })
      if (r.stage === 'not_open_yet') {
        // 目标还没到开放日：任务保留，等下一次 09:00 唤醒（D-1 那天自然抢到）。
        const day = new Date().toISOString().slice(0, 10)
        if (this.waitedNotice !== `${day}|${r.text}`) {
          this.waitedNotice = `${day}|${r.text}`
          this.log(r.text)
        }
      } else {
        this.log(`rush 结果：${r.status} ${r.text}`, true)
        if (!dry) deactivateMission(this.cfg, r.status === 'ok' ? `已抢到:${r.text}` : r.status === 'skipped' ? r.text : '未抢到')
      }
    } catch (e) {
      if (e instanceof TokenDeadError) {
        this.log('token 失效，rush 中止（不烧窗口）', true)
      } else {
        this.log(`rush 异常：${e instanceof Error ? e.message : String(e)}`, true)
      }
    } finally {
      this.busy = null
      this.armAll()
    }
  }

  private armWatch(m: Mission): void {
    const lo = Math.max(20, Number(this.cfg.watchMinSec ?? 120))
    const hi = Math.max(lo, Number(this.cfg.watchMaxSec ?? 180))
    const sec = Math.round(lo + Math.random() * (hi - lo))
    this.watchIntervalSec = sec
    this.nextWatchAt = Date.now() + sec * 1000
    this.watchTimer = setTimeout(() => {
      void this.onWatchTick(m)
    }, sec * 1000)
    this.log(`已排定 watch：每 ${sec}s 探测一次`)
  }

  private async onWatchTick(m: Mission): Promise<void> {
    this.watchTimer = null
    if (this.busy !== null) {
      this.armWatch(m)
      return
    }
    this.busy = 'watch'
    const dry = this.cfg.dryRun === true || m.mode === 'dry'
    try {
      const r = await runWatchOnce(this.api(), m, {
        dry,
        autoPay: this.cfg.autoPay !== false,
        maxOrders: Number(this.cfg.maxOrders ?? 1),
        leadMin: Number(this.cfg.bookLeadMin ?? 60),
        dataDir: this.cfg.dataDir,
        log: (msg, ev) => this.log(msg, ev === true),
      })
      if (r.status === 'ok') {
        this.log(`watch 成单：${r.text}`, true)
        if (!dry) {
          const st = loadState(this.cfg)
          if (st.orders >= Number(this.cfg.maxOrders ?? 1)) {
            deactivateMission(this.cfg, `已达上限：${r.text}`)
            return
          }
        }
      }
    } catch (e) {
      if (e instanceof TokenDeadError) this.log('token 失效，watch 本轮中止', true)
      else this.log(`watch 异常：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      this.busy = null
    }
    const cur = loadMission(this.cfg)
    if (cur.mission === 'watch') this.armWatch(cur)
    else this.armAll()
  }

  private armTokenProbe(): void {
    const min = Number(this.cfg.tokenProbeMin ?? 30)
    if (!(min > 0)) return
    this.tokenTimer = setTimeout(() => {
      void this.onTokenProbe()
    }, min * 60_000)
  }

  private async onTokenProbe(): Promise<void> {
    this.tokenTimer = null
    if (this.disposed) return
    const hasTok = loadToken(this.cfg).length > 0
    if (!hasTok) {
      this.log('token 未配置，探针跳过')
      this.armTokenProbe()
      return
    }
    const alive = await this.api().alive()
    this.lastTokenAt = Date.now()
    if (this.lastTokenAlive === null) {
      this.log(alive ? '✓ 基线正常，token 存活' : '⚠️ token 不可用（基线）', !alive)
    } else if (this.lastTokenAlive && !alive) {
      this.log('⚠️ token 已失效，需重新抓取（PC 微信开一次江南体育中心小程序）', true)
    } else if (!this.lastTokenAlive && alive) {
      this.log('✓ token 已恢复，定时任务继续', true)
    }
    this.lastTokenAlive = alive
    this.armTokenProbe()
  }
}

/** 任务文本（给工具输出用）。 */
export function describeMission(m: Mission): string[] {
  if (m.mission === 'none') return [`无活跃任务（上次：${m.done_reason ?? '?'}）`]
  const out = [`${m.mission}/${m.mode}`]
  for (const t of m.targets) {
    out.push(`  目标：${t.date} ${t.start} x${t.hours ?? 1}h 场地 ${(t.courts ?? ['西', '东']).join('→')}`)
  }
  if (m.mission === 'rush') {
    out.push(`  开火：每日 ${m.rush?.fire_at ?? '09:00:00'}（窗口 ${m.rush?.window_s ?? 25}s）`)
    out.push(`  场次：最多 ${m.watch?.max_orders ?? 1} 单（抢够即停）`)
  }
  else {
    const w = m.watch ?? {}
    out.push(`  轮询：${(w.interval_s ?? [120, 180]).join('-')}s 最多 ${w.max_orders ?? 1} 单 lead ${w.lead_min ?? 60}min`)
  }
  return out
}

export { saveMission }
