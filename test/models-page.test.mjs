// The Models settings page must offer the `claude-code` route the way it offers
// opencode-go: a provider card whose model list can be curated per model.
//
// Three host-side facts make that possible, and all three are pinned here:
//   - a `Config` schema whose curated fields are VOLATILE (only volatile fields
//     reach a settings form; without them the namespace is not described at
//     all, so the Models page never renders a card for it);
//   - an `llm.registerConfigurableProviders()` directory entry naming that
//     settings namespace, because the page joins registered adapters with
//     declared configurable providers;
//   - an exact allowlist once a curated list exists, while discovery keeps
//     returning every candidate so a disabled model can be re-enabled.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Config, apply } from '../lib/index.js'
import {
  configurableProviderEntry,
  createClaudeCodeAdapter,
  createModelDiscovery,
  resolveModelList,
} from '../lib/model-catalog.js'
import { unwrapVolatile } from '../lib/volatile.js'

const eff5 = ['low', 'medium', 'high', 'xhigh', 'max']
const REAL = [
  { value: 'default', displayName: 'Default (recommended)', resolvedModel: 'claude-haiku-5-5', supportedEffortLevels: eff5 },
  { value: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: eff5 },
  { value: 'sonnet', displayName: 'Sonnet 5.5', resolvedModel: 'claude-sonnet-5-5', supportedEffortLevels: eff5 },
  { value: 'fable', displayName: 'Fable 5.1', resolvedModel: 'claude-fable-5-1', supportedEffortLevels: eff5 },
  { value: 'haiku', displayName: 'Haiku 5.5', resolvedModel: 'claude-haiku-5-5', supportedEffortLevels: eff5 },
  { value: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', resolvedModel: 'claude-haiku-4-5-20251001' },
  { value: 'claude-sonnet-5', displayName: 'Sonnet 5', resolvedModel: 'claude-sonnet-5', supportedEffortLevels: eff5 },
  { value: 'claude-opus-4-8', displayName: 'Opus 4.8', resolvedModel: 'claude-opus-4-8', supportedEffortLevels: eff5 },
]
const ids = (list) => list.map((model) => model.id)

// --- the settings form ------------------------------------------------------

test('the curated fields are volatile, so the namespace is described and writable', () => {
  assert.equal(Config.dict.models.meta.volatile, true, 'models is volatile')
  assert.equal(Config.dict.autoDiscoverModels.meta.volatile, true, 'autoDiscoverModels is volatile')
  assert.equal(Config.dict.displayName.meta.volatile, true, 'displayName is volatile')
})

test('the schema keeps ordinary plugin config and wraps volatile values', () => {
  const resolved = Config({ provider: 'claude-code', model: 'sonnet', effort: 'high' })
  assert.equal(resolved.model, 'sonnet', 'non-form config survives schema resolution')
  assert.equal(resolved.effort, 'high')
  // A volatile field resolves to a lazily-written wrapper; the plugin reads
  // through unwrapVolatile(), the settings form reads the projected value.
  assert.deepEqual(unwrapVolatile(resolved.models), undefined, 'unset models stays unset')
  const curated = Config({ models: ['opus', 'haiku'] })
  assert.deepEqual(unwrapVolatile(curated.models), ['opus', 'haiku'])
})

test('unwrapVolatile passes plain values through', () => {
  assert.deepEqual(unwrapVolatile(['opus']), ['opus'])
  assert.equal(unwrapVolatile(undefined), undefined)
  assert.equal(unwrapVolatile('opus'), 'opus')
})

// --- the Models directory entry --------------------------------------------

test('the directory entry points the Models page at this settings namespace', () => {
  assert.deepEqual(configurableProviderEntry({}), {
    provider: 'claude-code',
    displayName: 'Claude Code',
    settingsNs: 'claude-driver',
    settingsPath: [],
  })
})

test('the directory entry follows configured route and namespace', () => {
  assert.deepEqual(
    configurableProviderEntry({ provider: 'claude-route', displayName: 'Claude', settingsNs: 'cc' }),
    { provider: 'claude-route', displayName: 'Claude', settingsNs: 'cc', settingsPath: [] },
  )
})

test('apply() declares the configurable provider', () => {
  const calls = []
  apply(fakeCtx({ registerConfigurableProviders: (entries) => calls.push(entries) }), {})
  assert.deepEqual(calls, [[configurableProviderEntry({})]])
})

test('apply() declares the configured route, not the default one', () => {
  const calls = []
  apply(fakeCtx({ registerConfigurableProviders: (entries) => calls.push(entries) }), { provider: 'claude-route', settingsNs: 'cc' })
  assert.deepEqual(calls, [[configurableProviderEntry({ provider: 'claude-route', settingsNs: 'cc' })]])
})

test('apply() survives a host without registerConfigurableProviders', () => {
  assert.doesNotThrow(() => apply(fakeCtx({}), {}))
})

// --- the allowlist ---------------------------------------------------------

test('a curated list is an exact allowlist, not a union with discovery', async () => {
  const list = await resolveModelList({ models: ['opus', 'haiku'] }, async () => REAL)
  assert.deepEqual(ids(list), ['opus', 'haiku'])
  assert.equal(list[0].name, 'Opus 5.5', 'a listed model keeps its discovered label')
  assert.equal(list[0].contextWindow, 1_000_000, 'and its discovered context window')
})

test('the allowlist follows config order and drops duplicates', async () => {
  const list = await resolveModelList({ models: ['haiku', 'opus', 'haiku'] }, async () => REAL)
  assert.deepEqual(ids(list), ['haiku', 'opus'])
})

test('an allowlisted id discovery never heard of still resolves', async () => {
  const list = await resolveModelList({ models: ['claude-opus-9'] }, async () => REAL)
  assert.deepEqual(ids(list), ['claude-opus-9'])
  assert.equal(list[0].name, 'claude-opus-9', 'no label to borrow, so the id stands in')
})

test('an empty list means "no curation", so every model stays offered', async () => {
  const list = await resolveModelList({ models: [] }, async () => REAL)
  assert.deepEqual(ids(list).slice(0, 4), ['fable', 'sonnet', 'opus', 'haiku'])
  assert.ok(ids(list).includes('claude-opus-4-8'))
})

test('a volatile wrapper is read through', async () => {
  const wrapped = { models: Config({ models: ['haiku'] }).models }
  assert.deepEqual(ids(await resolveModelList(wrapped, async () => REAL)), ['haiku'])
})

test('the picker adapter lists only allowed models', async () => {
  const adapter = createClaudeCodeAdapter({ models: ['sonnet'] }, async () => REAL)
  assert.deepEqual(ids(await adapter.listModels('claude-code')), ['sonnet'])
})

test('a disabled model still resolves, so a stored selection keeps working', async () => {
  const adapter = createClaudeCodeAdapter({ models: ['sonnet'] }, async () => REAL)
  const info = await adapter.resolveModel('claude-code', 'opus')
  assert.equal(info.name, 'Opus 5.5', 'the disabled model keeps its real label')
  assert.equal(info.context.contextWindow, 1_000_000, 'and its context window, so compaction still works')
})

// --- discovery stays complete so a disabled model can come back ------------

test('discovery still reports every candidate while a list is curated', async () => {
  // The candidate catalog is "curated entries first, then whatever discovery
  // adds", so the order is not the uncrated one — only the SET matters here.
  const discovered = ids(await createModelDiscovery({ models: ['sonnet'] }, async () => REAL)({}))
  assert.equal(discovered[0], 'sonnet', 'the curated entry leads')
  for (const id of ['fable', 'opus', 'haiku', 'claude-opus-4-8', 'claude-haiku-4-5-20251001', 'claude-sonnet-5']) {
    assert.ok(discovered.includes(id), `${id} must stay offerable while another model is curated`)
  }
  assert.equal(new Set(discovered).size, discovered.length, 'no duplicates')
})

function fakeCtx(llm) {
  return {
    logger: { info() {}, warn() {}, error() {} },
    on() {},
    get: (name) => (name === 'llm' ? { listProviders: () => [], registerAdapter() {}, registerModelDiscovery() {}, ...llm } : undefined),
  }
}
