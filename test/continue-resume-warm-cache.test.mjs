// Regression: a DSH session's first Claude turn can end after Claude Code has
// already reported its session id (system init) but before any result — the CLI
// dies, or DSH aborts the step during shutdown. The observed id must still be
// persisted so the next host resumes that warm Claude session with only the
// continue tail, instead of replaying the whole history as a fresh session.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createResumeStore } from '../lib/resume-store.js'

const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (text) => ({ role: 'assistant', content: [{ type: 'text', text }] })

let importCounter = 0
async function freshDriver() {
  importCounter += 1
  return import(`../lib/index.js?continue-resume-warm-cache=${importCounter}`)
}

async function withTempHome(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-resume-warm-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  const resumeFile = join(dir, 'storages', 'claude-driver', 'resume.json')
  try {
    return await fn({ dir, resumeFile })
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
}

function persistedClaudeId(resumeFile, sessionId) {
  if (!existsSync(resumeFile)) return undefined
  const parsed = JSON.parse(readFileSync(resumeFile, 'utf8'))
  return parsed?.sessions?.[sessionId]?.claudeSessionId
}

function mount(driver, queryImpl, extra = {}) {
  let handler
  const ctx = {
    logger: { info() {}, warn() {} },
    on(event, fn) {
      if (event === 'llm/stream') handler = fn
    },
    get: () => undefined,
  }
  driver.apply(ctx, {
    provider: 'claude-code',
    checkCliOnLoad: false,
    checkCliBeforeTurn: false,
    registerCatalog: false,
    harvestOrphanedSubagents: false,
    usageStopPercent: false,
    weeklyStopPercent: false,
    usagePollMs: 0,
    pulseMs: 0,
    startupTimeoutMs: 0,
    queryImpl,
    ...extra,
  })
  return handler
}

async function runTurn(handler, options) {
  const chunks = []
  for await (const chunk of handler(
    { provider: 'claude-code', model: 'sonnet', ...options },
    () => { throw new Error('llm/stream not claimed by claude-driver') },
  )) chunks.push(chunk)
  return chunks
}

async function promptText(prompt) {
  if (typeof prompt === 'string') return prompt
  if (prompt && typeof prompt[Symbol.asyncIterator] === 'function') {
    const iterator = prompt[Symbol.asyncIterator]()
    try {
      const first = await iterator.next()
      return first.done ? '' : JSON.stringify(first.value)
    } finally {
      await iterator.return?.()
    }
  }
  return JSON.stringify(prompt ?? '')
}

function crashingQuery(calls, sessionId) {
  return ({ prompt, options }) => {
    calls.push({ prompt, options })
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: sessionId }
      yield {
        type: 'assistant',
        session_id: sessionId,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'partial answer before the crash' }],
          usage: { input_tokens: 120, output_tokens: 5 },
        },
      }
      throw new Error('fake Claude CLI killed mid-stream')
    })()
  }
}

function successfulQuery(calls, sessionId) {
  return ({ prompt, options }) => {
    const call = { prompt, options, sentPrompt: undefined }
    calls.push(call)
    return (async function* () {
      call.sentPrompt = await promptText(prompt)
      yield { type: 'system', subtype: 'init', session_id: sessionId }
      yield {
        type: 'assistant',
        session_id: sessionId,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'continued' }],
          usage: { input_tokens: 60, output_tokens: 4 },
        },
      }
      yield { type: 'result', subtype: 'success', result: 'continued', session_id: sessionId, usage: { input_tokens: 60, output_tokens: 4 } }
    })()
  }
}

test('a killed first turn persists the observed Claude id and the restarted host resumes with the continue tail only', async () => {
  await withTempHome(async ({ resumeFile }) => {
    const driver1 = await freshDriver()
    const firstCalls = []
    const handler1 = mount(driver1, crashingQuery(firstCalls, 'claude-warm-1'))
    const chunks1 = await runTurn(handler1, {
      sessionId: 's-crash',
      messages: [user('OLD-HISTORY-USER-MARKER')],
    })
    assert.equal(firstCalls.length, 1)
    assert.equal(firstCalls[0].options.resume, undefined, 'the first turn starts a fresh Claude session')
    assert.equal(chunks1.at(-1).type, 'finish')
    assert.notEqual(chunks1.at(-1).reason.kind, 'stop')

    assert.equal(
      persistedClaudeId(resumeFile, 's-crash'),
      'claude-warm-1',
      `the crashed turn must persist s-crash -> claude-warm-1 at ${resumeFile}`,
    )

    const driver2 = await freshDriver()
    assert.equal(driver2.getResumeSessions().has('s-crash'), false, 'a host restart starts with an empty in-memory resume map')
    const followupCalls = []
    const handler2 = mount(driver2, successfulQuery(followupCalls, 'claude-warm-1'))
    const chunks2 = await runTurn(handler2, {
      sessionId: 's-crash',
      messages: [
        user('OLD-HISTORY-USER-MARKER'),
        assistant('OLD-HISTORY-ASSISTANT-MARKER'),
        user('continue'),
      ],
    })
    assert.equal(followupCalls.length, 1)
    assert.equal(followupCalls[0].options.resume, 'claude-warm-1')
    const sent = followupCalls[0].sentPrompt
    assert.match(sent, /continue/)
    assert.ok(!sent.includes('OLD-HISTORY-USER-MARKER'), `old user history must not be replayed:\n${sent}`)
    assert.ok(!sent.includes('OLD-HISTORY-ASSISTANT-MARKER'), `old assistant history must not be replayed:\n${sent}`)
    assert.equal(chunks2.at(-1).reason.kind, 'stop')
  })
})

