// A `claude-code` subagent run refreshes the shared `claudeUsage` store while
// its query is open, without enforcing a usage stop or auto-compaction inside
// the driver.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { claudeUsage } from '../lib/claude-usage.js'
import { buildSdkOptions } from '../lib/index.js'
import { createClaudeCodeProvider } from '../lib/subagent-provider.js'

const USAGE = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'

beforeEach(() => {
  claudeUsage.reset()
})
afterEach(() => {
  claudeUsage.reset()
})

const request = () => ({
  label: 'child',
  prompt: [{ type: 'text', text: 'do the task' }],
  parent: { session: { header: { cwd: process.cwd() } } },
  signal: new AbortController().signal,
})

test('the provider advertises the DSH 0.3 start capabilities it does not support', () => {
  const provider = createClaudeCodeProvider({ cwd: process.cwd() })
  assert.deepEqual(provider.capabilities, {
    agentOptions: false,
    agentPreset: false,
    outputSchema: false,
    depthLimit: false,
  })
})

function queryOf(frames, { seen = {} } = {}) {
  return ({ options }) => {
    const generator = (async function* () {
      for (const frame of frames) yield frame
    })()
    generator[USAGE] = async () => seen.usageReply ?? { rate_limits_available: false, rate_limits: null }
    options.abortController?.signal.addEventListener('abort', () => { seen.aborted = true })
    return generator
  }
}

test('the subagent ignores the removed compactAtTokens setting', async () => {
  const saved = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  const options = []
  try {
    const provider = createClaudeCodeProvider({
      cwd: process.cwd(),
      compactAtTokens: 256_000,
      queryImpl: ({ options: sdkOptions }) => {
        options.push(sdkOptions)
        return (async function* () {
          yield { type: 'result', subtype: 'success', session_id: 'claude-child', result: 'ok' }
        })()
      },
    })
    const run = await provider.start(request())
    await run.result
    await run.dispose()
    assert.equal(options[0].env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined)
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    else process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = saved
  }
})

test('the subagent keeps a host CLAUDE_CODE_AUTO_COMPACT_WINDOW unchanged', async () => {
  const saved = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '500000'
  const options = []
  try {
    const provider = createClaudeCodeProvider({
      cwd: process.cwd(),
      compactAtTokens: 0,
      queryImpl: ({ options: sdkOptions }) => {
        options.push(sdkOptions)
        return (async function* () {
          yield { type: 'result', subtype: 'success', session_id: 'claude-child', result: 'ok' }
        })()
      },
    })
    const run = await provider.start(request())
    await run.result
    assert.equal(options[0].env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '500000')
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    else process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = saved
  }
})

test('the main route no longer translates compactAtTokens into an auto-compaction window', () => {
  const saved = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  try {
    const sdk = buildSdkOptions(
      { get: () => undefined, logger: { info() {}, warn() {} } },
      { provider: 'claude-code', model: 'sonnet', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      { model: 'sonnet', effort: 'medium', compactAtTokens: 256_000 },
      { controller: new AbortController(), model: 'sonnet' },
    )
    assert.equal(sdk.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined)
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    else process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = saved
  }
})

test('the main route passes dsh-autocompact tokenThreshold as CLAUDE_CODE_AUTO_COMPACT_WINDOW', () => {
  const saved = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  const seenRoutes = []
  const ctx = {
    get: (name) => (name === 'autocompact'
      ? {
          tokenThreshold: (route) => {
            seenRoutes.push(route)
            return route.model === 'tiny' ? 50_000 : 286_000
          },
        }
      : undefined),
    logger: { info() {}, warn() {} },
  }
  try {
    const sdk = buildSdkOptions(
      ctx,
      { provider: 'claude-code', model: 'opus', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      { provider: 'claude-code', model: 'sonnet', effort: 'medium' },
      { controller: new AbortController(), model: 'claude-opus-5-6' },
    )
    assert.deepEqual(seenRoutes[0], { provider: 'claude-code', model: 'opus' })
    assert.equal(sdk.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '299000')

    const clamped = buildSdkOptions(
      ctx,
      { provider: 'claude-code', model: 'tiny', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      { provider: 'claude-code', model: 'sonnet', effort: 'medium' },
      { controller: new AbortController(), model: 'tiny' },
    )
    assert.equal(clamped.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '100000')

    const noResume = buildSdkOptions(
      ctx,
      { provider: 'claude-code', model: 'opus', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      { provider: 'claude-code', model: 'sonnet', effort: 'medium', resumeChain: false },
      { controller: new AbortController(), model: 'opus' },
    )
    assert.equal(noResume.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined)

    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '500000'
    const hostWins = buildSdkOptions(
      ctx,
      { provider: 'claude-code', model: 'opus', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      { provider: 'claude-code', model: 'sonnet', effort: 'medium' },
      { controller: new AbortController(), model: 'opus' },
    )
    assert.equal(hostWins.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '500000')
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    else process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = saved
  }
})

test('the subagent passes dsh-autocompact tokenThreshold as CLAUDE_CODE_AUTO_COMPACT_WINDOW', async () => {
  const saved = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  const seenRoutes = []
  const options = []
  const ctx = {
    get: (name) => (name === 'autocompact'
      ? {
          tokenThreshold: (route) => {
            seenRoutes.push(route)
            return 286_000
          },
        }
      : undefined),
  }
  try {
    const provider = createClaudeCodeProvider({
      cwd: process.cwd(),
      provider: 'claude-code',
      model: 'opus',
      queryImpl: ({ options: sdkOptions }) => {
        options.push(sdkOptions)
        return (async function* () {
          yield { type: 'result', subtype: 'success', session_id: 'claude-child', result: 'ok' }
        })()
      },
    }, ctx)
    const run = await provider.start(request())
    await run.result
    await run.dispose()
    assert.deepEqual(seenRoutes[0], { provider: 'claude-code', model: 'opus' })
    assert.equal(options[0].env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '299000')
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    else process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = saved
  }
})

test('the subagent samples plan usage into claudeUsage without aborting at high utilization', async () => {
  const seen = { usageReply: { rate_limits_available: true, rate_limits: { five_hour: { utilization: 96, resets_at: new Date(Date.now() + 3_600_000).toISOString() } } } }
  const provider = createClaudeCodeProvider({
    cwd: process.cwd(),
    queryImpl: queryOf([
      { type: 'system', subtype: 'init', session_id: 'claude-child' },
      { type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'working' }], usage: { input_tokens: 10, output_tokens: 2 } } },
      { type: 'result', subtype: 'success', session_id: 'claude-child', result: 'done' },
    ], { seen }),
  })
  const run = await provider.start(request())
  const result = await run.result
  assert.equal(seen.aborted, undefined)
  await run.dispose()
  assert.equal(result.stopReason, 'completed')
  assert.equal(claudeUsage.get().ok, true)
  assert.equal(claudeUsage.get().windows.fiveHour.percent, 96)
})
