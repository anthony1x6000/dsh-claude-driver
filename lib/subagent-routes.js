// Backfilling the Session's subagent model-selection allowlist.
//
// DSH gates explicit child model selection (`subagent`'s `provider`/`model`
// fields, and `list_subagent_models`) on a durable per-Session
// `subagent/model-selection-policy`. The host records it only while creating a
// NEW top-level Session: a session created before the operator enabled the
// allowlist — or before this plugin was installed — never gets one, so a
// `claude-code` turn told to "use deepseek agents" is answered with
// `LLM provider "opencode-go" is not allowed for this Session` and can only
// spawn Claude children.
//
// The driver already reaches those routes through its own `delegate` tool, so
// recording them on the Session grants no capability the turn did not have.
// This module appends exactly that policy when the log does not carry one yet,
// and never rewrites a policy the operator (or a parent Session) recorded.
//
// The projection keeps the FIRST policy a Session records and ignores later
// ones, so the seeded list must cover both directions up front: every model
// the opencode-go route serves (claude -> opencode) and the Claude aliases
// (opencode -> claude, for when this Session later switches provider). A
// DeepSeek-only seed stranded exactly that switch (session-ab9cce6c).
import { resolveDefaultDelegateRoute, resolveDelegateRoute } from './delegate.js'
import { readSessionEvents } from './session-log.js'

/** Log-only event that authorizes explicit child routes for one Session. */
export const SUBAGENT_POLICY_EVENT = 'subagent/model-selection-policy'

/** Cap on how many routes one backfilled policy lists. */
const ROUTE_LIMIT = 64

/**
 * Stable Claude aliases the claude-code catalog always serves (see
 * model-catalog.js). Seeded without a catalog read — discovery is slow and
 * the aliases are the floor the adapter falls back to anyway.
 */
export const CLAUDE_MODEL_ALIASES = ['sonnet', 'opus', 'haiku', 'fable']

/** The OpenCode Go route whose served models the default policy mirrors. */
const OPENCODE_GO_PROVIDER = 'opencode-go'

/** Sessions already known to carry a policy, so a long log is folded once. */
const decided = new WeakSet()

/** Resolved route envelopes, keyed by the mounted settings object. */
const routeCache = new WeakMap()

/** Whether this Session's log already records an allowlist. */
export function hasSubagentModelSelectionPolicy(session) {
  return readSessionEvents(session).some((event) => event?.type === SUBAGENT_POLICY_EVENT)
}

/**
 * The exact routes the driver authorizes for `subagent` on this Session.
 *
 * `subagentModelRoutes` is an explicit allowlist: exactly those routes are
 * recorded, so an operator can pick a narrow set. Left unset, the driver lists
 * the `delegateModels` preference entries plus the DeepSeek-first route
 * `delegate` picks when the caller names no model, every model the opencode-go
 * route serves, and the Claude aliases — both cross directions, because the
 * first recorded policy is the only one that ever takes effect.
 * @param {object} llm - the DSH `llm` service.
 * @param {object} settings - driver settings (`subagentModelRoutes`, `delegateModels`).
 * @param {{signal?: AbortSignal}} options - cancellation for catalog reads.
 * @returns {Promise<Array<{provider: string, model: string}>>} ordered, deduped routes.
 */
