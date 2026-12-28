// Model-selector visibility for the `claude-code` route.
//
// The session model picker (dsh-client-ui-model-selection -> session.models RPC
// -> dsh-host-apiproxy buildModelCatalog) is built from ctx.llm.listProviders(),
// i.e. ONLY provider routes with a registered adapter. The configurable-provider
// directory (registerConfigurableProviders) feeds the Models settings page and
// the exposed-settings allowlist, not the session picker. So to make the
// claude-code route selectable we register a minimal *catalog* adapter:
//   - providerInfo/listModels/resolveModel serve the catalog;
//   - stream() is a dead-man fallback that never runs in practice, because
//     llm.stream()/prepareCall().stream() always route through the `llm/stream`
//     waterfall FIRST, where this plugin's listener short-circuits the call
//     into the Claude Agent SDK before the adapter is consulted.
//
// Auto-discovery: when `autoDiscoverModels` is on (default), the catalog is a
// UNION of the configured/stable model list and Claude's own `supportedModels()`
// list. Stable aliases (fable/sonnet/opus/haiku) come first so the driver's
// default model selection keeps resolving (and carries contextWindow for
// compaction); discovery only ADD models not already represented, so new
// families/versions appear without editing the plugin or config. On any
// discovery failure it falls back to the configured `settings.models`. Set
// `autoDiscoverModels: false` to keep a hand-curated list: discovery then runs
// once, only to label the listed models. contextWindow is
// parsed from the resolvedModel's `[...]` marker, else looked up in a known map,
// else omitted (compaction stays off for that model; the model is still usable).
//
// Curating the list (the Models settings card): a NON-EMPTY `settings.models`
// is an exact allowlist, not a union — the picker offers exactly those ids in
// that order and discovery adds nothing back. Discovery still reports every
// candidate (createModelDiscovery), because the card needs the disabled models
// to re-enable them, and resolveModel keeps answering for a disabled id so a
// session that already selected it does not break (it stays labelled and keeps
// its context window for compaction).
import { unwrapVolatile } from './volatile.js'

// Stable aliases the Claude Code CLI always understands. Real names, versions
// and windows come from discovery; this is only the offline/failed-discovery floor.
const ALIASES = ['fable', 'sonnet', 'opus', 'haiku']
const FALLBACK_CONTEXT_WINDOW = 1_000_000
const DEFAULT_MODELS = ALIASES.map((id) => ({ id, contextWindow: FALLBACK_CONTEXT_WINDOW }))

// Bare aliases always resolve to the current 5+ families, which ship 1M, so the
// window must not depend on discovery succeeding (compaction reads it per model).
function withAliasWindow(entry) {
  if (!entry || entry.contextWindow !== undefined || !ALIASES.includes(entry.id)) return entry
  return { ...entry, contextWindow: FALLBACK_CONTEXT_WINDOW }
}
const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'max']

const EFFORT_NAMES = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
}

// Context window by model generation: 5+ ships 1M tokens (probed with
// query.getContextUsage() for the haiku/sonnet/opus/fable aliases), older
// generations 200k. Derived from the resolved id so new releases need no edit.
export function contextWindowForModel(resolvedModel) {
  const m = /^claude-[a-z]+-(\d+)/.exec(String(resolvedModel ?? ''))
  if (!m) return undefined
  return Number(m[1]) >= 5 ? 1_000_000 : 200_000
}

