/** 宿主内定时能力（能力 3）：rush 定点开火、watch 轮询捡漏、token 探针。
 *  全部定时器挂在插件 effect 上，卸载即清理；任务来自数据目录 missions.json，
 *  插件重启后按同一份任务恢复排程（幂等：先清后建）。 */
import { Api } from './api.js'
import { nextFireTs, runRush, runWatchOnce, TokenDeadError } from './engine.js'
import { deactivateMission, loadMission, loadState, loadToken, logLine, loadProbe, saveMission, saveProbe, tokenStatus, type Mission } from './store.js'
import type { Config } from './config.js'

export interface SchedulerStatus {
  busy: string | null
  rush: { armed: boolean; fireAt?: string; nextAt?: string }
  watch: { armed: boolean; nextAt?: string; intervalSec?: number }
  token: { lastCheckAt?: string; alive?: boolean | null; result?: 'alive' | 'dead' | 'unknown' | null; probeMin: number; configured: boolean; updatedAt?: string | null }
}

export class Scheduler {
  private rushTimer: NodeJS.Timeout | null = null
  private watchTimer: NodeJS.Timeout | null = null
  private tokenTimer: NodeJS.Timeout | null = null
  private busy: string | null = null
  private disposed = false
  private lastTokenAlive: boolean | null = null
  private lastTokenAt = 0
  private lastTokenResult: 'alive' | 'dead' | 'unknown' | null = null
  private unknownStreak = 0
  private deadStreak = 0
  private heartbeatDay = ''
  /** 下一次探针的绝对时刻；null = 未排期。用绝对时刻排期，避免 armAll 反复重置把探针饿死。 */
  private nextProbeAt: number | null = null
  private probedOnce = false
  private nextRushAt: number | null = null
  private nextWatchAt: number | null = null
  private watchIntervalSec = 0
  /** 「目标尚未开放」提示去重（每天只记一次，避免刷日志）。 */
  private waitedNotice = ''

  constructor(private readonly cfg: Config) {}

  start(): void {
    // 接续上一进程的探针时间戳/结果：重启后 UI 不至于显示成「从未探测」。
    // 注意不接续 alive 断言（保持 null），这样重启后第一次探测一定会打一条基线或状态行。
    const prev = loadProbe(this.cfg)
    if (prev !== null) {
      const at = Date.parse(prev.at)
      if (Number.isFinite(at)) this.lastTokenAt = at
      this.lastTokenResult = prev.result
    }
    this.armAll()
  }

  stop(): void {
    this.disposed = true
    this.clearTimers()
    if (this.tokenTimer !== null) clearTimeout(this.tokenTimer)
    this.tokenTimer = null
    this.nextProbeAt = null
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
        result: this.lastTokenResult,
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

  /** 只清任务类定时器；token 保活探针独立于任务，跨任务变更连续运行（否则 rush 的每分钟
   *  armAll 会把探针一路重排，保活等于停摆）。 */
  private clearTimers(): void {
    for (const t of [this.rushTimer, this.watchTimer]) {
      if (t !== null) clearTimeout(t)
    }
    this.rushTimer = null
    this.watchTimer = null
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
    if (this.tokenTimer !== null) return // 已排期：armAll 不得重置节奏
    const due = this.nextProbeAt ?? Date.now() + (this.probedOnce ? min * 60_000 : 3_000)
    this.tokenTimer = setTimeout(() => {
      this.tokenTimer = null
      this.nextProbeAt = null
      void this.onTokenProbe()
    }, Math.max(0, due - Date.now()))
  }

  /** token 探针 = 保活：每 tokenProbeMin 分钟戳一次业务 GET，给服务端会话滑动续期。
   *  三条纪律（2026-12 事故后固定）：
   *  ① 无论成败都必须重新挂定时器（放在 finally 里），否则一次异常就永久停探、token 静默死掉；
   *  ② 只有服务端明确回「Token失效」才算 dead，网络/超时一律算 unknown，不误报；
   *  ③ 每次探测都把结果写进 probe.json，页签与排障可据此判断探针是否还在跑。 */
  private async onTokenProbe(): Promise<void> {
    this.tokenTimer = null
    if (this.disposed) return
    try {
      const min = Number(this.cfg.tokenProbeMin ?? 30)
      if (loadToken(this.cfg).length === 0) {
        this.log('token 未配置，探针跳过（写入 token 后自动恢复）')
        this.lastTokenAlive = null
        return
      }
      const result = await this.api().probe()
      this.lastTokenAt = Date.now()
      this.lastTokenResult = result
      if (result === 'alive') {
        if (this.lastTokenAlive === false) {
          this.log('✓ token 已恢复，定时任务继续', true)
        } else if (this.lastTokenAlive === null) {
          this.log(`✓ 基线正常，token 存活（每 ${min} 分钟探测一次续期）`)
        } else if (this.rotateHeartbeat()) {
          this.log(`✓ 保活探针正常（每日心跳，每 ${min} 分钟一次）`)
        }
        this.unknownStreak = 0
        this.deadStreak = 0
        this.lastTokenAlive = true
      } else if (result === 'dead') {
        this.deadStreak += 1
        this.unknownStreak = 0
        const firstDeath = this.lastTokenAlive !== false && this.deadStreak === 1
        if (firstDeath) {
          this.log('⚠️ token 已失效，需重新抓取（PC 微信开一次江南体育中心小程序；或跑 windows 抓包推送）', true)
        } else if (this.deadStreak % 12 === 0) {
          this.log(`⚠️ token 仍失效（已连续 ${this.deadStreak} 次探测，约 ${Math.round((this.deadStreak * min) / 60)}h）`, true)
        }
        this.lastTokenAlive = false
      } else {
        this.unknownStreak += 1
        if (this.unknownStreak === 3) {
          this.log(`⚠️ 探针连续 ${this.unknownStreak} 次网络/服务异常，暂时无法判断 token（先按网络排查）`)
        }
        // 连续失败到一定程度就不敢断言生死了，让 UI 显示未知，避免误报「已恢复/已失效」。
        this.lastTokenAlive = this.unknownStreak >= 3 ? null : this.lastTokenAlive
      }
      this.saveProbeState(result)
    } catch (e) {
      this.unknownStreak += 1
      this.log(`token 探针异常：${e instanceof Error ? e.message : String(e)}`)
      this.saveProbeState('unknown')
    } finally {
      // 关键：任何分支都必须续上下一轮，插件活着就该一直探。
      const min = Number(this.cfg.tokenProbeMin ?? 30)
      this.probedOnce = true
      this.nextProbeAt = min > 0 ? Date.now() + min * 60_000 : null
      this.armTokenProbe()
    }
  }

  private saveProbeState(result: 'alive' | 'dead' | 'unknown'): void {
    try {
      saveProbe(this.cfg, {
        at: new Date().toISOString(),
        result,
        streak: result === 'alive' ? 0 : result === 'dead' ? this.deadStreak : this.unknownStreak,
      })
    } catch {
      /* 状态落盘失败不影响探针 */
    }
  }

  /** 跨天后第一次探针记一条心跳，日志里就不会出现「几天没动静」的疑问。 */
  private rotateHeartbeat(): boolean {
    const day = new Date().toISOString().slice(0, 10)
    if (day === this.heartbeatDay) return false
    this.heartbeatDay = day
    return true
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
