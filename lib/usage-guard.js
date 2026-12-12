// Five-hour plan-window guard.
//
// The 5-hour window is account-wide, so one session can exhaust the quota for
// every other session. At the configured utilization (95% by default) a running
// turn stops at its next safe boundary (an in-flight tool still finishes and its
// result is kept), the live Claude session is compacted once, and no new Claude
// turn runs until the window resets. A goal paused by the stop stays paused.
//
// The utilization reading is only half the story: a turn can cross the
// threshold and exhaust the window between two samples (Claude Code's own
// subagents do exactly that), and then every request fails with "You've hit
// your 5-hour limit". `latch` records a stop from those hard signals too, and
// `onStop` lets every in-flight Claude run (main route and subagents) abort as
// soon as any one of them observes the stop.
import { currentSession } from './permission-sync.js'
import { armCompaction, runDueCompaction } from './compaction-cue.js'

export const DEFAULT_STOP_PERCENT = 95
export const DEFAULT_WEEKLY_STOP_PERCENT = 98
export const FIVE_HOUR_WINDOW_MS = 5 * 60 * 60 * 1000
export const SEVEN_DAY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

const WINDOW_LABELS = { fiveHour: '5-hour', weekly: 'weekly' }

/** Text Claude Code uses for a plan-window exhaustion (not a burst 429). */
const PLAN_LIMIT_TEXT = /(?:5[\s-]?hour|weekly|usage)\s+limit|hit your (?:5[\s-]?hour|weekly) limit|limit (?:reached|exhausted)/i
const RESET_TEXT = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i

/** A usable percentage, or null when the guard is disabled/misconfigured. */
export function normalizeStopPercent(value) {
  if (value === false || value === null || value === undefined) return null
  const percent = Number(value)
  return Number.isFinite(percent) && percent > 0 && percent <= 100 ? percent : null
}

/**
 * Whether a Claude error is the plan window being exhausted, which no retry can
 * fix. A transient 429/rate-limit is deliberately not a plan stop.
 * @param claudeError - the SDK's typed assistant error, if any.
 * @param text - the message the CLI attached.
 */
export function isPlanLimitError(claudeError, text) {
  return PLAN_LIMIT_TEXT.test(String(text ?? ''))
}

/** Wall-clock fields of one instant in an IANA zone. */
function zoneParts(timeZone, ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ms))
  const get = (type) => Number(parts.find((part) => part.type === type)?.value)
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour') % 24, minute: get('minute'), second: get('second') }
}

/** Milliseconds the named zone is ahead of UTC at one instant. */
function zoneOffsetMs(timeZone, ms) {
  const at = Math.floor(ms / 1000) * 1000
  const part = zoneParts(timeZone, at)
  return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second) - at
}

/** One wall-clock time in an IANA zone as a UTC instant, refined across DST. */
function zonedWallTimeMs(timeZone, year, month, day, hour, minute) {
  const guess = Date.UTC(year, month - 1, day, hour, minute)
  let instant = guess - zoneOffsetMs(timeZone, guess)
  instant = guess - zoneOffsetMs(timeZone, instant)
  return instant
}

/**
 * The instant Claude Code said the window resets, parsed from its own text
 * ("resets 12pm (America/Toronto)"). A time already past today means the next
 * occurrence; unparseable text falls back to one full window.
 * @param text - the limit message the CLI returned.
 * @param nowMs - the clock (test seam).
 */
