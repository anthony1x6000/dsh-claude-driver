// DSH's token meter adds the reported output to the prompt to price the next
// request, so the usage chunk must describe the run's LAST request, not its sum.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { streamClaudeChunks } from '../lib/index.js'

const ctx = { get: () => undefined, logger: { info() {}, warn() {} } }
const options = { provider: 'claude-code', model: 'sonnet', messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }] }
const event = (e, parent = null) => ({ type: 'stream_event', session_id: 's', parent_tool_use_id: parent, event: e })
const request = (id, read, output, { partial = true, parent = null } = {}) => {
  const usage = { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: read }
  const message = { type: 'assistant', session_id: 's', parent_tool_use_id: parent, message: { id, role: 'assistant', content: [{ type: 'text', text: id }], usage } }
  if (!partial) return [message]
  return [
    event({ type: 'message_start', message: { id, usage } }, parent),
    message,
    event({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: output } }, parent),
  ]
}
const result = (output) => ({ type: 'result', subtype: 'success', session_id: 's', result: 'ok', usage: { input_tokens: 9, output_tokens: output } })

async function usageOf(messages) {
  const queryImpl = () => (async function* () { yield* messages })()
  let usage
  for await (const chunk of streamClaudeChunks(ctx, options, { resumeChain: false, autoLogin: false, queryImpl })) {
    if (chunk.type === 'usage') usage = chunk.usage
  }
  return usage
}

test('a tool loop reports the last request\'s output, not the sum over the turn', async () => {
  const usage = await usageOf([...request('a', 100_000, 70_000), ...request('b', 348_000, 4_606), result(74_606)])
  assert.deepEqual(usage, { inputTokens: 2, outputTokens: 4_606, cacheReadTokens: 348_000 })
})

test('a subagent\'s output is never taken for the main request\'s', async () => {
  const usage = await usageOf([...request('a', 1_000, 500), ...request('sub', 9_000, 8_000, { parent: 'tool-1' }), result(8_500)])
  assert.equal(usage.outputTokens, 500)
})

test('without partial messages a single request uses the result\'s exact output', async () => {
  assert.equal((await usageOf([...request('a', 1_000, 0, { partial: false }), result(700)])).outputTokens, 700)
})

test('without partial messages a tool loop never reports the sum', async () => {
  const messages = [...request('a', 1_000, 0, { partial: false }), ...request('b', 2_000, 0, { partial: false }), result(9_000)]
  assert.equal((await usageOf(messages)).outputTokens, 3)
})