// Parse a context-window suffix like `claude-opus-5[1m]`/`[...200k]` -> tokens.
export function parseContextWindow(resolvedModel) {
  const m = /\[(\d+)(k|m)\]/.exec(String(resolvedModel ?? ''))
  if (!m) return undefined
  const n = Number(m[1]) * (m[2] === 'm' ? 1_000_000 : 1_000)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

// Map one SDK `ModelInfo` -> a catalog entry. `value` is the model id to pass to
// the SDK; displayName has priority for the picker label.
export function modelInfoToEntry(info) {
  const value = typeof info?.value === 'string' && info.value ? info.value : null
  if (!value) return undefined
  const resolved = typeof info?.resolvedModel === 'string' && info.resolvedModel ? info.resolvedModel : value
  const contextWindow =
    parseContextWindow(resolved) ?? contextWindowForModel(resolved)
  return {
    id: value,
    name: typeof info?.displayName === 'string' && info.displayName ? info.displayName : value,
    ...(typeof info?.description === 'string' && info.description ? { description: info.description } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(Array.isArray(info?.supportedEffortLevels) && info.supportedEffortLevels.length
      ? { efforts: info.supportedEffortLevels }
      : {}),
  }
}

// The effective catalog: configured aliases first (they are the driver's model
// ids), enriched with what Claude Code reports about them (display name such as
// "Sonnet 5.5", context window, efforts); explicit user values always win.
// Every other discovered model is appended, so new releases appear with no
// plugin change. `discovered` tells callers whether the SDK actually answered.
export async function resolveModelCatalog(settings, discover, timeoutMs = 15_000) {
  const configured = unwrapVolatile(settings.models)
  const configList = normalizeModels(configured)
  let discovered = []
  let ok = false
  if (typeof discover === 'function') {
    let timer
    try {
      const infos = await Promise.race([
        Promise.resolve().then(discover),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('model discovery timed out')), timeoutMs)
          timer.unref?.()
        }),
      ])
      discovered = (infos ?? []).map(modelInfoToEntry).filter((entry) => entry && entry.id !== 'default')
      ok = discovered.length > 0
    } catch {
      // discovery unavailable/failed/slow — keep the configured list
    } finally {
      clearTimeout(timer)
    }
  }
  if (!ok) return { list: configList.map(withAliasWindow), discovered: false }
  const found = new Map(discovered.map((entry) => [entry.id, entry]))
  const seen = new Set()
  const union = []
  const push = (entry) => {
    if (!entry || typeof entry.id !== 'string' || !entry.id || seen.has(entry.id)) return
    seen.add(entry.id)
    union.push(withAliasWindow(entry))
  }
  const userSet = new Map((Array.isArray(configured) ? configured : []).map((m) => [typeof m === 'string' ? m : m?.id, typeof m === 'string' ? {} : m]))
  for (const entry of configList) {
    const hit = found.get(entry.id)
    const own = userSet.get(entry.id) ?? {}
    push(
      hit === undefined
        ? entry
        : {
            ...entry,
            ...(own.name === undefined ? { name: hit.name } : {}),
            ...(own.description === undefined && hit.description !== undefined ? { description: hit.description } : {}),
            ...(own.contextWindow === undefined && hit.contextWindow !== undefined ? { contextWindow: hit.contextWindow } : {}),
            ...(own.efforts === undefined && hit.efforts !== undefined ? { efforts: hit.efforts } : {}),
          },
    )
  }
  // A fixed list takes names and windows from discovery, never extra models.
  if (unwrapVolatile(settings.autoDiscoverModels) !== false) for (const entry of discovered) push(entry)
  return { list: union, discovered: true }
}

export async function resolveModelList(settings, discover, timeoutMs) {
  const { list } = await resolveModelCatalog(settings, discover, timeoutMs)
  return applyAllowlist(list, settings)
}

/**
 * The curated allowlist ids, or undefined when the list is unset/empty (no
 * curation). Entries may be plain ids or `{ id }` objects; duplicates and
 * blanks are dropped.
 */
