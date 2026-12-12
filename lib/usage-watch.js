// Plan-usage watch for one open Claude run.
//
// The account-wide 5-hour window is shared by the main route, delegated
// `claude-code` subagent runs, and the subagents Claude starts inside its own
// CLI process. While any of them is running there may be no top-level
// assistant message for minutes, so sampling only at message boundaries leaves
// the guard blind exactly when background subagents burn the window. The watch
// polls the run's own usage control request, folds the reading into the shared
// guard (which notifies every subscribed run), and can be sampled explicitly at
// a boundary.
import { claudeUsage } from './claude-usage.js'
import { usageGuard } from './usage-guard.js'

/** How often an open run refreshes the plan snapshot while it works. */
export const USAGE_POLL_MS = 20_000

/**
 * Build a poller for one SDK query. The same query object must be passed while
 * it is open: the SDK rejects the usage control request after `result`.
 *
 * @param options.query - the live query, or a getter for it.
 * @param options.store - the plan-usage store (defaults to the host singleton).
 * @param options.guard - the stop latch (defaults to the host singleton).
 * @param options.sessionId - the DSH session this run serves.
 * @param options.stopPercent - 5-hour stop threshold (`false`/null disables).
 * @param options.weeklyStopPercent - weekly stop threshold.
 * @param options.intervalMs - poll interval; `0` disables polling (boundary-only).
 * @param options.onStop - called once when the guard trips (own reading or another run's).
 * @param options.logger - optional logger.
 * @returns `{ sample, start, stop }`; `sample` is safe after `stop`.
 */
export function createUsageWatch({
  query,
  store = claudeUsage,
  guard = usageGuard,
  sessionId,
  stopPercent = 95,
  weeklyStopPercent = 98,
  intervalMs = USAGE_POLL_MS,
  onStop,
  logger,
} = {}) {
  const current = () => (typeof query === 'function' ? query() : query)
  let timer
  let stopped = false
  let lastError

  const sample = async () => {
    if (stopped) return { stop: false, already: true }
    const live = current()
    if (live === undefined || live === null) return { stop: false }
    try {
      await store.refresh(live)
    } catch (error) {
      lastError = error
      logger?.warn?.(`claude-driver: plan-usage refresh failed: ${String(error?.message ?? error)}`)
      return { stop: false }
    }
    if (guard.stopped()) return { stop: false, already: true }
    return guard.observe(store.get(), { sessionId, stopAtPercent: stopPercent, weeklyStopPercent })
  }

  // Only a watcher that asked for `onStop` subscribes to the latch: a
  // sampling-only watcher (stop disabled) must keep refreshing the meter.
  const unsubscribe = typeof onStop === 'function'
    ? guard.onStop((state) => {
        stopped = true
        if (timer !== undefined) {
          clearInterval(timer)
          timer = undefined
        }
        try {
          onStop(state)
        } catch (error) {
          logger?.warn?.(`claude-driver: plan-usage stop handler failed: ${String(error?.message ?? error)}`)
        }
      })
    : () => {}

  const stop = () => {
    stopped = true
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
    unsubscribe()
  }

  const start = () => {
    if (stopped || !(Number(intervalMs) > 0) || timer !== undefined) return stop
    timer = setInterval(() => { void sample() }, Number(intervalMs))
    if (typeof timer?.unref === 'function') timer.unref()
    return stop
  }

  return {
    sample,
    start,
    stop,
    /** The last refresh error, for diagnostics/tests. */
    failure: () => lastError,
  }
}
