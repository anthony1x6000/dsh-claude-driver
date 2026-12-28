// `autoDiscoverModels: false` fixes WHICH models are offered. It used to also
// drop their labels, so the picker showed bare "opus" / "sonnet" / "haiku".
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createClaudeCodeAdapter, createModelDiscovery } from '../lib/model-catalog.js'

const settings = { provider: 'claude-code', autoDiscoverModels: false, models: ['sonnet', 'opus'], modelRefreshMs: 0 }
const REAL = [
  { value: 'opus', displayName: 'Opus 5.6', resolvedModel: 'claude-opus-5-6' },
  { value: 'sonnet', displayName: 'Sonnet 5.6', resolvedModel: 'claude-sonnet-5-6' },
  { value: 'fable', displayName: 'Fable 5.2', resolvedModel: 'claude-fable-5-2' },
]
const names = (list) => list.map((model) => model.name)

test('a fixed list keeps its real names and is looked up only once', async () => {
  let calls = 0
  const adapter = createClaudeCodeAdapter(settings, async () => { calls += 1; return REAL })
  assert.deepEqual(names(await adapter.listModels('claude-code')), ['Sonnet 5.6', 'Opus 5.6'])
  assert.deepEqual(names(await adapter.listModels('claude-code')), ['Sonnet 5.6', 'Opus 5.6'])
  assert.equal(calls, 1, 'no periodic discovery process')
})

test('a fixed list gains no models from the lookup', async () => {
  const listed = await createModelDiscovery(settings, async () => REAL)({ provider: 'claude-code' })
  assert.deepEqual(names(listed), ['Sonnet 5.6', 'Opus 5.6'])
})

test('a failed lookup still offers the list by id', async () => {
  const adapter = createClaudeCodeAdapter(settings, async () => { throw new Error('offline') })
  assert.deepEqual(names(await adapter.listModels('claude-code')), ['sonnet', 'opus'])
})
