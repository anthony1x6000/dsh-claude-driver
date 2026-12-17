// A `claude-code` subagent run is a full Claude Code conversation: it consumes
// the same account-wide plan window as the main route. It must therefore (a)
// inherit Claude's native context auto-compaction, and (b) feed and obey the
// plan-window guard instead of running until the quota is gone.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { claudeUsage } from '../lib/claude-usage.js'
import { createClaudeCodeProvider } from '../lib/subagent-provider.js'
import { usageGuard } from '../lib/usage-guard.js'

const USAGE = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'

beforeEach(() => {
  usageGuard.reset()
  claudeUsage.reset()
})
afterEach(() => {
  usageGuard.reset()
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

function queryOf(frames, { seen = {}, abortAware = false } = {}) {
  return ({ options }) => {
    const generator = (async function* () {
      for (const frame of frames) {
        if (abortAware && frame?.waitForAbort === true) {
          await new Promise((resolve) => {
            if (options.abortController?.signal.aborted) return resolve()
            options.abortController?.signal.addEventListener('abort', resolve, { once: true })
          })
          return
        }
        yield frame
      }
    })()
    generator[USAGE] = async () => seen.usageReply ?? { rate_limits_available: false, rate_limits: null }
    options.abortController?.signal.addEventListener('abort', () => { seen.aborted = true })
    return generator
  }
}

test('the subagent SDK run inherits Claude\'s native context auto-compaction window', async () => {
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
    assert.equal(options[0].env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '269000')
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    else process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = saved
  }
})

test('with auto-compaction off the subagent keeps Claude\'s own window', async () => {
  const saved = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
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
    assert.equal(options[0].env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined)
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    else process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = saved
  }
})

test('a rejected rate_limit_event stops the subagent run and latches the account guard', async () => {
  const seen = {}
  const provider = createClaudeCodeProvider({
    cwd: process.cwd(),
    usageStopPercent: 95,
    queryImpl: queryOf([
      { type: 'system', subtype: 'init', session_id: 'claude-child' },
      { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', utilization: 100, resetsAt: Date.now() + 3_600_000 } },
      { type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'must not stream' }] } },
      { type: 'result', subtype: 'success', session_id: 'claude-child', result: 'done' },
    ], { seen }),
  })
  const run = await provider.start(request())
  const result = await run.result
  await run.dispose()
  assert.equal(seen.aborted, true)
  assert.equal(result.stopReason, 'error')
  assert.match(result.diagnostic ?? '', /paused|5-hour|resets/i)
  assert.equal(usageGuard.stopped(), true)
})

test('the subagent\'s own reported usage trips the account guard so the main route stops too', async () => {
  const seen = { usageReply: { rate_limits_available: true, rate_limits: { five_hour: { utilization: 96, resets_at: new Date(Date.now() + 3_600_000).toISOString() } } } }
  const provider = createClaudeCodeProvider({
    cwd: process.cwd(),
    usageStopPercent: 95,
    queryImpl: queryOf([
      { type: 'system', subtype: 'init', session_id: 'claude-child' },
      { type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'working' }], usage: { input_tokens: 10, output_tokens: 2 } } },
      { waitForAbort: true },
    ], { seen, abortAware: true }),
  })
  const run = await provider.start(request())
  const result = await run.result
  assert.equal(seen.aborted, true, 'the subagent run is aborted at the trip')
  assert.equal(usageGuard.stopped(), true)
  assert.match(result.diagnostic ?? '', /paused|resets/i)
})

test('a trip on another Claude run aborts an in-flight subagent run at once', async () => {
  const seen = {}
  let unblock
  const provider = createClaudeCodeProvider({
    cwd: process.cwd(),
    usageStopPercent: 95,
    queryImpl: queryOf([
      { type: 'system', subtype: 'init', session_id: 'claude-child' },
      { waitForAbort: true },
    ], { seen, abortAware: true }),
  })
  const run = await provider.start(request())
  const result = run.result
  // Give the provider a tick to open its query and subscribe.
  await new Promise((resolve) => setImmediate(resolve))
  usageGuard.latch({ window: 'fiveHour', percent: 96, resetsAtMs: Date.now() + 3_600_000 }, { sessionId: 'main' })
  const settled = await result
  assert.equal(seen.aborted, true)
  assert.equal(settled.stopReason, 'error')
  assert.match(settled.diagnostic ?? '', /paused|resets/i)
  unblock?.()
})
