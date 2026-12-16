// Discovery calls supportedModels() on an initialized SDK query. It must not
// feed the query a user message: a string prompt (or any yielded message) runs
// a real model turn and creates a Claude session record — the old
// `<list models>` pollution. Control-only input is an AsyncIterable that yields
// nothing.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { discoverClaudeModels } from '../lib/index.js'

const ctx = { get: () => undefined, logger: { info() {}, warn() {} } }

test('model discovery sends no user turn and returns supportedModels()', async () => {
  let seen
  let firstMessage
  const models = [{ value: 'sonnet', displayName: 'Sonnet' }]
  const queryImpl = ({ prompt, options }) => {
    seen = { prompt, options }
    if (typeof prompt !== 'string') {
      // Read the first item the SDK's streamInput would see. Closing an empty
      // control input resolves this with `done`, which is not a message.
      prompt[Symbol.asyncIterator]().next().then((next) => {
        if (!next.done) firstMessage = next.value
      })
    }
    return { supportedModels: async () => models }
  }
  const result = await discoverClaudeModels(ctx, { queryImpl, model: 'sonnet' })
  await Promise.resolve()
  assert.deepEqual(result, models)
  assert.notEqual(typeof seen.prompt, 'string', 'a string prompt is sent to the model as a user turn')
  assert.equal(typeof seen.prompt?.[Symbol.asyncIterator], 'function', 'the prompt must be an open AsyncIterable')
  assert.equal(firstMessage, undefined, 'the discovery input must not yield a user message')
  assert.equal(seen.options.abortController.signal.aborted, true, 'the discovery process is still torn down')
})
