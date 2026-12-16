// Regression: a DSH session keeps its workspace in `session.header.cwd` (the
// DSH Session contract). The Claude CLI must be spawned there, not in whatever
// directory the DSH host happened to be launched from. A claude-code subagent
// gets the same workspace as `request.cwd` from DSH, with the parent session
// header as the fallback.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildSdkOptions } from '../lib/index.js'
import { createClaudeCodeProvider } from '../lib/subagent-provider.js'

const turn = {
  provider: 'claude-code',
  model: 'sonnet',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
}

function mainSdk(session, settings = {}) {
  const services = { agents: { currentInitiator: () => ({ id: 'a1', session }) } }
  const ctx = { logger: { info() {}, warn() {} }, get: (name) => services[name] }
  return buildSdkOptions(ctx, turn, { model: 'sonnet', ...settings }, {
    controller: new AbortController(),
    model: 'sonnet',
  })
}

test('the Claude turn runs in the DSH session workspace (header.cwd)', () => {
  const sdk = mainSdk({ id: 'sess-1', events: [], header: { cwd: '/tmp' } })
  assert.equal(sdk.cwd, '/tmp')
})

test('an explicit cwd setting still wins over the session workspace', () => {
  const sdk = mainSdk({ id: 'sess-1', events: [], header: { cwd: '/tmp' } }, { cwd: '/var/tmp' })
  assert.equal(sdk.cwd, '/var/tmp')
})

const resultMessage = {
  type: 'result',
  subtype: 'success',
  session_id: 's',
  result: 'ok',
  usage: { input_tokens: 1, output_tokens: 1 },
}

async function startSubagent(request) {
  let seen
  const provider = createClaudeCodeProvider({
    queryImpl: ({ options }) => {
      seen = options
      return (async function* () {
        yield resultMessage
      })()
    },
  })
  const handle = await provider.start({
    prompt: [{ type: 'text', text: 'q' }],
    signal: new AbortController().signal,
    ...request,
  })
  let timer
  try {
    await Promise.race([
      handle.result,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('subagent did not settle')), 5000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  await handle.dispose()
  return seen
}

test('a claude-code subagent starts in the cwd DSH passes it', async () => {
  const seen = await startSubagent({
    cwd: '/tmp',
    parent: { session: { id: 'parent', header: { cwd: '/var/tmp' } } },
  })
  assert.equal(seen.cwd, '/tmp')
})

test('a claude-code subagent falls back to the parent session header cwd', async () => {
  const seen = await startSubagent({
    parent: { session: { id: 'parent', header: { cwd: '/tmp' } } },
  })
  assert.equal(seen.cwd, '/tmp')
})