export async function resolveSubagentModelRoutes(llm, settings = {}, { signal } = {}) {
  const configured = Array.isArray(settings.subagentModelRoutes) ? settings.subagentModelRoutes : undefined
  const preference = configured ?? (Array.isArray(settings.delegateModels) ? settings.delegateModels : undefined)
  const routes = []
  const add = (route) => {
    if (typeof route?.provider !== 'string' || typeof route?.model !== 'string') return
    if (!route.provider || !route.model) return
    if (routes.length >= ROUTE_LIMIT) return
    if (routes.some((known) => known.provider === route.provider && known.model === route.model)) return
    routes.push({ provider: route.provider, model: route.model })
  }
  // `provider/model` entries are exact routes already: no catalog read needed.
  for (const entry of Array.isArray(preference) ? preference : []) {
    if (typeof entry !== 'string') continue
    const separator = entry.indexOf('/')
    if (separator <= 0 || separator === entry.length - 1) continue
    add({ provider: entry.slice(0, separator), model: entry.slice(separator + 1) })
  }
  // Bare preference entries need the catalog; a broken provider is skipped.
  for (const entry of Array.isArray(preference) ? preference : []) {
    if (typeof entry !== 'string' || !entry || entry.includes('/')) continue
    try {
      add(await resolveDelegateRoute(llm, { model: entry, preference, signal }))
    } catch {
      // An unknown bare id must not sink the routes already resolved.
    }
  }
  // No explicit allowlist: also authorize the route `delegate` would choose for
  // a caller that names no model. Cheap in the common case — the rank-0 scan
  // stops at the first provider that advertises the fast DeepSeek model.
  if (configured === undefined) {
    try {
      add(await resolveDefaultDelegateRoute(llm, { signal }))
    } catch {
      // No advertised route: the configured entries (if any) still stand.
    }
    // Cross-model defaults: every model the opencode-go route actually
    // serves, so a Claude turn can hand work to any of them via `subagent`,
    // not only the DeepSeek-first default above.
    const providerIds = new Set(
      (typeof llm?.listProviders === 'function' ? llm.listProviders() : []).map((entry) => entry?.id),
    )
    if (providerIds.has(OPENCODE_GO_PROVIDER) && typeof llm.listModels === 'function') {
      try {
        for (const model of (await llm.listModels(OPENCODE_GO_PROVIDER)) ?? []) {
          if (typeof model?.id === 'string' && model.id) add({ provider: OPENCODE_GO_PROVIDER, model: model.id })
        }
      } catch {
        // A broken opencode-go catalog must not sink the preference routes.
      }
    }
    // …and the Claude aliases, so this same Session can call back into
    // claude-code children after it switches to an opencode-go parent model.
    const claudeProvider = typeof settings.provider === 'string' && settings.provider ? settings.provider : 'claude-code'
    if (providerIds.has(claudeProvider)) {
      for (const model of CLAUDE_MODEL_ALIASES) add({ provider: claudeProvider, model })
    }
  }
  return routes
}

/** Resolve once per mounted settings object; an empty or failed resolution retries next turn. */
function cachedRoutes(llm, settings) {
  const cached = routeCache.get(settings)
  if (cached !== undefined) return cached
  const pending = resolveSubagentModelRoutes(llm, settings)
    .then((routes) => {
      // A provider that is not advertised yet (missing key, slow boot) must be
      // able to appear later in the same process.
      if (routes.length === 0) routeCache.delete(settings)
      return routes
    })
    .catch((error) => {
      routeCache.delete(settings)
      throw error
    })
  routeCache.set(settings, pending)
  return pending
}

/**
 * Record the backfilled allowlist on the Session before this turn's request.
 * Never throws: a failure leaves the Session exactly as it was and the turn runs
 * with DSH's own behavior (explicit selection limited to the parent route).
 * @param {object} ctx - plugin context with `get()`.
 * @param {object} options - `session`, driver `settings`, and a `logger`.
 * @returns {Promise<{seeded: boolean, reason: string, routes?: Array<{provider: string, model: string}>}>}
 */
export async function seedSubagentModelSelection(ctx, { session, settings = {}, logger } = {}) {
  if (settings.subagentModelRoutes === false) return { seeded: false, reason: 'disabled' }
  if (!session || typeof session.append !== 'function') return { seeded: false, reason: 'no-session' }
  if (decided.has(session) || hasSubagentModelSelectionPolicy(session)) {
    decided.add(session)
    return { seeded: false, reason: 'already-authorized' }
  }
  const llm = ctx?.get?.('llm')
  if (llm === undefined || typeof llm.listProviders !== 'function') return { seeded: false, reason: 'no-llm' }
  let routes
  try {
    routes = await cachedRoutes(llm, settings)
  } catch (error) {
    logger?.warn?.(`claude-driver: subagent route resolution failed: ${String(error?.message ?? error)}`)
    return { seeded: false, reason: 'route-resolution-failed' }
  }
  if (routes.length === 0) return { seeded: false, reason: 'no-routes' }
  try {
    session.append(SUBAGENT_POLICY_EVENT, { allowedModels: routes })
  } catch (error) {
    logger?.warn?.(
      `claude-driver: could not record the Session's subagent model-selection policy: ${String(error?.message ?? error)}`,
    )
    return { seeded: false, reason: 'append-failed' }
  }
  decided.add(session)
  return { seeded: true, reason: 'seeded', routes }
}
