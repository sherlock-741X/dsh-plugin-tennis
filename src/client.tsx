/** 「网球订场」页签（客户端半边）：左侧栏入口 + 主面板页面。
 *  数据全部经同源只读路由取得；不读文件、不缓存 token、零第三方依赖。
 *  版面：Hero（对时/KPI）· 场地网格（今/明 × 东/西，14 个时段）· 选中动作条
 *       （立即预订 / 监控捡漏 / 预约开抢）· 预约面板 · 任务与定时器 · 订单 · token。 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'

const PANEL_ID = 'dsh-plugin-tennis'
const LABEL = '网球订场'

/** 客户端插件必须导出的服务依赖：宿主等这些服务就绪后才调用 apply。
 *  缺了它会在 slots 尚未挂载时执行，注册抛错、整行不出现。 */
export const inject = ['slots']

const API = {
  overview: '/api/dsh-plugin-tennis/overview',
  plan: '/api/dsh-plugin-tennis/plan',
  action: '/api/dsh-plugin-tennis/action',
  token: '/api/dsh-plugin-tennis/token',
}

const HOURS = ['8:00-9:00', '9:00-10:00', '10:00-11:00', '11:00-12:00', '12:00-13:00', '13:00-14:00', '14:00-15:00', '15:00-16:00', '16:00-17:00', '17:00-18:00', '18:00-19:00', '19:00-20:00', '20:00-21:00', '21:00-22:00']

interface CourtTable { free: string[]; booked: string[] }
interface OrderRow { id: string | number; status: number | null; content: string; payMoney: string | number | null; createTime: string }
interface Target { date: string; start: string; hours?: number; courts?: string[] }
interface CalendarDay { date: string; weekday: string; state: 'today' | 'tomorrow' | 'future'; openDay: string }
interface Rules { leadMin: number; advanceDays: number; fireAt: string; autoPay: boolean; courts: string[] }
interface Overview {
  now: string
  serverTime?: string
  dates: string[]
  hours?: string[]
  prices?: Record<string, number>
  rules?: Rules
  calendar?: CalendarDay[]
  courts: Record<string, { 东: CourtTable; 西: CourtTable }>
  token: { configured: boolean; alive: boolean | null; updatedAt?: string | null; symlink?: boolean }
  balance: number | null
  mission: { mission: string; mode: string; targets: Target[]; rush?: { fire_at?: string }; watch?: { interval_s?: number[]; max_orders?: number; lead_min?: number }; done_reason?: string }
  missionLines: string[]
  timers: {
    busy: string | null
    rush: { armed: boolean; fireAt?: string; nextAt?: string }
    watch: { armed: boolean; nextAt?: string; intervalSec?: number }
    token: { lastCheckAt?: string; alive?: boolean | null; probeMin: number; configured: boolean }
  }
  orders: { pending: OrderRow[]; paid: OrderRow[] }
  errors: string[]
}

interface Selected { date: string; start: string; court: '东' | '西' }
interface SchedState {
  dates: string[]
  /** 窗口起点 'HH:MM'（含） */
  from: string
  /** 窗口终点 'HH:MM'（不含）：16:00→19:00 表示 16/17/18 三个起点 */
  to: string
  /** 每单时长（小时） */
  hours: number
  /** 期望场次（最多成单数） */
  sessions: number
  court: '东' | '西'
  fireAt: string
  open: boolean
  /** 未手动排序时的抢票方向：先抢早的 / 先抢晚的 */
  direction: 'early' | 'late'
  /** 手动优先级：targetKey 列表，越靠前越先抢（未列出的排在后面按 direction） */
  order: string[]
}

/** 一条 target 的唯一键（日期+时段+首选场地）。 */
export function targetKey(t: Target): string {
  return `${t.date}|${t.start}|${(t.courts ?? [])[0] ?? ''}`
}

/**
 * 窗口 × 场次 × 优先级 → targets（顺序即抢票优先级，引擎按数组顺序找第一个可订的）。
 *  - 期望 1 场：每个时段只生成一条 target，courts=[首选, 次选]，同一时段先试首选场地；
 *  - 期望 ≥2 场：每个时段按场地各生成一条（同晚两片场地各抢一场就靠这个）；
 *  - 排序：手动 order 优先，其余按「日期升序 + direction（早/晚）」。
 */
export function buildRushTargets(sched: SchedState): Target[] {
  const fromH = Number(String(sched.from).split(':')[0] ?? '0')
  const toH = Number(String(sched.to).split(':')[0] ?? '0')
  const other = sched.court === '东' ? '西' : '东'
  const raw: Target[] = []
  for (const date of [...sched.dates].sort()) {
    for (let h = fromH; h + sched.hours <= toH; h += 1) {
      const start = `${h}:00`
      if (sched.sessions > 1) {
        raw.push({ date, start, hours: sched.hours, courts: [sched.court] })
        raw.push({ date, start, hours: sched.hours, courts: [other] })
      } else {
        raw.push({ date, start, hours: sched.hours, courts: [sched.court, other] })
      }
    }
  }
  const rank = new Map(sched.order.map((k, i) => [k, i] as const))
  const dir = sched.direction === 'late' ? -1 : 1
  raw.sort((a, b) => {
    const ka = targetKey(a)
    const kb = targetKey(b)
    const ra = rank.get(ka)
    const rb = rank.get(kb)
    if (ra !== undefined || rb !== undefined) {
      if (ra === undefined) return 1
      if (rb === undefined) return -1
      return ra - rb
    }
    if (a.date !== b.date) return a.date < b.date ? -1 : 1
    return dir * (Number(a.start.split(':')[0]) - Number(b.start.split(':')[0]))
  })
  return raw.slice(0, 24)
}

const ORDER_COLUMNS: Array<{ key: keyof OrderRow; label: string }> = [
  { key: 'status', label: '状态' },
  { key: 'content', label: '内容' },
  { key: 'payMoney', label: '金额' },
  { key: 'createTime', label: '下单时间' },
  { key: 'id', label: '订单号' },
]

const STATUS_TEXT: Record<string, string> = { '0': '待付款', '1': '已付款', '2': '退款中', '3': '部分退款', '4': '全部退款', '9': '已失效' }

const STAGE_TEXT: Record<string, string> = {
  token_missing: 'token 未配置：PC 微信开一次「江南体育中心」小程序抓包后写入',
  token_invalid: 'token 已失效：需重新抓取',
  busy: '已有进行中的任务',
  duplicate_order: '目标日期已有生效订单',
}

