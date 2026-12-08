/** 数据目录与持久化。
 *  dataDir()/  missions.json（任务，用户接口）、missions_state.json（成单数/标记）、
 *  token.txt（0600）、samples.json（下单用户样本，机器资产）、engine.log（运行日志）。
 *  一律原子写（临时文件 + rename）；token 只读不打印。 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, statSync, truncateSync, unlinkSync, writeFileSync, appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export interface Target {
  date: string
  start: string
  hours?: number
  courts?: string[]
}

export interface Mission {
  mode: 'go' | 'dry'
  mission: 'rush' | 'watch' | 'none'
  targets: Target[]
  rush?: { fire_at?: string; window_s?: number }
  watch?: { interval_s?: [number, number]; max_orders?: number; until?: string | null; lead_min?: number }
  done_reason?: string
}

export interface RunState {
  orders: number
  token_dead_reported?: boolean
}

export function dataDir(configured?: string): string {
  if (configured && configured.length > 0) return configured
  const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'data', 'dsh-plugin-tennis')
}

export function missionPath(cfg: { dataDir?: string }): string {
  return join(dataDir(cfg.dataDir), 'missions.json')
}

export function statePath(cfg: { dataDir?: string }): string {
  return join(dataDir(cfg.dataDir), 'missions_state.json')
}

export function tokenPath(cfg: { dataDir?: string }): string {
  return join(dataDir(cfg.dataDir), 'token.txt')
}

export function samplesPath(cfg: { dataDir?: string }): string {
  return join(dataDir(cfg.dataDir), 'samples.json')
}

export function logPath(cfg: { dataDir?: string }): string {
  return join(dataDir(cfg.dataDir), 'engine.log')
}

/** token 探针最近一次结果（供页签与排障判断「探针还在不在跑」，也是告警去重的依据）。 */
export interface ProbeState {
  /** ISO 时刻。 */
  at: string
  result: 'alive' | 'dead' | 'unknown'
  /** 同结果连续次数（告警去重用）。 */
  streak: number
}

export function probePath(cfg: { dataDir?: string }): string {
  return join(dataDir(cfg.dataDir), 'probe.json')
}

export function loadProbe(cfg: { dataDir?: string }): ProbeState | null {
  const p = readJson<ProbeState>(probePath(cfg))
  return p && typeof p.at === 'string' && typeof p.result === 'string' ? p : null
}

export function saveProbe(cfg: { dataDir?: string }, state: ProbeState): void {
  atomicWrite(probePath(cfg), JSON.stringify(state) + '\n')
}

export function atomicWrite(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = path + '.tmp'
  writeFileSync(tmp, text, 'utf-8')
  if (mode !== undefined) {
    try { chmodSync(tmp, mode) } catch { /* 尽力而为（Windows 无 mode） */ }
  }
  renameSync(tmp, path)
}

export function readJson<T>(path: string): T | null {
  try {
    if (!existsSync(path)) return null
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as T
    return raw && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}

export function loadToken(cfg: { dataDir?: string }): string {
  try {
    const p = tokenPath(cfg)
    if (!existsSync(p)) return ''
    return readFileSync(p, 'utf-8').trim()
  } catch {
    return ''
  }
}

export function saveToken(cfg: { dataDir?: string }, token: string): void {
  atomicWrite(tokenPath(cfg), token.trim() + '\n', 0o600)
}

/** 手工设定的 token 路径：软件链接（例如指向另一套工具的数据目录）不算。
 *  插件自持数据一律是数据目录下的普通文件，避免把外部工具的目录变成隐式依赖。 */
export function tokenIsSymlink(cfg: { dataDir?: string }): boolean {
  try {
    return lstatSync(tokenPath(cfg)).isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * 自愈：token.txt 若是指向别处的软链接，把目标内容读出来落成数据目录自己的普通文件
 * （0600），然后删除软链接。旧布局（软链到 tennis.py 那套工具）在升级后自动收敛，
 * 不再依赖外部目录存在。
 */
export function hardenTokenFile(cfg: { dataDir?: string }): { migrated: boolean; source?: string } {
  const p = tokenPath(cfg)
  try {
    if (!lstatSync(p).isSymbolicLink()) return { migrated: false }
  } catch {
    return { migrated: false }
  }
  let source = ''
  try { source = readFileSync(p, 'utf-8').trim() } catch { source = '' }
  if (source.length === 0) {
    // 链接目标不可读或为空：保留现状，交由 token_status 报 token_missing。
    return { migrated: false }
  }
  let target: string | undefined
  try { target = readlinkSync(p) } catch { target = undefined }
  try {
    unlinkSync(p)
  } catch {
    return { migrated: false }
  }
  atomicWrite(p, source + '\n', 0o600)
  return { migrated: true, source: target }
}

export function tokenStatus(cfg: { dataDir?: string }): { configured: boolean; updatedAt: string | null; symlink: boolean } {
  const p = tokenPath(cfg)
  if (!existsSync(p)) return { configured: false, updatedAt: null, symlink: false }
  try {
    const st = statSync(p)
    return { configured: readFileSync(p, 'utf-8').trim().length > 0, updatedAt: st.mtime.toISOString(), symlink: tokenIsSymlink(cfg) }
  } catch {
    return { configured: false, updatedAt: null, symlink: false }
  }
}

export const EMPTY_MISSION: Mission = { mode: 'go', mission: 'none', targets: [] }

export function loadMission(cfg: { dataDir?: string }): Mission {
  const m = readJson<Mission>(missionPath(cfg))
  return m && typeof m === 'object' ? m : { ...EMPTY_MISSION }
}

export function saveMission(cfg: { dataDir?: string }, m: Mission): void {
  atomicWrite(missionPath(cfg), JSON.stringify(m, null, 1) + '\n')
}

export function loadState(cfg: { dataDir?: string }): RunState {
  const s = readJson<RunState>(statePath(cfg))
  return s && typeof s === 'object' ? { ...s, orders: typeof s.orders === 'number' ? s.orders : 0 } : { orders: 0 }
}

export function saveState(cfg: { dataDir?: string }, st: RunState): void {
  atomicWrite(statePath(cfg), JSON.stringify(st) + '\n')
}

/** 完成/中止任务时置 none，防次日同目标意外复抢（与原引擎语义一致）。 */
export function deactivateMission(cfg: { dataDir?: string }, reason: string): void {
  const m = loadMission(cfg)
  m.mission = 'none'
  m.done_reason = reason
  saveMission(cfg, m)
}

export interface Samples {
  user_jsonObject?: Record<string, unknown>
}

export function loadSamples(cfg: { dataDir?: string }): Samples | null {
  return readJson<Samples>(samplesPath(cfg))
}

/** 运行日志：追加写，超过 1MB 截断到末尾 200KB。永不阻塞主流程。 */
export function logLine(cfg: { dataDir?: string }, msg: string, event = false): void {
  const line = `${new Date().toISOString().replace('T', ' ').slice(0, 19)} ${event ? '★ ' : ''}${msg}\n`
  try {
    const p = logPath(cfg)
    mkdirSync(dirname(p), { recursive: true })
    appendFileSync(p, line, 'utf-8')
    const st = statSync(p)
    if (st.size > 1024 * 1024) {
      const tail = readFileSync(p, 'utf-8').slice(-200 * 1024)
      truncateSync(p, 0)
      appendFileSync(p, tail, 'utf-8')
    }
  } catch {
    /* 日志失败不阻断 */
  }
}