export function curatedModelIds(settings) {
  const value = unwrapVolatile(settings?.models)
  const ids = []
  const seen = new Set()
  for (const entry of Array.isArray(value) ? value : []) {
    const id = typeof entry === 'string' ? entry : entry?.id
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids.length > 0 ? ids : undefined
}

/**
 * Narrow a candidate catalog to the curated allowlist, keeping config order.
 * An allowlisted id discovery never heard of is still offered (the CLI may know
 * it), labelled with its own id.
 */
export function applyAllowlist(list, settings) {
  const curated = curatedModelIds(settings)
  if (curated === undefined) return list
  const known = new Map(list.map((entry) => [entry.id, entry]))
  return curated.map((id) => known.get(id) ?? { id, name: id })
}

/**
 * The `llm.registerConfigurableProviders()` entry that makes the Models
 * settings page render this route's card: the page joins registered adapters
 * with declared configurable providers and looks the card's form up by
 * `settingsNs`. `settingsPath: []` means the whole namespace is the provider.
 */
export function configurableProviderEntry(settings) {
  const provider = typeof settings?.provider === 'string' && settings.provider.length > 0 ? settings.provider : 'claude-code'
  const displayName = unwrapVolatile(settings?.displayName)
  const settingsNs =
    typeof settings?.settingsNs === 'string' && settings.settingsNs.length > 0 ? settings.settingsNs : 'claude-driver'
  return {
    provider,
    displayName: typeof displayName === 'string' && displayName.length > 0 ? displayName : 'Claude Code',
    settingsNs,
    settingsPath: [],
  }
}

/**
 * Normalize the configured model list. Entries may be plain id strings or
 * objects { id, name?, description?, contextWindow?, maxTokens?, effort?,
 * efforts?, defaultEffort? }. The per-model effort fields pass through
 * verbatim (resolveModel normalizes them later, same as the global pair).
 * Invalid or duplicate entries are dropped; an empty/absent config falls back
 * to the default Claude Code aliases.
 */
export function normalizeModels(models, fallback = DEFAULT_MODELS) {
  const source = Array.isArray(models) && models.length > 0 ? models : fallback
  const seen = new Set()
  const out = []
  for (const entry of source) {
    const raw = typeof entry === 'string' ? { id: entry } : entry
    if (!raw || typeof raw.id !== 'string' || raw.id.length === 0 || seen.has(raw.id)) continue
    seen.add(raw.id)
    out.push({
      id: raw.id,
      name: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : raw.id,
      ...(typeof raw.description === 'string' && raw.description.length > 0 ? { description: raw.description } : {}),
      ...(Number.isInteger(raw.contextWindow) && raw.contextWindow > 0 ? { contextWindow: raw.contextWindow } : {}),
      ...(Number.isSafeInteger(raw.maxTokens) && raw.maxTokens > 0 ? { maxTokens: raw.maxTokens } : {}),
      // Per-model reasoning-effort config: efforts may be an array (vocabulary)
      // or false (reasoning off for this model); effort/defaultEffort pick the
      // model's default level (defaultEffort wins when both are set).
      ...(Array.isArray(raw.efforts) || raw.efforts === false ? { efforts: raw.efforts } : {}),
      ...(typeof raw.effort === 'string' && raw.effort.length > 0 ? { effort: raw.effort } : {}),
      ...(typeof raw.defaultEffort === 'string' && raw.defaultEffort.length > 0 ? { defaultEffort: raw.defaultEffort } : {}),
    })
  }
  return out
}

/**
 * Normalize the reasoning-effort vocabulary. The default effort (the driver's
 * `effort` setting, forwarded to the SDK) is force-included so resolveModel
 * never advertises a defaultEffort outside its own effort list — dsh-llm
 * validates exactly that and would fail the whole provider group otherwise.
 * Returns undefined when reasoning superficially disabled (efforts: false).
 */
export function normalizeEfforts(efforts, defaultEffort) {
  if (efforts === false) return undefined
  const source = Array.isArray(efforts) && efforts.length > 0 ? efforts : DEFAULT_EFFORTS
  const seen = new Set()
  const list = []
  const push = (raw) => {
    const entry = typeof raw === 'string' ? { id: raw } : raw
    if (!entry || typeof entry.id !== 'string' || entry.id.length === 0 || seen.has(entry.id)) return
    seen.add(entry.id)
    list.push({
      id: entry.id,
      name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : EFFORT_NAMES[entry.id] ?? entry.id,
      ...(typeof entry.description === 'string' && entry.description.length > 0 ? { description: entry.description } : {}),
    })
  }
  for (const raw of source) push(raw)
  if (typeof defaultEffort === 'string' && defaultEffort.length > 0 && !seen.has(defaultEffort)) push(defaultEffort)
  if (list.length === 0) return undefined
  return {
    efforts: list,
    ...(typeof defaultEffort === 'string' && defaultEffort.length > 0 ? { defaultEffort } : {}),
  }
}

/**
 * The catalog adapter registered for the claude-code route. `discover` is an
 * optional async () => ModelInfo[] injected by the driver (query.supportedModels),
 * used to auto-populate the catalog. It is advisory metadata from the SDK; its
 * stream() is unreachable while the plugin's `llm/stream` listener is installed.
 *
 * DSH 2.0.2 (dsh-llm LlmAdapter) additionally requires
 * `prepareCall(provider, model, signal)` — llm.prepareCall (index.js:1498) and
 * llm.adapterStream (:1568) call it instead of resolveModel, and feed the
 * returned `adapterCall.model` to normalizeModelInfo (:1499) and dispatch
 * through `adapterCall.stream(options)` (:1522/:1571). We mirror the base-class
 * default (:1126-1131): { model: resolveModel(...), stream: () => stream(...) }.
 */
export function createClaudeCodeAdapter(settings, discover) {
  const reasoning = () => normalizeEfforts(settings.efforts, settings.effort)
  // Lazy catalog with a refresh policy: a good discovery is reused for
  // modelRefreshMs (new releases show up without a restart), a failed one is
  // retried after modelRetryMs, and a failed refresh never downgrades a list
  // that was already discovered.
  const refreshMs = Number(settings.modelRefreshMs ?? 10 * 60_000)
  const retryMs = Number(settings.modelRetryMs ?? 30_000)
  const timeoutMs = Number(settings.discoveryTimeoutMs ?? 15_000)
  let current // { candidates, discovered, at }
  let inflight
  // `candidates` is everything the route can resolve (metadata for a stored
  // selection, disabled models included). The curated allowlist is applied on
  // every read instead of being baked in here, so a Models card save changes
  // the picker at once rather than at the next discovery refresh.
  const catalog = async () => {
    const age = current === undefined ? Infinity : Date.now() - current.at
    // A fixed list needs its labels once; only auto-discovery keeps refreshing.
    const reuseMs = unwrapVolatile(settings.autoDiscoverModels) === false ? Infinity : refreshMs
    if (current !== undefined && age < (current.discovered ? reuseMs : retryMs)) return current
    inflight ??= resolveModelCatalog(settings, discover, timeoutMs)
      .then((next) => {
        const fresh = { candidates: next.list, discovered: next.discovered }
        current = fresh.discovered || current === undefined || !current.discovered ? { ...fresh, at: Date.now() } : { ...current, at: Date.now() }
        return current
      })
      .finally(() => { inflight = undefined })
    return inflight
  }
  // Dead-man fallback shared by stream() and prepareCall().stream: yields one
  // terminal error chunk if the takeover listener is ever missing.
  async function* deadManStream(options) {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          message: `dsh-claude-driver: the llm/stream takeover listener is not active for provider "${options?.provider ?? settings.provider}" — the catalog adapter cannot stream; reload the claude-driver plugin`,
          code: 'CLAUDE_CODE_ERROR',
        },
      },
    }
  }
  // Advisory exact-model lookup shared by resolveModel and prepareCall. It reads
  // the CANDIDATE catalog, so a model curated out of the picker still resolves
  // with its real label and context window for a session that already chose it.
  const resolveModelInfo = async (provider, model) => {
    const { candidates } = await catalog()
    const hit = candidates.find((entry) => entry.id === model)
    const hasPerModelEffort =
      hit !== undefined && (hit.efforts !== undefined || hit.effort !== undefined || hit.defaultEffort !== undefined)
    const efforts = hasPerModelEffort
      ? normalizeEfforts(hit.efforts, hit.defaultEffort ?? hit.effort ?? settings.effort)
      : reasoning()
    return Promise.resolve({
      provider,
      id: model,
      name: hit?.name ?? model,
      ...(hit?.description !== undefined ? { description: hit.description } : {}),
      // Claude models accept images; DSH's image-read gate requires this explicitly.
      inputModalities: ['text', 'image'],
      ...(hit?.contextWindow !== undefined ? { context: { contextWindow: hit.contextWindow } } : {}),
      ...(hit?.maxTokens !== undefined ? { defaultMaxTokens: hit.maxTokens } : {}),
      ...(efforts !== undefined ? { reasoning: efforts } : {}),
    })
  }
  return {
    providerInfo(provider) {
      return {
        id: provider,
        name: typeof settings.displayName === 'string' && settings.displayName.length > 0 ? settings.displayName : 'Claude Code',
      }
    },
    providerRetryPolicy() {
      return undefined
    },
    // LlmAdapter contract (dsh-llm base defaults). The token meter and /compact
    // call these synchronously; a missing method crashes compaction.
    imageRequestPricing() {
      return undefined
    },
    imageRequestTarget(_provider, _model, image) {
      return {
        width: image.width,
        height: image.height,
        maxImageBytes: image.bytes,
        imageTargetBytes: image.bytes,
      }
    },
    async listModels(provider) {
      const { candidates } = await catalog()
      return applyAllowlist(candidates, settings).map((model) => ({
        provider,
        id: model.id,
        name: model.name,
        ...(model.description !== undefined ? { description: model.description } : {}),
      }))
    },
    // Advisory catalog: unlisted ids stay resolvable (dsh-llm requires that
    // absence never rejects a request), and reasoning metadata is ALWAYS
    // attached — a stored selection carrying reasoningEffort would otherwise
    // make prepareCall throw UNSUPPORTED_REASONING_EFFORT and kill the turn.
    resolveModel(provider, model) {
      return resolveModelInfo(provider, model)
    },
    stream(options) {
      return deadManStream(options)
    },
    async prepareCall(provider, model, _signal) {
      return {
        model: await resolveModelInfo(provider, model),
        stream: (options) => deadManStream(options),
      }
    },
  }
}

/**
 * Model discovery for llm.discoverModels(settingsNs, ...) (Models settings
 * page "fetch models" flow). Builds the same auto-discovered/configured list in
 * the LlmDiscoveredModel shape ({ id, name?, contextWindow?, maxTokens? }).
 *
 * It deliberately reports the WHOLE candidate catalog, never the allowlist:
 * the Models card lists the disabled models too, so they can be re-enabled.
 */
export function createModelDiscovery(settings, discover) {
  return (_request) =>
    resolveModelCatalog(settings, discover).then(({ list }) =>
      list.map((model) => ({
        id: model.id,
        name: model.name,
        ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
        ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
      })),
    )
}

/**
 * Wrap a discovery function so its failure reaches the DSH log with the reason.
 * The failure is rethrown unchanged: the picker still falls back to the aliases.
 */
export function withDiscoveryWarning(discover, logger) {
  if (typeof discover !== 'function') return discover
  return async () => {
    try {
      return await discover()
    } catch (error) {
      logger?.warn?.(`claude-driver: model discovery failed; the picker falls back to the configured aliases: ${error?.message ?? error}`)
      throw error
    }
  }
}