function statusText(v: number | null): string {
  return v === null ? '-' : STATUS_TEXT[String(v)] ?? String(v)
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** 时段行名 → 该日期下的本地时间戳（小时无前导零也要能解析）。 */
function slotStartMs(date: string, sjName: string): number {
  const h = parseInt(String(sjName).split(':')[0] ?? '0', 10)
  return new Date(`${date}T${pad2(h)}:00:00`).getTime()
}

/** 表格行名 "8:00-9:00" → API 的 start "8:00"（validateTarget 只认 HH:MM）。 */
function hhOf(row: string): string {
  return String(row).split('-')[0] ?? row
}

function priceOf(sjName: string): number {
  return parseInt(String(sjName).split(':')[0] ?? '0', 10) >= 18 ? 80 : 50
}

type CellState = 'free' | 'booked' | 'past' | 'closing'

/** 格子状态：时间判断优先（已开场/来不及 → 无论有无空位都不能订）。 */
function cellStateOf(date: string, sjName: string, nowMs: number, free: boolean, leadMin: number): CellState {
  const start = slotStartMs(date, sjName)
  if (!Number.isFinite(start)) return 'booked'
  if (nowMs >= start) return 'past'
  if (nowMs > start - leadMin * 60_000) return 'closing'
  return free ? 'free' : 'booked'
}

function fmtClock(ms: number): string {
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function fmtCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '已到点'
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return h > 0 ? `${h}h${pad2(m)}m` : m > 0 ? `${m}m${pad2(sec)}s` : `${sec}s`
}

function mdOf(date: string): string {
  const d = new Date(`${date}T00:00:00`)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

async function readBody<T>(res: Response, path: string): Promise<T & { error?: string; text?: string }> {
  const raw = await res.text()
  const ct = res.headers.get('content-type') ?? ''
  if (raw.trim() === '') {
    throw new Error(`HTTP ${res.status}：${path} 返回空响应${ct === '' ? '' : `（${ct}）`}，通常是宿主路由未注册或缺少 requestBody 声明`)
  }
  try {
    return JSON.parse(raw) as T & { error?: string; text?: string }
  } catch {
    const snippet = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
    throw new Error(`HTTP ${res.status}：${path} 返回的不是 JSON（${ct || '无 content-type'}）：${snippet}`)
  }
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { cache: 'no-store', credentials: 'same-origin' })
  const body = await readBody<T>(res, path)
  if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`)
  return body
}

async function postJson<T>(path: string, payload: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const body = await readBody<T>(res, path)
  if (!res.ok) throw new Error(body?.error ?? body?.text ?? `HTTP ${res.status}`)
  return body
}

export const TENNIS_CSS = `
/* 主题适配约定（DSH ui-theme 的真实 token）：文字一律用 label token（自动黑白翻转），
   颜色只出现在描边/填充/圆点上；淡色块用 color-mix(label N%) 而不是写死 rgba(255,...)，
   这样亮色主题（白底）与暗色主题都能保证对比度。 */
.tn{
  --tn-a:var(--dsw-alias-state-success-primary,#22c55e);
  --tn-w:var(--dsw-alias-state-warn-primary,#f59e0b);
  --tn-e:var(--dsw-alias-state-error-primary,#ef4444);
  --tn-t1:var(--dsw-alias-label-primary,#1f2937);
  --tn-t2:var(--dsw-alias-label-secondary,#6b7280);
  --tn-brand:var(--dsw-alias-brand-primary,currentColor);
  --tn-line:var(--dsw-alias-border-l2,rgba(127,127,127,.28));
  --tn-line3:var(--dsw-alias-border-l3,rgba(127,127,127,.18));
  --tn-tint:color-mix(in srgb,var(--tn-t1) 3%,transparent);
  --tn-tint2:color-mix(in srgb,var(--tn-t1) 6%,transparent);
  --tn-tint3:color-mix(in srgb,var(--tn-t1) 10%,transparent);
  box-sizing:border-box;height:100%;min-height:0;overflow-y:auto;padding:22px clamp(16px,3vw,40px) 56px;
  display:flex;flex-direction:column;gap:14px;color:var(--tn-t1);background:transparent}
.tn *{box-sizing:border-box}
.tn-num{font-variant-numeric:tabular-nums;font-feature-settings:"tnum"}

/* ── Hero ── */
.tn-hero{display:flex;flex-wrap:wrap;gap:16px;align-items:flex-end;justify-content:space-between;
  padding:18px 20px;border-radius:16px;border:.5px solid var(--tn-line);
  background:linear-gradient(135deg,color-mix(in srgb,var(--tn-a) 13%,transparent),color-mix(in srgb,var(--tn-a) 4%,transparent) 45%,transparent 85%)}
.tn-eyebrow{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--tn-t2)}
.tn-title{margin:2px 0 0;font-size:22px;line-height:30px;font-weight:650;letter-spacing:-.01em;color:var(--tn-t1)}
.tn-clock{margin-top:6px;font-size:12px;color:var(--tn-t2);display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.tn-dot{width:6px;height:6px;border-radius:50%;background:var(--tn-a);box-shadow:0 0 0 3px color-mix(in srgb,var(--tn-a) 22%,transparent)}
.tn-kpis{display:grid;grid-template-columns:repeat(4,minmax(84px,1fr));gap:8px;flex:1 1 360px;max-width:520px}
.tn-kpi{padding:9px 11px;border-radius:11px;border:.5px solid var(--tn-line);background:var(--tn-tint)}
.tn-kpi b{display:block;font-size:17px;line-height:22px;font-weight:640;color:var(--tn-t1)}
.tn-kpi span{font-size:11px;color:var(--tn-t2)}

/* ── Panel ── */
.tn-panel{border:.5px solid var(--tn-line);border-radius:14px;padding:14px 16px;
  display:flex;flex-direction:column;gap:12px;background:var(--tn-tint)}
.tn-panel-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;justify-content:space-between}
.tn-panel-title{font-size:13px;font-weight:620;letter-spacing:.01em;display:flex;align-items:center;gap:8px;color:var(--tn-t1)}
.tn-panel-title i{font-style:normal;font-size:11px;font-weight:400;color:var(--tn-t2)}

/* ── Segmented ── */
.tn-seg{display:inline-flex;padding:2px;gap:2px;border-radius:9px;background:var(--tn-tint2);border:.5px solid var(--tn-line)}
.tn-seg button{font:inherit;font-size:12px;line-height:18px;padding:4px 12px;border:0;border-radius:7px;
  background:transparent;color:var(--tn-t2);cursor:pointer;transition:background .15s,color .15s}
.tn-seg button.sel{background:var(--tn-tint3);color:var(--tn-t1);font-weight:600;
  box-shadow:inset 0 0 0 .5px var(--tn-line)}
.tn-seg button:hover:not(.sel){color:var(--tn-t1)}

/* ── Legend ── */
.tn-legend{display:flex;gap:12px;flex-wrap:wrap;font-size:11px;color:var(--tn-t2)}
.tn-legend i{display:inline-flex;align-items:center;gap:5px;font-style:normal}
.tn-legend em{width:9px;height:9px;border-radius:3px;display:inline-block;border:.5px solid var(--tn-line)}

/* ── Banner ── */
.tn-banner{font-size:12px;line-height:18px;padding:8px 12px;border-radius:9px;
  background:color-mix(in srgb,var(--tn-w) 12%,transparent);
  border:.5px solid color-mix(in srgb,var(--tn-w) 42%,transparent);color:var(--tn-t1)}
.tn-banner.info{background:color-mix(in srgb,var(--tn-brand) 8%,transparent);
  border-color:var(--tn-line)}

/* ── Booking grid ── */
.tn-grid{border-radius:12px;overflow:hidden;border:.5px solid var(--tn-line)}
.tn-grid-head,.tn-grid-row{display:grid;grid-template-columns:104px minmax(0,1fr) minmax(0,1fr);align-items:stretch}
.tn-grid-head{font-size:11px;letter-spacing:.03em;color:var(--tn-t2);background:var(--tn-tint2)}
.tn-grid-head div{padding:7px 10px}
.tn-grid-head div+div{border-left:.5px solid var(--tn-line3)}
.tn-grid-row+.tn-grid-row{border-top:.5px solid var(--tn-line3)}
.tn-grid-row>.tn-time{font-size:11.5px;color:var(--tn-t2);padding:7px 10px;display:flex;align-items:center;
  white-space:nowrap;background:var(--tn-tint)}
.tn-cell{margin:3px;min-height:32px;padding:6px 9px;border-radius:8px;border:.5px solid transparent;
  font:inherit;font-size:12px;line-height:16px;display:flex;align-items:center;justify-content:space-between;gap:6px;
  cursor:pointer;background:transparent;color:var(--tn-t1);transition:transform .12s,background .15s,border-color .15s}
.tn-cell:hover:not(:disabled){transform:translateY(-1px)}
.tn-cell:disabled{cursor:not-allowed}
.tn-cell .tn-price{font-weight:560;color:inherit}
.tn-cell .tn-tag{font-size:10.5px;display:inline-flex;align-items:center;gap:4px;color:var(--tn-t2)}
.tn-cell .tn-tag::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.9}
.tn-cell.free{background:color-mix(in srgb,var(--tn-a) 14%,transparent);
  border-color:color-mix(in srgb,var(--tn-a) 44%,transparent)}
.tn-cell.free .tn-tag{color:color-mix(in srgb,var(--tn-a) 72%,var(--tn-t1))}
.tn-cell.free:hover{background:color-mix(in srgb,var(--tn-a) 22%,transparent)}
.tn-cell.booked{background:var(--tn-tint2);border-style:dashed;border-color:var(--tn-line3)}
.tn-cell.booked:hover{border-color:var(--tn-line)}
.tn-cell.past{background:transparent;color:var(--tn-t2);opacity:.55;text-decoration:line-through}
.tn-cell.closing{background:color-mix(in srgb,var(--tn-w) 14%,transparent);
  border-color:color-mix(in srgb,var(--tn-w) 42%,transparent)}
.tn-cell.closing .tn-tag{color:color-mix(in srgb,var(--tn-w) 72%,var(--tn-t1))}
.tn-cell.sel{outline:2px solid var(--tn-brand);outline-offset:1px;border-color:transparent}
.tn-cell.mission{box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--tn-brand) 55%,transparent)}
.tn-cell .tn-flag{font-size:10px;padding:1px 6px;border-radius:99px;background:var(--tn-tint3);
  color:var(--tn-t1);border:.5px solid var(--tn-line)}

/* ── Dock（选中动作条）── */
.tn-dock{display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:11px 14px;border-radius:13px;
  border:.5px solid var(--tn-line);
  background:linear-gradient(90deg,color-mix(in srgb,var(--tn-a) 10%,transparent),transparent 55%),var(--tn-tint)}
.tn-dock-sel{font-size:12px;line-height:18px;min-width:180px;flex:1 1 200px;color:var(--tn-t1)}
.tn-dock-sel b{font-size:13px;color:var(--tn-t1)}
.tn-dock-sel span{display:block;color:var(--tn-t2);font-size:11px}

/* ── Buttons ── */
.tn-btn{font:inherit;font-size:12px;line-height:18px;padding:6px 13px;border-radius:9px;cursor:pointer;
  border:.5px solid var(--tn-line);background:transparent;color:var(--tn-t1);
  transition:background .15s,border-color .15s,transform .12s}
.tn-btn:hover:not(:disabled){background:var(--tn-tint2)}
.tn-btn:active:not(:disabled){transform:translateY(1px)}
.tn-btn:disabled{opacity:.42;cursor:not-allowed}
.tn-btn.primary{background:var(--dsw-alias-button-primary-fill,var(--tn-t1));
  border-color:transparent;color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-bg-base,#fff));font-weight:600}
.tn-btn.primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-button-primary-fill,var(--tn-t1)));filter:brightness(1.05)}
.tn-btn.ghost{color:var(--tn-t2)}
.tn-btn.warn{border-color:color-mix(in srgb,var(--tn-w) 50%,transparent);color:var(--tn-t1)}
.tn-btn.warn:hover:not(:disabled){background:color-mix(in srgb,var(--tn-w) 12%,transparent)}
.tn-btn.danger{border-color:color-mix(in srgb,var(--tn-e) 45%,transparent);color:var(--tn-e)}
.tn-btn.danger:hover:not(:disabled){background:color-mix(in srgb,var(--tn-e) 10%,transparent)}
.tn-btn.sm{padding:4px 9px;font-size:11.5px}

/* ── Inputs ── */
.tn-field{display:flex;flex-direction:column;gap:4px}
.tn-field>label{font-size:11px;color:var(--tn-t2)}
.tn-input,.tn-select{font:inherit;font-size:12px;line-height:18px;padding:6px 9px;border-radius:8px;
  border:.5px solid var(--tn-line);background:var(--tn-tint2);color:var(--tn-t1);min-width:0}
.tn-input::placeholder{color:var(--tn-t2)}
.tn-input:focus,.tn-select:focus{outline:none;border-color:var(--tn-brand)}
.tn-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}

