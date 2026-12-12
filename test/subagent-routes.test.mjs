// DSH lets a model pick an explicit child route only when the Session carries a
// `subagent/model-selection-policy`. The host records one for a NEW top-level
// Session from the operator's allowlist, so a `claude-code` Session created
// before that allowlist took effect (or before the plugin was installed) never
// gets one: `subagent` silently falls back to the parent Claude route and the
// model is told opencode-go "is not allowed for this Session".
//
// The driver backfills the policy with the routes its own `delegate` already
// reaches, so DSH's `subagent` tool can select a DeepSeek child, and never
// touches a Session that already has one.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEEPSEEK_PREFERRED_MODEL } from '../lib/delegate.js'
import { readSessionEvents, streamClaudeChunks } from '../lib/index.js'
import {
  SUBAGENT_POLICY_EVENT,
  hasSubagentModelSelectionPolicy,
  resolveSubagentModelRoutes,
  seedSubagentModelSelection,
} from '../lib/subagent-routes.js'
import { realShapedSession } from './support/real-session.mjs'

const DEEPSEEK_ROUTE = `opencode-go/${DEEPSEEK_PREFERRED_MODEL}`
const routeLine = (route) => `${route.provider}/${route.model}`
const routeLines = (session) => policyOf(session).data.allowedModels.map(routeLine)
const policyOf = (session) => readSessionEvents(session).find((event) => event.type === SUBAGENT_POLICY_EVENT)
const policyEvents = (session) => readSessionEvents(session).filter((event) => event.type === SUBAGENT_POLICY_EVENT)

/** The `llm` service as the driver sees it, recording which catalogs it read. */
function fakeLlm(
  catalog = { 'opencode-go': [DEEPSEEK_PREFERRED_MODEL, 'deepseek-v4', 'hy4'], 'claude-code': ['sonnet', 'opus'] },
  { broken = [] } = {},
) {
  const calls = []
  return {
    calls,
    listProviders: () => Object.keys(catalog).map((id) => ({ id, name: id })),
    async listModels(provider) {
      calls.push(provider)
      if (broken.includes(provider)) throw new Error(`${provider} catalog is down`)
      return (catalog[provider] ?? []).map((id) => ({ provider, id, name: id }))
    },
    async resolveModelInfo(provider, model) {
      return { provider, id: model, name: model }
    },
  }
}

const fakeCtx = (llm) => ({ logger: { info() {}, warn() {} }, get: (name) => (name === 'llm' ? llm : undefined) })

// Repro (session-ab9cce6c): a session born on claude-code recorded only the
// DeepSeek route, then switched to opencode-go/muse-ember and could no longer
// launch claude-code/sonnet children (`is not allowed for this Session`).
// The default seeded policy must therefore authorize BOTH directions: every
// model the opencode-go route serves, plus the Claude aliases, so a later
// provider switch keeps cross-model subagents working.
const DEFAULT_ROUTES = [
  { provider: 'opencode-go', model: DEEPSEEK_PREFERRED_MODEL },
  { provider: 'opencode-go', model: 'deepseek-v4' },
  { provider: 'opencode-go', model: 'hy4' },
  { provider: 'claude-code', model: 'sonnet' },
  { provider: 'claude-code', model: 'opus' },
  { provider: 'claude-code', model: 'haiku' },
  { provider: 'claude-code', model: 'fable' },
]

test('a plain session is authorized for the DeepSeek child route delegate defaults to', async () => {
  const session = realShapedSession([['turn/start', { turn: 1 }]])
  const result = await seedSubagentModelSelection(fakeCtx(fakeLlm()), { session })
  assert.equal(result.seeded, true)
  assert.deepEqual(policyOf(session).data.allowedModels, DEFAULT_ROUTES)
})

test('the default policy covers claude->opencode and opencode->claude routes', async () => {
  const routes = await resolveSubagentModelRoutes(fakeLlm(), {})
  assert.deepEqual(routes, DEFAULT_ROUTES)
  // The exact launches from the repro and its mirror image.
  assert.ok(routes.some((r) => r.provider === 'claude-code' && r.model === 'sonnet'))
  assert.ok(routes.some((r) => r.provider === 'opencode-go' && r.model === 'hy4'))
})

