// The plan-window guard must also catch the moment the account is actually
// exhausted: the CLI pushes `rate_limit_event` frames and, once the quota is
// gone, every request fails with "You've hit your 5-hour limit". Neither used
// to reach the guard — it only sampled a completed turn's usage control reply —
// so a goal loop kept retrying for five rounds and burned the window.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { claudeUsage } from '../lib/claude-usage.js'
import { streamClaudeChunks } from '../lib/index.js'
import {
  createUsageGuard,
  FIVE_HOUR_WINDOW_MS,
  isPlanLimitError,
  parseResetFromLimitText,
  usageSnapshotFromRateLimit,
  usageGuard,
} from '../lib/usage-guard.js'

const USAGE = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'

beforeEach(() => {
  usageGuard.reset()
  claudeUsage.reset()
})
afterEach(() => {
  usageGuard.reset()
  claudeUsage.reset()
})

const opts = { provider: 'claude-code', model: 'sonnet', messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }] }
const text = (chunks) => chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')

async function drain(ctx, options, settings = {}) {
  const chunks = []
  for await (const chunk of streamClaudeChunks(ctx, options, { resumeChain: false, ...settings })) chunks.push(chunk)
  return chunks
}

function ctxFor(session = { id: 's1', append() {}, events: [] }) {
  const agent = { id: 'a', session }
  return {
    logger: { info() {}, warn() {} },
    get: (name) => (name === 'agents' ? { currentInitiator: () => agent, get: () => agent } : undefined),
    on: () => () => {},
  }
}

test('the CLI\'s own limit errors are recognized as a plan stop, not a transient failure', () => {
  assert.equal(isPlanLimitError('rate_limit', "You've hit your 5-hour limit · resets 12pm (America/Toronto)"), true)
  assert.equal(isPlanLimitError(undefined, "You've hit your weekly limit · resets Monday 9am"), true)
  assert.equal(isPlanLimitError('rate_limit', 'You have hit your usage limit'), true)
  assert.equal(isPlanLimitError('rate_limit', '429 rate limited'), false, 'a burst limit is retryable')
  assert.equal(isPlanLimitError('server_error', 'overloaded'), false)
})

test('the reset instant is parsed from the CLI text, in the named zone', () => {
  const now = Date.parse('2026-12-12T15:00:00Z') // 10:00 in Toronto
  const reset = parseResetFromLimitText("You've hit your 5-hour limit · resets 12pm (America/Toronto)", now)
  // 12:00 EST on 2026-12-12 is 17:00Z.
  assert.equal(new Date(reset).toISOString(), '2026-12-12T17:00:00.000Z')
})

test('a reset earlier today means the next occurrence, and an unparseable reset falls back to one full window', () => {
  const now = Date.parse('2026-12-12T22:00:00Z') // 17:00 in Toronto
  const reset = parseResetFromLimitText("You've hit your 5-hour limit · resets 12pm (America/Toronto)", now)
  assert.equal(new Date(reset).toISOString(), '2026-12-13T17:00:00.000Z', 'tomorrow, not the past')
  assert.equal(parseResetFromLimitText('limit reached', now), now + FIVE_HOUR_WINDOW_MS)
})

test('a rate_limit_event becomes a plan-usage snapshot the guard can read', () => {
  const resetsAt = Date.now() + 3_600_000
  assert.deepEqual(usageSnapshotFromRateLimit({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 81, resetsAt }), {
    ok: true,
    windows: { fiveHour: { percent: 81, resetsAt: new Date(resetsAt).toISOString() } },
  })
  assert.equal(usageSnapshotFromRateLimit({ status: 'rejected', rateLimitType: 'seven_day', utilization: 100, resetsAt }).windows.weekly.percent, 100)
  assert.equal(usageSnapshotFromRateLimit(undefined).ok, false)
})

test('the guard can be latched from a hard rejection and notifies every in-flight run once', () => {
  let now = 1_000_000
  const guard = createUsageGuard({ now: () => now })
  const seen = []
  const off = guard.onStop((state) => seen.push(state))
  assert.equal(guard.latch({ window: 'fiveHour', percent: 100, resetsAtMs: now + 3_600_000, resetsAt: new Date(now + 3_600_000).toISOString() }, { sessionId: 's1' }), true)
  assert.equal(guard.stopped(), true)
  assert.equal(seen.length, 1, 'the first trip notifies once')
  assert.equal(guard.latch({ window: 'fiveHour', percent: 100, resetsAtMs: now + 3_600_000 }, { sessionId: 's2' }), false, 'a latch never trips twice')
  assert.equal(seen.length, 1)
  off()
  now += 3_600_001
  assert.equal(guard.stopped(), false, 'the latch expires with the window')
})