/* ── Chips ── */
.tn-chips{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.tn-chip{font-size:11.5px;line-height:16px;padding:3px 9px;border-radius:99px;
  border:.5px solid var(--tn-line);color:var(--tn-t2);display:inline-flex;gap:5px;align-items:center;background:var(--tn-tint)}
.tn-chip.ok{color:var(--tn-t1);border-color:color-mix(in srgb,var(--tn-a) 42%,transparent);
  background:color-mix(in srgb,var(--tn-a) 12%,transparent)}
.tn-chip.bad{color:var(--tn-e);border-color:color-mix(in srgb,var(--tn-e) 42%,transparent);
  background:color-mix(in srgb,var(--tn-e) 10%,transparent)}
.tn-chip.warn{color:var(--tn-t1);border-color:color-mix(in srgb,var(--tn-w) 45%,transparent);
  background:color-mix(in srgb,var(--tn-w) 12%,transparent)}
.tn-choice{font:inherit;font-size:11.5px;line-height:16px;padding:5px 10px;border-radius:8px;cursor:pointer;
  border:.5px solid var(--tn-line);background:var(--tn-tint);color:var(--tn-t2)}
.tn-choice:hover{color:var(--tn-t1);border-color:var(--tn-t2)}
.tn-choice.on{background:color-mix(in srgb,var(--tn-a) 14%,transparent);
  border-color:color-mix(in srgb,var(--tn-a) 48%,transparent);color:var(--tn-t1);font-weight:600}
.tn-choice small{opacity:.72;margin-left:4px}

/* ── 任务/订单 ── */
.tn-pre{font-size:12px;line-height:19px;white-space:pre-wrap;color:var(--tn-t2);font-family:inherit;margin:0}
.tn-err{font-size:12px;line-height:18px;color:var(--tn-e)}
.tn-msg{font-size:12px;line-height:18px;padding:8px 12px;border-radius:9px;background:var(--tn-tint2);
  border:.5px solid var(--tn-line);white-space:pre-wrap;color:var(--tn-t1)}
.tn-table{width:100%;border-collapse:collapse;font-size:12px;line-height:18px}
.tn-table th,.tn-table td{text-align:left;padding:7px 9px;border-bottom:.5px solid var(--tn-line3);
  font-weight:400;color:var(--tn-t1)}
.tn-table th{color:var(--tn-t2);cursor:pointer;user-select:none;white-space:nowrap;font-size:11px}
.tn-table th:hover{color:var(--tn-t1)}
.tn-table tr:hover td{background:var(--tn-tint)}
.tn-empty{font-size:12px;color:var(--tn-t2);padding:6px 0}
.tn-sub{font-size:11.5px;color:var(--tn-t2)}
.tn-compact{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;
  padding:14px 16px;border-radius:12px;border:.5px dashed var(--tn-line);background:var(--tn-tint)}
.tn-prio-title{font-size:11px;color:var(--tn-t2)}
.tn-prio{display:flex;flex-direction:column;gap:4px}
.tn-prio-row{display:flex;align-items:center;gap:10px;padding:5px 9px;border-radius:8px;
  border:.5px solid var(--tn-line);background:var(--tn-tint);cursor:pointer;
  transition:border-color .15s,background .15s}
.tn-prio-row:hover{border-color:var(--tn-t2)}
.tn-prio-row:focus-visible{outline:2px solid var(--tn-brand);outline-offset:1px}
.tn-prio-row.picked{border-color:color-mix(in srgb,var(--tn-a) 52%,transparent);
  background:color-mix(in srgb,var(--tn-a) 12%,transparent)}
.tn-prio-rank{font-size:10.5px;font-weight:600;padding:1px 7px;border-radius:99px;
  background:var(--dsw-alias-button-primary-fill,var(--tn-t1));
  color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-bg-base,#fff))}
.tn-prio-row.first{border-color:color-mix(in srgb,var(--tn-a) 48%,transparent);
  background:color-mix(in srgb,var(--tn-a) 10%,transparent)}
.tn-prio-idx{width:18px;height:18px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;
  font-size:10.5px;font-weight:600;background:var(--tn-tint3);color:var(--tn-t1);flex:none}
.tn-prio-row.first .tn-prio-idx{background:var(--dsw-alias-button-primary-fill,var(--tn-t1));
  color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-bg-base,#fff))}
.tn-prio-main{flex:1;font-size:12px;color:var(--tn-t1)}
.tn-compact-main b{display:block;font-size:13px;font-weight:600;margin-bottom:3px;color:var(--tn-t1)}
.tn-compact-main span{font-size:11.5px;color:var(--tn-t2);line-height:17px}
@media (max-width:640px){
  .tn-kpis{grid-template-columns:repeat(2,minmax(84px,1fr))}
  .tn-grid-head,.tn-grid-row{grid-template-columns:84px minmax(0,1fr) minmax(0,1fr)}
  .tn-cell{padding:5px 6px}
}
`

/* ────────────────────────── 视图（纯展示，便于离线渲染预览） ────────────────────────── */

export interface TennisVM {
  data: Overview | null
  error: string
  busy: string
  message: string
  nowMs: number
  day: 'today' | 'tomorrow'
  selected: Selected | null
  dry: boolean
  tokenDraft: string
  sched: SchedState
  sort: { key: keyof OrderRow; dir: 1 | -1 }
}

export interface TennisActions {
  onRefresh: () => void
  onDay: (d: 'today' | 'tomorrow') => void
  onSelect: (s: Selected | null) => void
  onBook: () => void
  onWatch: () => void
  onRush: () => void
  onFire: () => void
  onTick: () => void
  onAbort: () => void
  onTokenCheck: () => void
  onTokenDraft: (v: string) => void
  onSaveToken: () => void
  onDry: (v: boolean) => void
  onSched: (patch: Partial<SchedState>) => void
  onDispatch: () => void
  onSort: (k: keyof OrderRow) => void
}

function Chip(props: { tone?: 'ok' | 'bad' | 'warn' | ''; children: ReactNode }) {
  return <span className={`tn-chip ${props.tone ?? ''}`}>{props.children}</span>
}

export function TennisView(props: TennisVM & TennisActions) {
  const { data, error, busy, message, nowMs, day, selected, dry, tokenDraft, sched, sort } = props
  const schedRef = useRef<HTMLDivElement | null>(null)
  const dates = data?.dates ?? []
  const activeDate = dates[day === 'today' ? 0 : 1] ?? ''
  const hours = data?.hours ?? HOURS
  const rules = data?.rules
  const leadMin = rules?.leadMin ?? 60
  const courts = data && activeDate ? data.courts[activeDate] : undefined
  const tokenAlive = data?.token?.alive
  const missionActive = (data?.mission?.mission ?? 'none') !== 'none'
  const fireAt = rules?.fireAt ?? '08:59:58'

  const dayStats = useMemo(() => {
    const out: Record<string, { free: number; booked: number; past: number; closing: number }> = {}
    for (const d of dates) {
      const table = data?.courts?.[d]
      const stat = { free: 0, booked: 0, past: 0, closing: 0 }
      for (const court of ['东', '西'] as const) {
        const t = table?.[court]
        for (const h of hours) {
          const free = t?.free?.includes(h) === true
          const booked = t?.booked?.includes(h) === true
          if (!free && !booked) continue
          stat[cellStateOf(d, h, nowMs, free, leadMin)] += 1
        }
      }
      out[d] = stat
    }
    return out
  }, [data, dates, hours, nowMs, leadMin])

  const todayStat = dates[0] !== undefined ? dayStats[dates[0]] : undefined
  const tomorrowStat = dates[1] !== undefined ? dayStats[dates[1]] : undefined
  const todayClosed = todayStat !== undefined && todayStat.free + todayStat.booked + todayStat.closing === 0

  const selectedState: CellState | null = useMemo(() => {
    if (selected === null) return null
    const t = data?.courts?.[selected.date]?.[selected.court]
    const free = t?.free?.includes(selected.start) === true
    return cellStateOf(selected.date, selected.start, nowMs, free, leadMin)
  }, [data, selected, nowMs, leadMin])

  /** 该日是否有排期数据（API 只回 今/明；今天收场或明天未放场时是空表）。 */
  const dayHasData = useMemo(() => {
    const table = activeDate === '' ? undefined : data?.courts?.[activeDate]
    if (table === undefined) return false
    return (['东', '西'] as const).some((c) => (table[c]?.free?.length ?? 0) + (table[c]?.booked?.length ?? 0) > 0)
  }, [data, activeDate])

  /** 紧凑态：今天已收场（只剩已过），或明天尚未放场（接口无排期）—— 不必画 14 行空表。 */
  const compact = activeDate !== '' && (day === 'today' ? todayClosed : !dayHasData)

  const missionKeys = useMemo(() => {
    const keys = new Set<string>()
    for (const t of data?.mission?.targets ?? []) {
      for (const c of t.courts ?? ['东', '西']) keys.add(`${t.date}|${t.start}|${c}`)
    }
    return keys
  }, [data])

  const nextFireMs = data?.timers?.rush?.nextAt ? new Date(data.timers.rush.nextAt).getTime() : null

  const orderRows = (list: OrderRow[] | undefined): OrderRow[] => {
    const rows = [...(list ?? [])]
    rows.sort((a, b) => {
      const av = a[sort.key]
      const bv = b[sort.key]
      const an = typeof av === 'number' ? av : Number(av)
      const bn = typeof bv === 'number' ? bv : Number(bv)
      const bothNum = Number.isFinite(an) && Number.isFinite(bn) && String(av).trim() !== '' && String(bv).trim() !== ''
      if (bothNum) return (an - bn) * sort.dir
      return String(av ?? '').localeCompare(String(bv ?? '')) * sort.dir
    })
    return rows
  }

  const futureDays = (data?.calendar ?? []).filter((d) => d.state === 'future')
  // 22:00 闭馆：窗口起点必须放得下每单时长，终点必须晚于起点。
  const HOURS_INT = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]
  const windowFroms = HOURS_INT.filter((h) => h + sched.hours <= 22).map((h) => `${h}:00`)
  const windowTos = HOURS_INT.filter((h) => h > Number(String(sched.from).split(':')[0] ?? '0')).map((h) => `${h}:00`).concat('22:00').filter((v, i, a) => a.indexOf(v) === i)
  const [prioExpanded, setPrioExpanded] = useState(false)
  const rushTargets = buildRushTargets(sched)
  /** 手动调整优先级：把当前可见顺序整体物化成 order（之后的自动排序不再插手）。 */
  const movePriority = (index: number, delta: number): void => {
    const keys = rushTargets.map((t) => targetKey(t))
    const j = index + delta
    if (j < 0 || j >= keys.length) return
    const next = [...keys]
    const tmp = next[index] as string
    next[index] = next[j] as string
    next[j] = tmp
    props.onSched({ order: next })
  }

  /** 点一行 = 按点击先后排队：第 1 次点的是第 1 优先，第 2 次点的是第 2 优先；
   *  再点一次取消它（后面的自动补位）。抢场时引擎就是按这个顺序逐格尝试。 */
  const queueByClick = (key: string): void => {
    const already = sched.order.includes(key)
    const next = already ? sched.order.filter((k) => k !== key) : [...sched.order, key]
    props.onSched({ order: next })
  }
  const queueRank = (key: string): number => sched.order.indexOf(key) + 1
  const estCost = (() => {
    if (rushTargets.length === 0) return 0
    const perOrder = Math.max(...rushTargets.map((t) => priceOf(t.start))) * sched.hours
    return perOrder * sched.sessions
  })()
  const balanceWarn = data?.balance !== null && data?.balance !== undefined && data.balance < estCost ? ' ⚠️余额不足' : ''
  const perDaySlots = Math.max(0, Number(String(sched.to).split(':')[0] ?? '0') - Number(String(sched.from).split(':')[0] ?? '0') - sched.hours + 1)
  const windowHint = sched.dates.length > 0 && perDaySlots === 0
    ? '窗口放不下一单（终点 − 起点 < 每单时长），请调宽窗口或缩短时长'
    : sched.sessions > perDaySlots && perDaySlots > 0
      ? `单日窗口只有 ${perDaySlots} 个起始时刻，期望 ${sched.sessions} 场要靠多日期一起凑`
      : ''
  // 只要「没开场且没到入场门槛」，今天/明天都允许立即预订（时间判断优先于日期）。
  const canBookNow = selected !== null && selectedState === 'free'
  const canWatch = selected !== null && selectedState === 'booked'
  const rushHint = selected !== null
    ? `${mdOf(selected.date)} ${selected.start}×${selected.court}边 → 开放日 09:00 蹲守`
    : '选一个时段后再预约，或直接在下方选多天'

  return (
    <div className="tn">
      <style>{TENNIS_CSS}</style>

      {/* ── Hero ── */}
      <div className="tn-hero">
        <div>
          <div className="tn-eyebrow">江南体育中心 · 网球</div>
          <h1 className="tn-title">场地预订</h1>
          <div className="tn-clock tn-num">
            <span className="tn-dot" />
            服务器 {fmtClock(nowMs)}
            {data?.serverTime ? <span style={{ opacity: 0.7 }}>· 已对时</span> : <span style={{ opacity: 0.7 }}>· 等待对时</span>}
            {rules ? <span style={{ opacity: 0.7 }}>· 入场门槛 {leadMin} 分钟</span> : null}
          </div>
        </div>
        <div className="tn-kpis">
          <div className="tn-kpi">
            <b className="tn-num">{todayStat ? todayStat.free : '—'}</b>
            <span>今日可订</span>
          </div>
          <div className="tn-kpi">
            <b className="tn-num">{tomorrowStat ? tomorrowStat.free : '—'}</b>
            <span>明日可订</span>
          </div>
          <div className="tn-kpi">
            <b className="tn-num">{data?.balance === null || data?.balance === undefined ? '—' : `¥${data.balance.toFixed(0)}`}</b>
            <span>会员卡余额</span>
          </div>
          <div className="tn-kpi">
            <b className="tn-num">{nextFireMs !== null ? fmtCountdown(nextFireMs - nowMs) : fireAt}</b>
            <span>{nextFireMs !== null ? `下次开抢 ${fireAt}` : '开抢时刻'}</span>
          </div>
        </div>
      </div>

      {error !== '' ? <div className="tn-err">读取失败：{error}</div> : null}
      {(data?.errors ?? []).map((code) => (
        <div key={code} className="tn-sub">{STAGE_TEXT[code.split(' ')[0]] ?? code}</div>
      ))}

      {/* ── 场地网格 ── */}
      <div className="tn-panel">
        <div className="tn-panel-head">
          <div className="tn-panel-title">场地 <i>{activeDate ? `${activeDate} 周${data?.calendar?.find((c) => c.date === activeDate)?.weekday ?? ''}` : ''}</i></div>
          <div className="tn-row">
            <div className="tn-seg">
              <button className={day === 'today' ? 'sel' : ''} onClick={() => props.onDay('today')}>今天</button>
              <button className={day === 'tomorrow' ? 'sel' : ''} onClick={() => props.onDay('tomorrow')}>明天</button>
            </div>
            <button className="tn-btn sm" onClick={props.onRefresh} disabled={busy !== ''}>刷新</button>
          </div>
        </div>

        <div className="tn-legend">
          <i><em style={{ background: 'rgba(34,197,94,.5)' }} />可订</i>
          <i><em style={{ background: 'rgba(148,163,184,.45)' }} />已订</i>
          <i><em style={{ background: 'rgba(245,158,11,.5)' }} />临近开场</i>
          <i><em style={{ background: 'rgba(148,163,184,.18)' }} />已过</i>
          <i><em style={{ background: 'rgba(96,165,250,.6)' }} />任务中</i>
        </div>

        {day === 'tomorrow' && dayHasData && (tomorrowStat?.free ?? 0) === 0 ? (
          <div className="tn-banner info">明天已无可订空场 —— 点已订的时段可以开「监控捡漏」，或对后天起「预约开抢」。</div>
        ) : null}

        {compact ? (
          <div className="tn-compact">
            <div className="tn-compact-main">
              <b>{day === 'today' ? '今天已收场' : activeDate === '' ? '等待对时' : '明天还没放场'}</b>
              <span>
                {day === 'today'
                  ? `营业 08:00–22:00，今日 14 个时段已全部结束或订满；直接看明天，或把后天起排进预约。`
                  : activeDate === ''
                    ? '服务器时间未取到，稍后点刷新。'
                    : `${activeDate} 的场次由场馆每天 09:00 放出，插件会在 ${fireAt} 自动蹲守；也可以先排进下方「预约开抢」。`}
              </span>
            </div>
            <div className="tn-row">
              {day === 'today' ? <button className="tn-btn sm" onClick={() => props.onDay('tomorrow')}>看明天 →</button> : null}
              <button
                className="tn-btn sm primary"
                onClick={() => {
                  const next = (data?.calendar ?? []).find((d) => d.state === 'future')
                  props.onSched({ dates: next ? [next.date] : sched.dates, open: true })
                  schedRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
                }}
              >排进预约 →</button>
            </div>
          </div>
        ) : (
        <div className="tn-grid">
          <div className="tn-grid-head">
            <div>时段</div>
            <div>东边场地</div>
            <div>西边场地</div>
          </div>
          {hours.map((h) => (
            <div className="tn-grid-row" key={h}>
              <div className="tn-time tn-num">{h}</div>
              {(['东', '西'] as const).map((court) => {
                const table = courts?.[court]
                const free = table?.free?.includes(h) === true
                const booked = table?.booked?.includes(h) === true
                if (!free && !booked) {
                  return (
                    <div className="tn-cell past" key={`${court}-${h}`} style={{ justifyContent: 'center' }}>
                      {activeDate === '' ? '—' : dayHasData ? '—' : '未放场'}
                    </div>
                  )
                }
                const st = cellStateOf(activeDate, h, nowMs, free, leadMin)
                const on = selected !== null && selected.date === activeDate && selected.start === h && selected.court === court
                const inMission = missionKeys.has(`${activeDate}|${h}|${court}`)
                const price = priceOf(h)
                const tag = st === 'free' ? '可订' : st === 'booked' ? '已订' : st === 'closing' ? '临近' : '已过'
                const clickable = st === 'free' || st === 'booked'
                return (
                  <button
                    key={`${court}-${h}`}
                    className={`tn-cell tn-num ${st} ${on ? 'sel' : ''} ${inMission ? 'mission' : ''}`}
                    disabled={!clickable}
                    title={st === 'free' ? `立即预订 ¥${price}` : st === 'booked' ? '已订 —— 点击可开监控捡漏' : st === 'past' ? '时段已过' : `距开场不足 ${leadMin} 分钟`}
                    onClick={() => props.onSelect(on ? null : { date: activeDate, start: h, court })}
                  >
                    <span className="tn-price">¥{price}</span>
                    <span className="tn-tag">{inMission ? <span className="tn-flag">任务</span> : tag}</span>
                  </button>
                )
              })}
            </div>
          ))}
        </div>
        )}
      </div>

      {/* ── 选中动作条（紧凑态没有可点格子，直接隐藏） ── */}
      {compact ? null : <div className="tn-dock">
        <div className="tn-dock-sel">
          {selected === null ? (
            <>
              <b>未选择</b>
              <span>点格子选目标：可订 → 立即预订；已订 → 监控捡漏；想抢以后多天 → 预约开抢</span>
            </>
          ) : (
            <>
              <b className="tn-num">{mdOf(selected.date)} {selected.start} · {selected.court}边 · ¥{priceOf(selected.start)}</b>
              <span>
                {selectedState === 'free' ? '现在有空位，可以直接下单' : null}
                {selectedState === 'booked' ? `已被订 —— 可以开监控，开场前 ${leadMin} 分钟停止` : null}
                {selectedState === 'closing' ? `距开场不足 ${leadMin} 分钟，不再接单` : null}
                {selectedState === 'past' ? '时段已过' : null}
              </span>
            </>
          )}
        </div>
        <label className="tn-sub" style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={dry} onChange={(e) => props.onDry(e.target.checked)} /> dry（只构造不提交）
        </label>
        <button className="tn-btn primary" onClick={props.onBook} disabled={!canBookNow || busy !== ''}>立即预订</button>
        <button className="tn-btn warn" onClick={props.onWatch} disabled={!canWatch || busy !== ''}>监控捡漏</button>
        <button
          className="tn-btn"
          onClick={() => { props.onRush(); schedRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }) }}
          disabled={busy !== ''}
          title={rushHint}
        >预约开抢</button>
      </div>}

      {/* ── 预约开抢 ── */}
      <div className="tn-panel" ref={schedRef}>
        <div className="tn-panel-head">
          <div className="tn-panel-title">预约开抢 <i>每天 {fireAt} 蹲守；未来日期在开放日（前一天）自动开火</i></div>
          <div className="tn-row">
            <Chip tone={sched.dates.length > 0 ? 'ok' : ''}>
              {sched.dates.length === 0 ? '未选日期' : `${sched.dates.length} 天 · 期望 ${sched.sessions} 场`}
            </Chip>
          </div>
        </div>

        <div className="tn-row" style={{ alignItems: 'flex-end' }}>
          <div className="tn-field">
            <label>时段窗口（在该区间里找空场）</label>
            <div className="tn-row" style={{ gap: 6 }}>
              <select
                className="tn-select"
                value={sched.from}
                onChange={(e) => {
                  const from = e.target.value
                  const fromH = Number(from.split(':')[0])
                  const minTo = fromH + sched.hours
                  const toH = Number(String(sched.to).split(':')[0] ?? '0')
                  props.onSched({ from, ...(toH < minTo ? { to: `${minTo}:00` } : {}) })
                }}
              >
                {windowFroms.map((h) => <option key={h} value={h}>{h}</option>)}
              </select>
              <span className="tn-sub">→</span>
              <select className="tn-select" value={sched.to} onChange={(e) => props.onSched({ to: e.target.value })}>
                {windowTos.map((h) => <option key={h} value={h}>{h}</option>)}
              </select>
            </div>
          </div>
          <div className="tn-field">
            <label>每单时长</label>
            <select
              className="tn-select"
              value={String(sched.hours)}
              onChange={(e) => {
                const h = Number(e.target.value) === 2 ? 2 : 1
                const fromH = Number(String(sched.from).split(':')[0] ?? '0')
                const toH = Number(String(sched.to).split(':')[0] ?? '0')
                props.onSched({ hours: h, ...(toH < fromH + h ? { to: `${Math.min(22, fromH + h)}:00` } : {}) })
              }}
            >
              <option value="1">1 小时</option>
              <option value="2">2 小时（同片场地连订）</option>
            </select>
          </div>
          <div className="tn-field">
            <label>期望场次</label>
            <select
              className="tn-select"
              value={String(sched.sessions)}
              onChange={(e) => props.onSched({ sessions: Math.max(1, Math.min(3, Number(e.target.value) || 1)) })}
            >
              <option value="1">1 场（抢到就停）</option>
              <option value="2">2 场</option>
              <option value="3">3 场</option>
            </select>
          </div>
          <div className="tn-field">
            <label>抢票方向</label>
            <select
              className="tn-select"
              value={sched.direction}
              onChange={(e) => props.onSched({ direction: e.target.value === 'late' ? 'late' : 'early', order: [] })}
            >
              <option value="early">先抢早的</option>
              <option value="late">先抢晚的</option>
            </select>
          </div>
          <div className="tn-field">
            <label>场地优先</label>
            <select className="tn-select" value={sched.court} onChange={(e) => props.onSched({ court: e.target.value === '东' ? '东' : '西' })}>
              <option value="西">西边优先</option>
              <option value="东">东边优先</option>
            </select>
          </div>
          <div className="tn-field">
            <label>开抢时刻</label>
            <input className="tn-input tn-num" style={{ width: 104 }} value={sched.fireAt} onChange={(e) => props.onSched({ fireAt: e.target.value })} />
          </div>
        </div>

        <div className="tn-field">
          <label>选择日期（可多选；明天已开放，直接订更快）</label>
          <div className="tn-chips">
            {(data?.calendar ?? []).map((d) => {
              const on = sched.dates.includes(d.date)
              return (
                <button
                  key={d.date}
                  className={`tn-choice ${on ? 'on' : ''}`}
                  onClick={() => props.onSched({
                    dates: on ? sched.dates.filter((x) => x !== d.date) : [...sched.dates, d.date].sort(),
                  })}
                  title={d.state === 'future' ? `开放日 ${d.openDay} 09:00` : '已开放'}
                >
                  {mdOf(d.date)} 周{d.weekday}
                  <small>{d.state === 'future' ? '待开放' : d.state === 'today' ? '今天' : '明天'}</small>
                </button>
              )
            })}
            {futureDays.length === 0 ? <span className="tn-sub">（宿主未返回日历：多为 token 未生效）</span> : null}
          </div>
        </div>

        <div className="tn-field">
          <div className="tn-row" style={{ justifyContent: 'space-between' }}>
            <span className="tn-prio-title">
              抢票顺序 —— 点一行就按点击先后排队（第 1 次点的是第 1 优先，第 2 次点的是第 2 优先，再点一次取消）；抢场时就是按这个顺序逐格尝试
            </span>
            {sched.order.length > 0 ? (
              <button className="tn-btn ghost sm" onClick={() => props.onSched({ order: [] })}>清空手选顺序</button>
            ) : null}
          </div>
          <div className="tn-prio">
            {rushTargets.length === 0 ? <div className="tn-empty">先选日期与时段窗口</div> : null}
            {(prioExpanded ? rushTargets : rushTargets.slice(0, 4)).map((t, i) => {
              const key = targetKey(t)
              const rank = queueRank(key)
              const picked = rank > 0
              return (
                <div
                  className={`tn-prio-row ${picked ? 'picked' : ''} ${i === 0 ? 'first' : ''}`}
                  key={key}
                  role="button"
                  tabIndex={0}
                  title={picked ? `第 ${rank} 优先（点击取消）` : '点击把它排到下一个顺位'}
                  onClick={() => queueByClick(key)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); queueByClick(key) } }}
                >
                  <span className="tn-prio-idx tn-num">{i + 1}</span>
                  <span className="tn-prio-main tn-num">
                    {mdOf(t.date)} 周{(data?.calendar ?? []).find((c) => c.date === t.date)?.weekday ?? ''} · {t.start} · {(t.courts ?? []).join('→')}边
                  </span>
                  {picked ? <span className="tn-prio-rank">第 {rank} 选</span> : <span className="tn-sub">点击排队</span>}
                  <div className="tn-row" style={{ gap: 4 }} onClick={(e) => e.stopPropagation()}>
                    <button
                      className="tn-btn ghost sm"
                      title="上移一位"
                      onClick={() => movePriority(i, -1)}
                      disabled={i === 0}
                    >↑</button>
                    <button
                      className="tn-btn ghost sm"
                      title="下移一位"
                      onClick={() => movePriority(i, 1)}
                      disabled={i === rushTargets.length - 1}
                    >↓</button>
                  </div>
                </div>
              )
            })}
            {rushTargets.length > 4 ? (
              <button className="tn-btn ghost sm" style={{ alignSelf: 'flex-start' }} onClick={() => setPrioExpanded((v) => !v)}>
                {prioExpanded ? '收起' : `展开全部 ${rushTargets.length} 条候选`}
              </button>
            ) : null}
          </div>
        </div>

        <div className="tn-row" style={{ justifyContent: 'space-between', alignItems: 'flex-end' }}>
          <span className="tn-sub">
            {sched.dates.length === 0
              ? '选日期后派发：每个日期 × 窗口内每个起始时刻各一条目标，抢够期望场次即停'
              : `${sched.dates.map(mdOf).join(' / ')} · ${sched.from}–${sched.to} · 每单 ${sched.hours}h · 期望 ${sched.sessions} 场 · 候选 ${rushTargets.length} 个 · 首选 ${rushTargets[0] !== undefined ? `${mdOf(rushTargets[0].date)} ${rushTargets[0].start} ${String((rushTargets[0].courts ?? [])[0] ?? '')}边` : '—'} · 上限约 ¥${estCost}${balanceWarn}`}
          </span>
          <div className="tn-row">
            <button className="tn-btn ghost sm" onClick={() => props.onSched({ dates: futureDays.map((d) => d.date) })} disabled={futureDays.length === 0}>全选待开放</button>
            <button className="tn-btn ghost sm" onClick={() => props.onSched({ dates: [] })} disabled={sched.dates.length === 0}>清空</button>
            <button className="tn-btn primary" onClick={props.onDispatch} disabled={rushTargets.length === 0 || busy !== ''}>派发预约</button>
          </div>
        </div>
        {windowHint !== '' ? <div className="tn-sub">⚠️ {windowHint}</div> : null}
      </div>

      {/* ── 任务 / 定时器 ── */}
      <div className="tn-panel">
        <div className="tn-panel-head">
          <div className="tn-panel-title">任务 {data?.timers?.busy ? <i>运行中：{data.timers.busy}</i> : <i>空闲</i>}</div>
          <div className="tn-row">
            <button className="tn-btn sm" onClick={props.onFire} disabled={!missionActive || busy !== ''}>立即开火</button>
            <button className="tn-btn sm" onClick={props.onTick} disabled={!missionActive || busy !== ''}>推一轮捡漏</button>
            <button className="tn-btn sm danger" onClick={props.onAbort} disabled={!missionActive || busy !== ''}>中止</button>
          </div>
        </div>
        <pre className="tn-pre">{(data?.missionLines ?? ['读取中…']).join('\n')}</pre>
        <div className="tn-chips">
          <Chip tone={data?.timers?.rush?.armed ? 'ok' : ''}>
            rush {data?.timers?.rush?.armed ? `已排 ${data.timers.rush.nextAt ? new Date(data.timers.rush.nextAt).toLocaleString('zh-CN') : ''}` : '未排'}
          </Chip>
          <Chip tone={data?.timers?.watch?.armed ? 'ok' : ''}>
            watch {data?.timers?.watch?.armed ? `每 ${data.timers.watch.intervalSec ?? '—'}s` : '未排'}
          </Chip>
          <Chip>token 探针 {data?.timers?.token?.probeMin ? `每 ${data.timers.token.probeMin}min` : '关闭'}</Chip>
          <Chip tone={tokenAlive === true ? 'ok' : tokenAlive === false ? 'bad' : ''}>
            {tokenAlive === true ? 'token 有效' : tokenAlive === false ? 'token 失效' : 'token 未配置'}
          </Chip>
        </div>
        {message !== '' ? <div className="tn-msg">{message}</div> : null}
      </div>

      {/* ── 订单 ── */}
      <div className="tn-panel">
        <div className="tn-panel-head">
          <div className="tn-panel-title">订单 <i>共 {(data?.orders?.pending?.length ?? 0) + (data?.orders?.paid?.length ?? 0)} 条</i></div>
          <button className="tn-btn sm" onClick={props.onTokenCheck} disabled={busy !== ''}>探活 token</button>
        </div>
        {(['pending', 'paid'] as const).map((group) => {
          const rows = orderRows(data?.orders?.[group])
          return (
            <div key={group}>
              <div className="tn-sub" style={{ marginBottom: 4 }}>{group === 'pending' ? '待付款' : '已付款'}（{rows.length}）</div>
              {rows.length === 0 ? <div className="tn-empty">无</div> : (
                <table className="tn-table">
                  <thead>
                    <tr>
                      {ORDER_COLUMNS.map((col) => (
                        <th key={String(col.key)} onClick={() => props.onSort(col.key)}>
                          {col.label}{sort.key === col.key ? (sort.dir === 1 ? ' ↑' : ' ↓') : ''}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((o) => (
                      <tr key={`${group}-${String(o.id)}`}>
                        <td>{statusText(o.status)}</td>
                        <td>{o.content}</td>
                        <td className="tn-num">{o.payMoney === null ? '—' : `¥${o.payMoney}`}</td>
                        <td className="tn-num">{String(o.createTime ?? '').slice(0, 16)}</td>
                        <td className="tn-num">…{String(o.id ?? '').slice(-6)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )
        })}
      </div>

      {/* ── token ── */}
      <div className="tn-panel">
        <div className="tn-panel-title">token <i>只写不打印；落在插件数据目录的 0600 普通文件里</i></div>
        <div className="tn-sub">
          {data?.token?.configured
            ? `已配置${data.token.updatedAt ? `（${new Date(data.token.updatedAt).toLocaleString('zh-CN')}）` : ''}${data.token.symlink === true ? ' ⚠️ 仍是软链接' : ''}`
            : '未配置 —— 先在 PC 微信打开一次「江南体育中心」小程序抓取 JWT'}
        </div>
        <div className="tn-row">
          <input
            className="tn-input"
            type="password"
            placeholder="粘贴 JWT（只写不打印）"
            value={tokenDraft}
            onChange={(e) => props.onTokenDraft(e.target.value)}
            style={{ flex: 1 }}
          />
          <button className="tn-btn" onClick={props.onSaveToken} disabled={busy !== '' || tokenDraft.trim() === ''}>写入</button>
        </div>
      </div>
    </div>
  )
}

/* ────────────────────────── 数据层 ────────────────────────── */

export function TennisPage() {
  const [data, setData] = useState<Overview | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState('')
  const [day, setDay] = useState<'today' | 'tomorrow'>('tomorrow')
  const [selected, setSelected] = useState<Selected | null>(null)
  const [dry, setDry] = useState(false)
  const [tokenDraft, setTokenDraft] = useState('')
  const [sort, setSort] = useState<{ key: keyof OrderRow; dir: 1 | -1 }>({ key: 'createTime', dir: -1 })
  const [sched, setSched] = useState<SchedState>({
    dates: [], from: '18:00', to: '21:00', hours: 1, sessions: 1, court: '西', fireAt: '08:59:58', open: false,
    direction: 'early', order: [],
  })
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const [offset, setOffset] = useState<number>(0)

  // 走秒：服务器时间 = 本地时间 + 偏移（偏移在每次取数时校准）。
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now() + offset), 1000)
    return () => clearInterval(id)
  }, [offset])

  const refresh = useCallback(async () => {
    try {
      const next = await getJson<Overview>(API.overview)
      setData(next)
      setError('')
      if (next.serverTime) {
        const off = new Date(next.serverTime).getTime() - Date.now()
        setOffset(off)
        setNowMs(Date.now() + off)
      }
      const fireDefault = next.rules?.fireAt
      if (fireDefault !== undefined && fireDefault !== '') {
        setSched((s) => (s.fireAt === '08:59:58' || s.fireAt === '' ? { ...s, fireAt: fireDefault } : s))
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  const run = useCallback(async (tag: string, fn: () => Promise<string>) => {
    setBusy(tag)
    setMessage('')
    try {
      setMessage(await fn())
    } catch (e) {
      setMessage(`✗ ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy('')
      void refresh()
    }
  }, [refresh])

  const onBook = (): void => {
    if (selected === null) return
    void run('book', async () => {
      const r = await postJson<{ text?: string }>(API.action, {
        action: 'book',
        date: selected.date,
        start: selected.start,
        hours: 1,
        court: selected.court,
        dry,
      })
      return r.text ?? '已下单'
    })
  }

  const onWatch = (): void => {
    if (selected === null) return
    void run('watch', async () => {
      const r = await postJson<{ text?: string }>(API.plan, {
        mode: 'watch',
        targets: [{ date: selected.date, start: selected.start, hours: 1, courts: [selected.court, selected.court === '东' ? '西' : '东'] }],
        leadMin: data?.rules?.leadMin ?? 60,
        dry,
      })
      return r.text ?? '已派发监控'
    })
  }

  const onRush = (): void => {
    if (selected === null) {
      setSched((s) => ({ ...s, open: true }))
      return
    }
    const cal = (data?.calendar ?? []).filter((d) => d.state === 'future').slice(0, 3)
    const fromH = Number(hhOf(selected.start).split(':')[0] ?? '0')
    setSched((s) => {
      const hours = s.hours
      // 窗口至少覆盖「这一格 + 每单时长」；同时保留用户原先的窗口宽度（多捞几格）。
      const width = Math.max(hours, Number(String(s.to).split(':')[0] ?? '0') - Number(String(s.from).split(':')[0] ?? '0'))
      const to = Math.min(22, fromH + Math.max(width, hours + 1))
      return {
        ...s,
        open: true,
        from: `${fromH}:00`,
        to: `${to}:00`,
        court: selected.court,
        dates: cal.length > 0 ? cal.map((d) => d.date) : s.dates,
      }
    })
    setMessage(`已按 ${selected.start} / ${selected.court}边 预填时间窗口：勾日期、定期望场次后点「派发预约」`)
  }

  const onDispatch = (): void => {
    if (sched.dates.length === 0) return
    void run('dispatch', async () => {
      const targets = buildRushTargets(sched)
      if (targets.length === 0) throw new Error('窗口内没有可用起始时刻，请调宽窗口或缩短每单时长')
      const r = await postJson<{ text?: string }>(API.plan, {
        mode: 'rush',
        targets,
        maxOrders: sched.sessions,
        fireAt: sched.fireAt,
        windowSec: 25,
        dry,
      })
      return r.text ?? '已派发预约'
    })
  }

  const onAction = (action: 'fire' | 'tick' | 'abort' | 'refresh' | 'token_check'): void => {
    void run(action, async () => {
      const r = await postJson<{ text?: string }>(API.action, { action, dry })
      return r.text ?? '已执行'
    })
  }

  const onSaveToken = (): void => {
    const t = tokenDraft.trim()
    if (t.length < 20) { setMessage('✗ token 太短，疑似不是 JWT'); return }
    void run('token', async () => {
      const r = await postJson<{ text?: string }>(API.token, { token: t })
      setTokenDraft('')
      return r.text ?? 'token 已写入'
    })
  }

  return (
    <TennisView
      data={data}
      error={error}
      busy={busy}
      message={message}
      nowMs={nowMs}
      day={day}
      selected={selected}
      dry={dry}
      tokenDraft={tokenDraft}
      sched={sched}
      sort={sort}
      onRefresh={() => void refresh()}
      onDay={(d) => { setDay(d); setSelected(null) }}
      onSelect={setSelected}
      onBook={onBook}
      onWatch={onWatch}
      onRush={onRush}
      onFire={() => onAction('fire')}
      onTick={() => onAction('tick')}
      onAbort={() => onAction('abort')}
      onTokenCheck={() => onAction('token_check')}
      onTokenDraft={setTokenDraft}
      onSaveToken={onSaveToken}
      onDry={setDry}
      onSched={(patch) => setSched((s) => ({ ...s, ...patch }))}
      onDispatch={onDispatch}
      onSort={(key) => setSort((prev) => (prev.key === key ? { key, dir: prev.dir === 1 ? -1 : 1 } : { key, dir: 1 }))}
    />
  )
}