test('without an opencode-go provider the Claude aliases still seed', async () => {
  const routes = await resolveSubagentModelRoutes(fakeLlm({ 'claude-code': ['sonnet', 'opus'] }), {})
  assert.deepEqual(routes, [
    { provider: 'claude-code', model: 'sonnet' },
    { provider: 'claude-code', model: 'opus' },
    { provider: 'claude-code', model: 'haiku' },
    { provider: 'claude-code', model: 'fable' },
  ])
})

test('the DeepSeek route is found without reading the Claude catalog', async () => {
  const llm = fakeLlm()
  const session = realShapedSession()
  await seedSubagentModelSelection(fakeCtx(llm), { session })
  // Twice for the one resolution: the rank-0 scan, then the cross-model
  // enumeration of the same catalog. The Claude catalog is never read.
  assert.deepEqual(llm.calls, ['opencode-go', 'opencode-go'], 'the rank-0 scan stops at the first provider that has it')
})

test('an existing policy is never replaced or duplicated', async () => {
  const session = realShapedSession([
    ['subagent/model-selection-policy', { allowedModels: [{ provider: 'opencode-go', model: 'hy4' }] }],
  ])
  const result = await seedSubagentModelSelection(fakeCtx(fakeLlm()), { session })
  assert.equal(result.seeded, false)
  assert.equal(result.reason, 'already-authorized')
  assert.deepEqual(routeLines(session), ['opencode-go/hy4'])
  assert.equal(policyEvents(session).length, 1)
})

test('seeding is idempotent across turns on the same session object', async () => {
  const session = realShapedSession()
  const ctx = fakeCtx(fakeLlm())
  assert.equal((await seedSubagentModelSelection(ctx, { session })).seeded, true)
  const second = await seedSubagentModelSelection(ctx, { session })
  assert.equal(second.seeded, false)
  assert.equal(policyEvents(session).length, 1)
})

test('subagentModelRoutes: false leaves the session without a policy', async () => {
  const session = realShapedSession()
  const result = await seedSubagentModelSelection(fakeCtx(fakeLlm()), { session, settings: { subagentModelRoutes: false } })
  assert.equal(result.seeded, false)
  assert.equal(result.reason, 'disabled')
  assert.equal(policyOf(session), undefined)
})

test('configured provider/model routes come first and are never duplicated', async () => {
  const session = realShapedSession()
  const settings = { subagentModelRoutes: ['opencode-go/hy4', DEEPSEEK_ROUTE, 'claude-code/opus'] }
  await seedSubagentModelSelection(fakeCtx(fakeLlm()), { session, settings })
  assert.deepEqual(routeLines(session), ['opencode-go/hy4', DEEPSEEK_ROUTE, 'claude-code/opus'])
})

test('delegateModels is the fallback preference order', async () => {
  const session = realShapedSession()
  const settings = { delegateModels: ['opencode-go/hy4'] }
  await seedSubagentModelSelection(fakeCtx(fakeLlm()), { session, settings })
  assert.deepEqual(routeLines(session), [
    'opencode-go/hy4',
    DEEPSEEK_ROUTE,
    'opencode-go/deepseek-v4',
    'claude-code/sonnet',
    'claude-code/opus',
    'claude-code/haiku',
    'claude-code/fable',
  ])
})

test('a bare model id in an explicit allowlist is resolved against the catalog', async () => {
  const session = realShapedSession()
  const settings = { subagentModelRoutes: ['hy4'] }
  await seedSubagentModelSelection(fakeCtx(fakeLlm()), { session, settings })
  assert.deepEqual(routeLines(session), ['opencode-go/hy4'])
})

test('an explicit allowlist is used exactly as configured, with nothing appended', async () => {
  const routes = await resolveSubagentModelRoutes(fakeLlm(), { subagentModelRoutes: ['claude-code/opus'] })
  assert.deepEqual(routes, [{ provider: 'claude-code', model: 'opus' }])
})