test('a caller abort after init persists the observed Claude id for a tail-only resume', async () => {
  await withTempHome(async ({ resumeFile }) => {
    const claudeId = 'claude-warm-abort-2'
    const abortController = new AbortController()
    let notifyInit
    const initObserved = new Promise((resolve) => { notifyInit = resolve })
    const firstCalls = []
    const abortingQuery = ({ prompt, options }) => {
      firstCalls.push({ prompt, options })
      return (async function* () {
        yield { type: 'system', subtype: 'init', session_id: claudeId }
        notifyInit()
        await new Promise((resolve) => {
          const driverSignal = options.abortController.signal
          if (driverSignal.aborted) resolve()
          else driverSignal.addEventListener('abort', resolve, { once: true })
        })
        throw new Error('DSH shutdown aborted the turn')
      })()
    }
    const driver1 = await freshDriver()
    const handler1 = mount(driver1, abortingQuery)
    const streamPromise = runTurn(handler1, {
      sessionId: 's-abort',
      signal: abortController.signal,
      messages: [user('ABORT-OLD-USER')],
    })
    await initObserved
    abortController.abort()
    const chunks1 = await streamPromise
    assert.equal(chunks1.at(-1).type, 'finish')
    assert.equal(
      persistedClaudeId(resumeFile, 's-abort'),
      claudeId,
      `an aborted turn must persist s-abort -> ${claudeId} at ${resumeFile}`,
    )

    const driver2 = await freshDriver()
    const followupCalls = []
    const handler2 = mount(driver2, successfulQuery(followupCalls, claudeId))
    const chunks2 = await runTurn(handler2, {
      sessionId: 's-abort',
      messages: [
        user('ABORT-OLD-USER'),
        assistant('ABORT-OLD-ASSISTANT'),
        user('continue'),
      ],
    })
    assert.equal(followupCalls.length, 1)
    assert.equal(followupCalls[0].options.resume, claudeId)
    const sent = followupCalls[0].sentPrompt
    assert.match(sent, /continue/)
    assert.ok(!sent.includes('ABORT-OLD-USER'), `old user history must not be replayed:\n${sent}`)
    assert.ok(!sent.includes('ABORT-OLD-ASSISTANT'), `old assistant history must not be replayed:\n${sent}`)
    assert.equal(chunks2.at(-1).reason.kind, 'stop')
  })
})

test('a resumed turn whose CLI reports a different session id fails closed and never overwrites the persisted id', async () => {
  await withTempHome(async ({ resumeFile }) => {
    createResumeStore({ file: resumeFile }).set('s-mismatch', {
      claudeSessionId: 'claude-established',
      provider: 'claude-code',
      cwd: process.cwd(),
      savedAt: 1_000,
    })
    const driver = await freshDriver()
    const calls = []
    const queryImpl = ({ prompt, options }) => {
      calls.push({ prompt, options })
      return (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'claude-rogue' }
        yield {
          type: 'assistant',
          session_id: 'claude-rogue',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'rogue reply' }],
            usage: { input_tokens: 5, output_tokens: 2 },
          },
        }
        yield { type: 'result', subtype: 'success', result: 'rogue reply', session_id: 'claude-rogue', usage: { input_tokens: 5, output_tokens: 2 } }
      })()
    }
    const handler = mount(driver, queryImpl)
    const chunks = await runTurn(handler, {
      sessionId: 's-mismatch',
      messages: [
        user('MISMATCH-OLD-USER'),
        assistant('MISMATCH-OLD-ASSISTANT'),
        user('MISMATCH-NEXT'),
      ],
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].options.resume, 'claude-established')
    assert.equal(chunks.at(-1).type, 'finish')
    assert.equal(chunks.at(-1).reason.kind, 'error')
    assert.match(chunks.at(-1).reason.failure.message, /session id mismatch/i)
    assert.equal(persistedClaudeId(resumeFile, 's-mismatch'), 'claude-established')
    assert.equal(driver.getResumeSessions().get('s-mismatch'), 'claude-established')
  })
})