function TennisIcon(props: { size?: number }) {
  const size = typeof props?.size === 'number' ? props.size : 16
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6.2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M3.2 4.4c2.6.6 4.6 2.6 5.2 5.2M12.8 11.6c-2.6-.6-4.6-2.6-5.2-5.2" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
    </svg>
  )
}

interface SlotsContext {
  slots: {
    inject: (name: string, cb: () => (() => void) | void) => unknown
    register: (decl: Record<string, unknown>, component: unknown) => unknown
  }
}

/** 注册左侧栏入口 + 主面板页面，返回卸载器（宿主卸载插件时调用）。 */
export function apply(ctx: SlotsContext): () => void {
  const disposers: Array<() => void> = []
  const track = (d: unknown): void => {
    if (typeof d === 'function') disposers.push(d as () => void)
  }
  // 左侧栏入口：label 必须是取值函数（宿主按 locale 变化反复调用）。
  ctx.slots.inject('sidebar.panellist', () =>
    track(ctx.slots.register(
      { name: 'sidebar.panellist', id: PANEL_ID, order: 40, label: () => LABEL },
      TennisIcon,
    )))
  // 主面板页面：与入口同 id（键控槽 key）。
  ctx.slots.inject('main', () =>
    track(ctx.slots.register({ name: 'main', key: PANEL_ID }, TennisPage)))
  return () => { for (const d of disposers) d() }
}