test('a broken catalog still seeds the configured provider/model route', async () => {
  const session = realShapedSession()
  const llm = fakeLlm({}, { broken: ['opencode-go', 'claude-code'] })
  const result = await seedSubagentModelSelection(fakeCtx(llm), { session, settings: { subagentModelRoutes: ['opencode-go/hy4'] } })
  assert.equal(result.seeded, true)
  assert.deepEqual(routeLines(session), ['opencode-go/hy4'])
})

test('no DSH model provider means no policy, not a broken turn', async () => {
  const session = realShapedSession()
  const result = await seedSubagentModelSelection(fakeCtx(fakeLlm({})), { session })
  assert.equal(result.seeded, false)
  assert.equal(result.reason, 'no-routes')
  assert.equal(policyOf(session), undefined)
})

test('an unavailable llm service is reported, not thrown', async () => {
  const session = realShapedSession()
  const result = await seedSubagentModelSelection({ logger: { warn() {} }, get: () => undefined }, { session })
  assert.equal(result.seeded, false)
  assert.equal(result.reason, 'no-llm')
})

test('an append failure is swallowed so the turn still runs', async () => {
  const session = {
    append() {
      throw new Error('session is not writable')
    },
  }
  const result = await seedSubagentModelSelection(fakeCtx(fakeLlm()), { session })
  assert.equal(result.seeded, false)
  assert.equal(result.reason, 'append-failed')
})

test('the catalog is read once per mounted configuration', async () => {
  const llm = fakeLlm()
  const ctx = fakeCtx(llm)
  const settings = {}
  await seedSubagentModelSelection(ctx, { session: realShapedSession(), settings })
  await seedSubagentModelSelection(ctx, { session: realShapedSession(), settings })
  // One resolution total (two reads of the opencode-go catalog inside it);
  // the second session reuses the cache.
  assert.deepEqual(llm.calls, ['opencode-go', 'opencode-go'])
})

test('resolveSubagentModelRoutes returns detached exact routes', async () => {
  const routes = await resolveSubagentModelRoutes(fakeLlm(), {})
  assert.deepEqual(routes, DEFAULT_ROUTES)
  assert.equal(hasSubagentModelSelectionPolicy(realShapedSession()), false)
})

test('a claude-code turn backfills the policy before the request', async () => {
  const session = realShapedSession([['turn/start', { turn: 1 }], ['step/start', { turn: 1, step: 1 }]])
  const ctx = {
    logger: { info() {}, warn() {} },
    get: (name) => {
      if (name === 'agents') return { currentInitiator: () => ({ id: 'agent-1', session }) }
      if (name === 'llm') return fakeLlm()
      return undefined
    },
  }
  const queryImpl = () =>
    (async function* () {
      yield { type: 'assistant', session_id: 's', message: { content: [{ type: 'text', text: 'ok' }] } }
      yield { type: 'result', subtype: 'success', session_id: 's', result: 'ok', usage: { input_tokens: 1, output_tokens: 1 } }
    })()
  for await (const _ of streamClaudeChunks(
    ctx,
    { provider: 'claude-code', model: 'sonnet', messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }] },
    { resumeChain: false, queryImpl },
  )) void _
  assert.deepEqual(routeLines(session), DEFAULT_ROUTES.map(routeLine), readSessionEvents(session).map((event) => event.type).join())
})

test('an internal one-shot call does not touch the session policy', async () => {
  const session = realShapedSession()
  const ctx = {
    logger: { info() {}, warn() {} },
    get: (name) => {
      if (name === 'agents') return { currentInitiator: () => ({ id: 'agent-1', session }) }
      if (name === 'llm') return fakeLlm()
      return undefined
    },
  }
  const queryImpl = () =>
    (async function* () {
      yield { type: 'result', subtype: 'success', session_id: 's', result: 'a title', usage: { input_tokens: 1, output_tokens: 1 } }
    })()
  for await (const _ of streamClaudeChunks(
    ctx,
    { provider: 'claude-code', model: 'sonnet', purpose: 'session-title', messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }] },
    { resumeChain: false, queryImpl },
  )) void _
  assert.equal(policyOf(session), undefined)
})