test('a turn that fails before any session_id is observed leaves no mapping and the next turn starts fresh', async () => {
  await withTempHome(async ({ resumeFile }) => {
    const driver1 = await freshDriver()
    const firstCalls = []
    const failingQuery = ({ prompt, options }) => {
      firstCalls.push({ prompt, options })
      return (async function* () {
        throw new Error('fake Claude CLI died before init')
      })()
    }
    const handler1 = mount(driver1, failingQuery)
    const chunks1 = await runTurn(handler1, {
      sessionId: 's-no-init',
      messages: [user('NOID-OLD-USER')],
    })
    assert.equal(firstCalls.length, 1)
    assert.equal(chunks1.at(-1).type, 'finish')
    assert.notEqual(chunks1.at(-1).reason.kind, 'stop')
    assert.equal(
      persistedClaudeId(resumeFile, 's-no-init'),
      undefined,
      'no session_id was observed, so no resume mapping may be persisted',
    )

    const driver2 = await freshDriver()
    const nextCalls = []
    const handler2 = mount(driver2, successfulQuery(nextCalls, 'claude-fresh-turn'))
    const chunks2 = await runTurn(handler2, {
      sessionId: 's-no-init',
      messages: [
        user('NOID-OLD-USER'),
        assistant('NOID-OLD-ASSISTANT'),
        user('fresh next'),
      ],
    })
    assert.equal(nextCalls.length, 1)
    assert.equal(nextCalls[0].options.resume, undefined, 'no established id means the next turn starts fresh')
    const sent = nextCalls[0].sentPrompt
    assert.match(sent, /NOID-OLD-USER/)
    assert.match(sent, /NOID-OLD-ASSISTANT/)
    assert.match(sent, /fresh next/)
    assert.equal(chunks2.at(-1).reason.kind, 'stop')
    assert.equal(persistedClaudeId(resumeFile, 's-no-init'), 'claude-fresh-turn')
  })
})

test('a turn off the resume chain (resumeChain:false or an internal purpose) never persists a mapping', async () => {
  await withTempHome(async ({ resumeFile }) => {
    const offChainCalls = []
    const offChainDriver = await freshDriver()
    const offChain = mount(offChainDriver, successfulQuery(offChainCalls, 'claude-no-chain'), { resumeChain: false })
    const offChainChunks = await runTurn(offChain, {
      sessionId: 's-off-chain',
      messages: [user('no chain')],
    })
    assert.equal(offChainChunks.at(-1).reason.kind, 'stop')
    assert.equal(offChainCalls.length, 1)
    assert.equal(persistedClaudeId(resumeFile, 's-off-chain'), undefined, 'resumeChain:false must not write resume.json')

    const titleCalls = []
    const titleDriver = await freshDriver()
    const internal = mount(titleDriver, successfulQuery(titleCalls, 'claude-title'))
    const internalChunks = await runTurn(internal, {
      sessionId: 's-title',
      purpose: 'session-title',
      messages: [user('name this')],
    })
    assert.equal(internalChunks.at(-1).reason.kind, 'stop')
    assert.equal(titleCalls.length, 1)
    assert.equal(persistedClaudeId(resumeFile, 's-title'), undefined, 'an internal purpose must not write resume.json')
    assert.equal(offChainDriver.getResumeSessions().has('s-off-chain'), false)
    assert.equal(titleDriver.getResumeSessions().has('s-title'), false)
  })
})

test('an AUTH failure does not turn a fresh session into a resume chain; the post-relogin retry starts fresh', async () => {
  await withTempHome(async ({ resumeFile }) => {
    const driver = await freshDriver()
    const calls = []
    const queryImpl = ({ options }) => {
      calls.push(options)
      return (async function* () {
        yield { type: 'system', subtype: 'init', session_id: `claude-auth-${calls.length}` }
        if (calls.length === 1) {
          yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Failed to authenticate: OAuth session expired'], session_id: 'claude-auth-1' }
        } else {
          yield { type: 'result', subtype: 'success', session_id: 'claude-auth-2', result: 'welcome back', usage: { output_tokens: 1 } }
        }
      })()
    }
    const loginLog = []
    const handler = mount(driver, queryImpl, {
      loginImpl: {
        async start() { loginLog.push('start'); return { status: 'waiting', url: 'https://claude.com/cai/oauth/authorize', needsCode: true } },
        async done() { loginLog.push('done'); return { status: 'success' } },
        submit: () => ({ ok: true }),
        cancel: () => {},
        status: () => ({ status: 'idle' }),
      },
    })
    const chunks = await runTurn(handler, { sessionId: 's-auth', messages: [user('hi')] })
    assert.equal(calls.length, 2, 'original attempt + exactly one retry after relogin')
    assert.deepEqual(loginLog, ['start', 'done'])
    assert.equal(calls[0].resume, undefined)
    assert.equal(calls[1].resume, undefined, 'the retry must not resume the auth-failed attempt session')
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    assert.equal(persistedClaudeId(resumeFile, 's-auth'), 'claude-auth-2', 'only the successful retry establishes the chain')
    assert.equal(driver.getResumeSessions().get('s-auth'), 'claude-auth-2')
  })
})
