// Wait for an agent to leave the running phase before a maintenance action.

/** How long a maintenance action waits for the agent to leave `running`. */
const IDLE_TIMEOUT_MS = 120_000

/**
 * Resolve true once the agent left `running`. A host without `whenIdle`
 * reports true and lets the caller's own retry cover the phase.
 */
export async function waitForIdle(agent, { timeoutMs = IDLE_TIMEOUT_MS } = {}) {
  if (agent?.status !== 'running') return true
  if (typeof agent?.whenIdle !== 'function') return true
  let idle
  try {
    idle = Promise.resolve(agent.whenIdle())
  } catch {
    return true
  }
  let timer
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([idle.then(() => true, () => true), expired])
  } finally {
    clearTimeout(timer)
  }
}
