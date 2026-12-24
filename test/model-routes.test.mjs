// Route selection used when seeding the Session's subagent allowlist. DSH's
// own `subagent` tool runs the child; this module only prepares the routes.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  DEEPSEEK_PREFERRED_MODEL,
  listModelRoutes,
  rankModelRoute,
  resolveDefaultModelRoute,
  resolveModelRoute,
} from '../lib/model-routes.js'

const signal = () => new AbortController().signal

/** The `llm` service as the driver sees it: providers and catalogs. */
function fakeLlm(catalog, { broken = [] } = {}) {
  const providers = Object.keys(catalog).map((id) => ({ id, name: id }))
  return {
    listProviders: () => providers,
    async listModels(provider) {
      if (broken.includes(provider)) throw new Error(`${provider} catalog is down`)
      return (catalog[provider] ?? []).map((id) => ({ provider, id, name: id }))
    },
  }
}

const catalog = {
  'opencode-go': [DEEPSEEK_PREFERRED_MODEL, 'deepseek-v4', 'hy4'],
  'claude-code': ['sonnet', 'opus'],
}

test('route ranking: the fast DeepSeek model first, then other DeepSeek models, then anything', () => {
  assert.equal(rankModelRoute('opencode-go', DEEPSEEK_PREFERRED_MODEL), 0)
  assert.equal(rankModelRoute('anything', DEEPSEEK_PREFERRED_MODEL), 0)
  assert.equal(rankModelRoute('opencode-go', 'deepseek-v4'), 1)
  assert.equal(rankModelRoute('deepseek-direct', 'chat'), 1, 'a DeepSeek provider counts even when the model id does not')
  assert.equal(rankModelRoute('opencode-go', 'hy4'), 2)
  assert.equal(rankModelRoute('claude-code', 'sonnet'), 2)
})

test('the default route is the fast DeepSeek model, not the parent Claude route', async () => {
  assert.deepEqual(await resolveDefaultModelRoute(fakeLlm(catalog), { signal: signal() }), {
    provider: 'opencode-go',
    model: DEEPSEEK_PREFERRED_MODEL,
  })
})

test('a catalog without the fast model still picks another DeepSeek model over everything else', async () => {
  const llm = fakeLlm({ 'opencode-go': ['hy4', 'deepseek-v4'], 'claude-code': ['sonnet'] })
  assert.deepEqual(await resolveDefaultModelRoute(llm, { signal: signal() }), {
    provider: 'opencode-go',
    model: 'deepseek-v4',
  })
})

test('one broken provider catalog does not block route listing', async () => {
  const routes = await listModelRoutes(fakeLlm(catalog, { broken: ['claude-code'] }), { signal: signal() })
  assert.deepEqual(routes.map((route) => `${route.provider}/${route.model}`), [
    `opencode-go/${DEEPSEEK_PREFERRED_MODEL}`,
    'opencode-go/deepseek-v4',
    'opencode-go/hy4',
  ])
})

test('no advertised model is a clear failure', async () => {
  await assert.rejects(resolveDefaultModelRoute(fakeLlm({}), { signal: signal() }), /no DSH model provider advertises a model/)
})

test('an explicit "provider/model" route is used exactly as given', async () => {
  assert.deepEqual(await resolveModelRoute(fakeLlm(catalog), { model: 'opencode-go/hy4', signal: signal() }), {
    provider: 'opencode-go',
    model: 'hy4',
  })
})

test('a bare model id is resolved against the catalog', async () => {
  assert.deepEqual(await resolveModelRoute(fakeLlm(catalog), { model: 'opus', signal: signal() }), {
    provider: 'claude-code',
    model: 'opus',
  })
})

test('an unknown model fails with the available routes', async () => {
  await assert.rejects(resolveModelRoute(fakeLlm(catalog), { model: 'gpt-9', signal: signal() }), (error) => {
    assert.match(error.message, /gpt-9/)
    assert.match(error.message, /opencode-go\/hy4/)
    assert.match(error.message, /provider\/model/)
    return true
  })
})

test('the plugin no longer ships or registers a delegate tool', () => {
  const root = join(import.meta.dirname, '..')
  const source = ['lib/index.js', 'lib/subagent-routes.js', 'lib/model-routes.js']
    .map((file) => readFileSync(join(root, file), 'utf8'))
    .join('\n')
  assert.doesNotMatch(source, /registerDelegateTool|delegateTool|delegateProvider|delegateModels|delegateTimeoutMs|DELEGATE_TOOL_NAME/)
})