test('a new in-flight run is stopped immediately when the latch is already set', () => {
  const guard = createUsageGuard({ now: () => 1_000_000 })
  guard.latch({ window: 'fiveHour', percent: 100, resetsAtMs: 2_000_000 }, { sessionId: 's1' })
  let called = 0
  guard.onStop(() => { called += 1 })
  return new Promise((resolve) => setImmediate(() => {
    assert.equal(called, 1)
    resolve()
  }))
})

// --- turn integration -------------------------------------------------------

function limitQuery(seen = {}) {
  return ({ options }) => {
    const generator = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'claude-1' }
      yield {
        type: 'assistant',
        parent_tool_use_id: null,
        session_id: 'claude-1',
        error: 'rate_limit',
        message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 12pm (America/Toronto)" }] },
      }
      yield { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'claude-1', result: "You've hit your 5-hour limit" }
    })()
    generator[USAGE] = async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 92, resets_at: new Date(Date.now() + 3_600_000).toISOString() } } })
    options.abortController?.signal.addEventListener('abort', () => { seen.aborted = true })
    return generator
  }
}

test('a 5-hour limit error ends the turn as a graceful stop and refuses the next turn', async () => {
  const session = { id: 's1', events: [], append(type, data, extra) { this.events.push({ type, data, ...extra }) } }
  const chunks = await drain(ctxFor(session), opts, { queryImpl: limitQuery(), usageStopPercent: 95 })
  const prose = text(chunks)
  assert.match(prose, /5-hour/)
  assert.match(prose, /paused|resets/i)
  assert.equal(chunks.at(-1).reason.kind, 'stop', 'a quota stop is not a retryable error')
  assert.equal(usageGuard.stopped(), true)

  let called = false
  const refused = await drain(ctxFor(session), opts, { queryImpl: () => { called = true }, usageStopPercent: 95 })
  assert.equal(called, false, 'the next turn never reaches the SDK')
  assert.match(text(refused), /paused|resets/i)
  assert.equal(refused.at(-1).reason.kind, 'stop')
  usageGuard.reset()
})

test('a rejected rate_limit_event stops the run without waiting for a result', async () => {
  const seen = {}
  const resetsAt = new Date(Date.now() + 5 * 3_600_000).toISOString()
  const queryImpl = ({ options }) => {
    const generator = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'claude-1' }
      yield { type: 'assistant', parent_tool_use_id: null, session_id: 'claude-1', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }], usage: { input_tokens: 10, output_tokens: 2 } } }
      yield { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', utilization: 100, resetsAt: Date.parse(resetsAt) } }
      yield { type: 'assistant', parent_tool_use_id: null, session_id: 'claude-1', message: { role: 'assistant', content: [{ type: 'text', text: 'must not stream' }] } }
      yield { type: 'result', subtype: 'success', session_id: 'claude-1', result: 'done' }
    })()
    generator[USAGE] = async () => ({ rate_limits_available: false, rate_limits: null })
    options.abortController?.signal.addEventListener('abort', () => { seen.aborted = true })
    return generator
  }
  const chunks = await drain(ctxFor(), opts, { queryImpl, usageStopPercent: 95 })
  assert.equal(seen.aborted, true)
  assert.doesNotMatch(text(chunks), /must not stream/)
  assert.match(text(chunks), /100%|resets|paused/i)
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(usageGuard.stopped(), true)
  assert.equal(usageGuard.state().percent, 100)
  usageGuard.reset()
})

test('an allowed_warning below the threshold keeps the turn running', async () => {
  const resetsAt = Date.now() + 3_600_000
  const queryImpl = ({ options }) => {
    const generator = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'claude-1' }
      yield { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 40, resetsAt } }
      yield { type: 'assistant', parent_tool_use_id: null, session_id: 'claude-1', message: { role: 'assistant', content: [{ type: 'text', text: 'still working' }], usage: { input_tokens: 10, output_tokens: 2 } } }
      yield { type: 'result', subtype: 'success', session_id: 'claude-1', result: 'done' }
    })()
    generator[USAGE] = async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 40, resets_at: new Date(resetsAt).toISOString() } } })
    return generator
  }
  const chunks = await drain(ctxFor(), opts, { queryImpl, usageStopPercent: 95 })
  assert.match(text(chunks), /still working/)
  assert.equal(chunks.at(-1).reason.kind, 'stop', 'a normal completion')
  assert.equal(usageGuard.stopped(), false)
})
