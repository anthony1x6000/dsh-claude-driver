// Regression: a goal run died with "Reached maximum number of turns (100)" because
// Claude Code's internal tool loop hit the driver's default maxTurns cap mid-run.
// By default a run is not capped; an explicitly configured maxTurns still bounds it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../lib/index.js'
import { createClaudeCodeProvider } from '../lib/subagent-provider.js'

const opts = { provider: 'claude-code', model: 'sonnet', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
const withTimeout = (p, ms, label) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`HUNG: ${label} did not finish in ${ms}ms`)), ms))])

// A fake SDK query that records the options it was started with, then succeeds.
const recordingQuery = (seen) => ({ options }) => {
  seen.options = options
  return (async function* () {
    yield { type: 'result', subtype: 'success', session_id: 's1', result: 'ok', usage: { input_tokens: 1, output_tokens: 1 } }
  })()
}

// Drives the production path: apply() merges DEFAULTS, then the llm/stream listener runs a turn.
async function mainRunOptions(config) {
  let handler
  const seen = {}
  apply({ logger: { info() {}, warn() {} }, on: (e, fn) => { if (e === 'llm/stream') handler = fn }, get: () => undefined }, { resumeChain: false, queryImpl: recordingQuery(seen), ...config })
  for await (const _ of handler(opts, () => { throw new Error('next') })) void _
  return seen.options
}

async function delegatedRunOptions(config) {
  const seen = {}
  const provider = createClaudeCodeProvider({ ...config, queryImpl: recordingQuery(seen) })
  const handle = await provider.start({
    prompt: [{ type: 'text', text: 'q' }],
    parent: { session: { header: { cwd: process.cwd() } } },
    signal: new AbortController().signal,
  })
  await withTimeout(handle.result, 5000, 'subagent')
  await handle.dispose()
  return seen.options
}

test('a main-model run is not capped at 100 turns by default', async () => {
  assert.equal((await mainRunOptions({})).maxTurns, undefined)
})

test('a configured maxTurns still caps a main-model run', async () => {
  assert.equal((await mainRunOptions({ maxTurns: 250 })).maxTurns, 250)
})

test('a delegated run is not capped at 100 turns by default', async () => {
  assert.equal((await delegatedRunOptions({})).maxTurns, undefined)
})

test('a configured maxTurns still caps a delegated run', async () => {
  assert.equal((await delegatedRunOptions({ maxTurns: 40 })).maxTurns, 40)
})
