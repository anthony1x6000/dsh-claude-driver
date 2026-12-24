// Model-route selection for the Session's subagent model-selection allowlist.
//
// The driver seeds the allowlist with routes DSH's own `subagent` tool can
// select: the DeepSeek-first default, every model the opencode-go route
// serves, and the Claude aliases. Nothing here runs a child; DSH's `subagent`
// tool owns delegation.

/** The DeepSeek route preferred when no explicit allowlist is configured. */
export const DEEPSEEK_PREFERRED_MODEL = 'deepseek-v4.1-flash'

const ROUTE_LIST_LIMIT = 40
const CATALOG_TIMEOUT_MS = 3_000
const ROUTE_HINT = 'Pass `provider/model` (for example `opencode-go/deepseek-v4.1-flash`) to pick an exact route.'

/**
 * Rank one route for the default selection: the fast DeepSeek model first,
 * then any other DeepSeek model or provider, then everything else.
 * @param {string} provider - provider id.
 * @param {string} model - model id.
 * @returns {0|1|2} lower ranks win.
 */
export function rankModelRoute(provider, model) {
  if (model === DEEPSEEK_PREFERRED_MODEL) return 0
  if (/deepseek/i.test(String(model)) || /deepseek/i.test(String(provider))) return 1
  return 2
}

/** Reject after `ms` unless the source promise settles first. */
function withTimeout(promise, ms, message) {
  if (!(ms > 0)) return promise
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    timer.unref?.()
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/** A provider/model pair for model lists and errors. */
function routeLine(route) {
  return `${route.provider}/${route.model}`
}

/** The model list shown when a requested route cannot be resolved. */
function routeHint(routes) {
  if (routes.length === 0) return 'no DSH model provider advertises a model right now.'
  const shown = routes.slice(0, ROUTE_LIST_LIMIT).map(routeLine).join(', ')
  const more = routes.length > ROUTE_LIST_LIMIT ? `, and ${routes.length - ROUTE_LIST_LIMIT} more` : ''
  return `available routes: ${shown}${more}. ${ROUTE_HINT}`
}

/**
 * Enumerate the routes DSH actually advertises. A provider whose catalog
 * throws or stalls is skipped: one broken vendor must not block the allowlist.
 * @param {object} llm - the DSH `llm` service.
 * @param {{signal?: AbortSignal, timeoutMs?: number}} options - cancellation and per-catalog deadline.
 * @returns {Promise<Array<{provider: string, model: string}>>} routes in provider order.
 */
export async function listModelRoutes(llm, { signal, timeoutMs = CATALOG_TIMEOUT_MS } = {}) {
  const providers = typeof llm?.listProviders === 'function' ? llm.listProviders() : []
  const routes = []
  for (const provider of providers) {
    signal?.throwIfAborted?.()
    let models
    try {
      models = await withTimeout(llm.listModels(provider.id), timeoutMs, `catalog for ${provider.id} timed out`)
    } catch {
      continue
    }
    for (const model of Array.isArray(models) ? models : []) {
      if (typeof model?.id === 'string' && model.id) routes.push({ provider: provider.id, model: model.id })
    }
  }
  return routes
}

/**
 * Pick the default child route: the fast DeepSeek model first, then any other
 * DeepSeek model or provider, then anything advertised. Providers are read
 * lazily and the scan stops as soon as rank 0 is found.
 * @param {object} llm - the DSH `llm` service.
 * @param {{signal?: AbortSignal, timeoutMs?: number}} options - cancellation and per-catalog deadline.
 * @returns {Promise<{provider: string, model: string}>} the chosen route.
 */
export async function resolveDefaultModelRoute(llm, { signal, timeoutMs = CATALOG_TIMEOUT_MS } = {}) {
  const providers = typeof llm?.listProviders === 'function' ? llm.listProviders() : []
  let best
  for (const provider of providers) {
    signal?.throwIfAborted?.()
    let models
    try {
      models = await withTimeout(llm.listModels(provider.id), timeoutMs, `catalog for ${provider.id} timed out`)
    } catch {
      continue
    }
    for (const model of Array.isArray(models) ? models : []) {
      if (typeof model?.id !== 'string' || !model.id) continue
      const rank = rankModelRoute(provider.id, model.id)
      if (best === undefined || rank < best.rank) best = { provider: provider.id, model: model.id, rank }
      if (rank === 0) return { provider: best.provider, model: best.model }
    }
  }
  if (best !== undefined) return { provider: best.provider, model: best.model }
  throw new Error('no DSH model provider advertises a model right now.')
}

/**
 * Resolve a route written as `provider/model` or as a bare model id advertised
 * by a provider.
 * @param {object} llm - the DSH `llm` service.
 * @param {{model: string, signal?: AbortSignal, timeoutMs?: number}} request - caller request.
 * @returns {Promise<{provider: string, model: string}>} the chosen route.
 */
export async function resolveModelRoute(llm, { model, signal, timeoutMs } = {}) {
  const wanted = typeof model === 'string' ? model.trim() : ''
  if (!wanted) throw new Error('no DSH model route was given.')
  if (wanted.includes('/')) {
    const separator = wanted.indexOf('/')
    const provider = wanted.slice(0, separator)
    const id = wanted.slice(separator + 1)
    if (!provider || !id) throw new Error(`"${wanted}" is not a valid route; write it as provider/model.`)
    const known = typeof llm?.listProviders === 'function' ? llm.listProviders() : []
    if (!known.some((entry) => entry.id === provider)) {
      const ids = known.map((entry) => entry.id).join(', ') || '(none)'
      throw new Error(`no DSH provider "${provider}" is registered; providers: ${ids}.`)
    }
    return { provider, model: id }
  }
  const routes = await listModelRoutes(llm, { signal, timeoutMs })
  const match = routes.find((route) => route.model === wanted)
  if (match === undefined) throw new Error(`no DSH model "${wanted}" is advertised; ${routeHint(routes)}`)
  return match
}