export function parseResetFromLimitText(text, nowMs = Date.now()) {
  const source = String(text ?? '')
  const fallback = nowMs + (/weekly/i.test(source) ? SEVEN_DAY_WINDOW_MS : FIVE_HOUR_WINDOW_MS)
  const match = RESET_TEXT.exec(source)
  if (match === null) return fallback
  let hour = Number(match[1]) % 12
  if ((match[3] ?? '').toLowerCase() === 'pm') hour += 12
  const minute = Number(match[2] ?? 0)
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return fallback
  const zone = match[4]?.trim()
  if (zone) {
    try {
      const today = zoneParts(zone, nowMs)
      const candidate = zonedWallTimeMs(zone, today.year, today.month, today.day, hour, minute)
      if (candidate > nowMs) return candidate
      const tomorrow = zoneParts(zone, nowMs + 86_400_000)
      return zonedWallTimeMs(zone, tomorrow.year, tomorrow.month, tomorrow.day, hour, minute)
    } catch {
      // Unknown zone name: fall through to the host's local time.
    }
  }
  const local = new Date(nowMs)
  local.setHours(hour, minute, 0, 0)
  const candidate = local.getTime()
  return candidate > nowMs ? candidate : candidate + 86_400_000
}

/**
 * Turn an SDK `rate_limit_event` (`rate_limit_info`) into the same snapshot the
 * usage control request produces, so one guard reads both sources.
 * @param info - `SDKRateLimitInfo`.
 */
export function usageSnapshotFromRateLimit(info) {
  if (info === null || typeof info !== 'object') return { ok: false, code: 'unavailable' }
  const key = info.rateLimitType === 'seven_day'
    ? 'weekly'
    : info.rateLimitType === 'seven_day_opus'
      ? 'weeklyOpus'
      : info.rateLimitType === 'seven_day_sonnet'
        ? 'weeklySonnet'
        : 'fiveHour'
  let percent = Number(info.utilization)
  if (!Number.isFinite(percent)) percent = info.status === 'rejected' ? 100 : undefined
  if (percent === undefined) return { ok: false, code: 'unavailable' }
  let resetsAt
  if (Number.isFinite(info.resetsAt)) {
    const ms = info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt
    resetsAt = new Date(ms).toISOString()
  } else if (typeof info.resetsAt === 'string' && info.resetsAt) {
    resetsAt = info.resetsAt
  }
  return { ok: true, windows: { [key]: { percent, resetsAt: resetsAt ?? null } } }
}

function windowOf(snapshot, key) {
  if (snapshot?.ok !== true) return undefined
  const window = snapshot.windows?.[key]
  return Number.isFinite(window?.percent) ? window : undefined
}

// A reading whose resets_at already passed describes the PREVIOUS window, so it
// must not re-trigger the stop. A missing resets_at expires one window later.
function resetAtMsOf(window, nowMs, windowMs = FIVE_HOUR_WINDOW_MS) {
  const raw = window?.resetsAt
  if (typeof raw === 'string' && raw) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed > nowMs ? parsed : null
  }
  return nowMs + windowMs
}

function windowDecision(snapshot, { key, threshold, windowMs, nowMs }) {
  if (threshold === null) return undefined
  const window = windowOf(snapshot, key)
  if (window === undefined || window.percent < threshold) return undefined
  const resetsAtMs = resetAtMsOf(window, nowMs, windowMs)
  if (resetsAtMs === null) return undefined
  return {
    stop: true,
    window: key,
    label: WINDOW_LABELS[key],
    percent: window.percent,
    stopAtPercent: threshold,
    resetsAtMs,
    resetsAt: window.resetsAt ?? null,
  }
}

/**
 * Whether one plan-usage snapshot is at or over a stop threshold. The 5-hour
 * window is checked first (it resets sooner), then the weekly window.
 * @param snapshot - the store's `{ ok, windows }` snapshot.
 * @param options - both thresholds, clock, and (optional) explicit "now".
 */
export function stopDecision(
  snapshot,
  { stopAtPercent = DEFAULT_STOP_PERCENT, weeklyStopPercent = DEFAULT_WEEKLY_STOP_PERCENT, nowMs = Date.now() } = {},
) {
  return (
    windowDecision(snapshot, { key: 'fiveHour', threshold: normalizeStopPercent(stopAtPercent), windowMs: FIVE_HOUR_WINDOW_MS, nowMs }) ??
    windowDecision(snapshot, { key: 'weekly', threshold: normalizeStopPercent(weeklyStopPercent), windowMs: SEVEN_DAY_WINDOW_MS, nowMs }) ?? { stop: false }
  )
}

