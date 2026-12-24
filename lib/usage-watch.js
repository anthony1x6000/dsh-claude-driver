// Plan-usage watch for one open Claude run.
//
// Polls the run's own usage control request while its query is open and folds
// the reading into the shared `claudeUsage` store (the SDK rejects the usage
// control request after `result`).
import { claudeUsage } from './claude-usage.js'

/** How often an open run refreshes the plan snapshot while it works. */
export const USAGE_POLL_MS = 20_000

/**
 * Build a poller for one SDK query. The same query object must be passed while
 * it is open: the SDK rejects the usage control request after `result`.
 *
 * @param options.query - the live query, or a getter for it.
 * @param options.store - the plan-usage store (defaults to the host singleton).
 * @param options.intervalMs - poll interval; `0` disables polling (boundary-only).
 * @param options.logger - optional logger.
 * @returns `{ sample, start, stop, failure }`; `sample` is safe after `stop`.
 */
export function createUsageWatch({
  query,
  store = claudeUsage,
  intervalMs = USAGE_POLL_MS,
  logger,
} = {}) {
  const current = () => (typeof query === 'function' ? query() : query)
  let timer
  let stopped = false
  let lastError

  const sample = async () => {
    if (stopped) return undefined
    const live = current()
    if (live === undefined || live === null) return undefined
    try {
      await store.refresh(live)
      return store.get()
    } catch (error) {
      lastError = error
      logger?.warn?.(`claude-driver: plan-usage refresh failed: ${String(error?.message ?? error)}`)
      return undefined
    }
  }

  const stop = () => {
    stopped = true
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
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