function resetIn(ms) {
  const minutes = Math.round(ms / 60_000)
  if (!Number.isFinite(minutes) || minutes <= 0) return ''
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`
}

/**
 * The user-facing stop notice. `blocked` is the whole-turn refusal, the other
 * form is appended to a turn the guard ended.
 * @param decision - a tripped stop decision/state.
 * @param options - threshold, clock, and blocked-vs-ended wording.
 */
export function formatStopNotice(decision, { stopAtPercent = DEFAULT_STOP_PERCENT, nowMs = Date.now(), blocked = false } = {}) {
  const reading = Math.round(Number(decision?.percent ?? 0))
  const threshold = Math.round(Number(decision?.stopAtPercent ?? stopAtPercent))
  const window = decision?.label ?? WINDOW_LABELS[decision?.window] ?? WINDOW_LABELS.fiveHour
  const wait = resetIn(Number(decision?.resetsAtMs ?? 0) - nowMs)
  const head = blocked ? 'Claude Code is paused' : 'Claude Code stopped this turn'
  return `${head}: the ${window} usage window is at ${reading}% (stop threshold ${threshold}%). ${
    wait ? `It resets in ${wait}; t` : 'T'
  }urns resume after the window resets.`
}

/**
 * Process-local stop latch. One instance covers every session in the host
 * because the quota is account-wide.
 * @param options - test seam for the clock.
 */
export function createUsageGuard({ now = Date.now } = {}) {
  let state = null
  const listeners = new Set()
  const live = () => {
    if (state !== null && now() >= state.resetsAtMs) state = null
    return state
  }
  const notify = () => {
    const snapshot = { ...state }
    for (const listener of [...listeners]) {
      try {
        listener(snapshot)
      } catch {
        // A run that fails to abort on the notice must not stop the others.
      }
    }
  }
  const trip = (entry) => {
    if (live() !== null) return false
    state = {
      percent: Number.isFinite(entry.percent) ? entry.percent : 100,
      window: entry.window ?? 'fiveHour',
      label: entry.label ?? WINDOW_LABELS[entry.window] ?? WINDOW_LABELS.fiveHour,
      stopAtPercent: entry.stopAtPercent,
      resetsAtMs: entry.resetsAtMs,
      resetsAt: entry.resetsAt ?? null,
      sessionId: entry.sessionId,
      stoppedAtMs: now(),
      compactionPending: true,
    }
    notify()
    return true
  }
  return {
    /**
     * Fold one usage snapshot. Returns `{ stop: true }` only on the transition
     * into the stopped state, so callers side-effect once (goal pause, log).
     */
    observe(snapshot, { sessionId, stopAtPercent = DEFAULT_STOP_PERCENT, weeklyStopPercent = DEFAULT_WEEKLY_STOP_PERCENT } = {}) {
      if (live() !== null) return { stop: false, already: true }
      const decision = stopDecision(snapshot, { stopAtPercent, weeklyStopPercent, nowMs: now() })
      if (!decision.stop) return decision
      trip({ ...decision, sessionId })
      return decision
    },
    /**
     * Record a stop from a hard signal that carries its own reading (a rejected
     * `rate_limit_event`, or the CLI's "You've hit your 5-hour limit" error),
     * where waiting for the next successful usage sample would be too late.
     * @param entry - window, percent, reset instant, and the session that saw it.
     * @returns whether this call established the stop.
     */
    latch(entry = {}, { sessionId = entry.sessionId } = {}) {
      if (live() !== null) return false
      const parsedReset = Number(entry.resetsAtMs)
      const fallbackMs = entry.window === 'weekly' ? SEVEN_DAY_WINDOW_MS : FIVE_HOUR_WINDOW_MS
      const resetsAtMs = Number.isFinite(parsedReset) && parsedReset > now()
        ? parsedReset
        : (typeof entry.resetsAt === 'string' && Number.isFinite(Date.parse(entry.resetsAt)) && Date.parse(entry.resetsAt) > now()
            ? Date.parse(entry.resetsAt)
            : now() + fallbackMs)
      const window = entry.window === 'weekly' ? 'weekly' : 'fiveHour'
      return trip({
        percent: entry.percent,
        window,
        label: entry.label ?? WINDOW_LABELS[window],
        stopAtPercent: entry.stopAtPercent ?? (window === 'weekly' ? DEFAULT_WEEKLY_STOP_PERCENT : DEFAULT_STOP_PERCENT),
        resetsAtMs,
        resetsAt: entry.resetsAt ?? new Date(resetsAtMs).toISOString(),
        sessionId,
      })
    },
    /**
     * Run `listener` once when the guard enters its stopped state. A listener
     * registered while the stop is already live is notified on the next tick,
     * so a run that started just before the trip still tears itself down.
     * @returns an unsubscribe function.
     */
    onStop(listener) {
      if (typeof listener !== 'function') return () => {}
      if (live() !== null) {
        queueMicrotask(() => {
          try {
            listener({ ...live() })
          } catch {
            // Same isolation as notify().
          }
        })
        return () => {}
      }
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    stopped() {
      return live() !== null
    },
    state() {
      return live() === null ? null : { ...state }
    },
    /**
     * Claim the one compaction owed for this trip. Only the session whose turn
     * tripped is eligible, so an unrelated turn/end cannot spend it.
     */
    takeCompaction(sessionId) {
      const stopped = live()
      if (stopped === null || !stopped.compactionPending) return false
      if (sessionId !== undefined && stopped.sessionId !== undefined && sessionId !== stopped.sessionId) return false
      stopped.compactionPending = false
      return true
    },
    /** Clear the latch. Subscription state is test hygiene: a window reset never drops live runs. */
    reset() {
      state = null
      listeners.clear()
    },
  }
}

export const usageGuard = createUsageGuard()

/** Session id for the turn the driver is serving, if any. */
export function sessionIdFor(ctx, options) {
  return currentSession(ctx)?.id ?? (typeof options?.sessionId === 'string' ? options.sessionId : undefined)
}

/**
 * Pause the session's active goal when the guard trips: an armed goal would
 * otherwise start another round against a stopped guard.
 */
export function pauseGoalForStop(ctx, sessionId, logger = ctx?.logger) {
  try {
    const agents = ctx?.get?.('agents')
    const agent = (sessionId === undefined ? undefined : agents?.get?.(sessionId)) ?? agents?.currentInitiator?.()
    if (!agent) return false
    const goal = ctx?.get?.('goals')?.get?.(agent)
    if (!goal || goal.phase !== 'active') return false
    ctx.get('goals').pause(agent, { id: goal.id, revision: goal.revision })
    logger?.info?.(`claude-driver: paused goal ${goal.id} at the 5-hour usage stop`)
    return true
  } catch (error) {
    logger?.warn?.(`claude-driver: could not pause the goal at the usage stop: ${String(error?.message ?? error)}`)
    return false
  }
}

/**
 * Compact the session that tripped the stop, once.
 *
 * The compaction runs as `/compact` at the agent's next idle phase: that is the
 * only path DSH renders as a transcript cue, and `turn/end` publishes while the
 * driver is still running, so a direct call at turn end used to be refused and
 * leave nothing behind. The plan window is account-wide: deleting the Claude
 * session cannot reset it and would only risk a cold replay. Compaction always
 * preserves the Claude session id.
 */
export async function compactStoppedSession(ctx, { sessionId } = {}, settings = {}, options = {}) {
  if (!usageGuard.takeCompaction(sessionId)) return false
  const logger = ctx?.logger
  if (settings.usageStopCompaction === false) {
    logger?.info?.(`claude-driver: usage stop on ${sessionId}; compaction disabled`)
    return false
  }
  armCompaction(sessionId, { kind: 'usage-stop' })
  return runDueCompaction(ctx, { sessionId, ...options })
}
