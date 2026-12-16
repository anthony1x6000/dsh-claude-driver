// Code-level mapping of Claude's native control surfaces into DSH:
// AskUserQuestion is answered through DSH's question service, and SDK
// `active_goal` messages are mirrored into DSH's goal row without arming DSH's
// own goal-round driver. No DSH ask/goal tool has to be bridged for either.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { streamClaudeChunks } from '../lib/index.js'

const agent = { id: 'dsh-session', session: { id: 'dsh-session', append: () => ({ seq: 1 }) } }
const schema = (name) => ({ name, description: name, parameters: { type: 'object', properties: {} } })

function agentsService() {
  return {
    get: (id) => (id === agent.id ? agent : undefined),
    currentInitiator: () => agent,
  }
}

function baseCtx(extra = {}) {
  const services = { agents: agentsService(), ...extra }
  return { get: (name) => services[name], logger: { info() {}, warn() {} } }
}

function fakeQuery(captured, script = []) {
  return ({ options }) => {
    captured.push(options)
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'claude-session' }
      for (const msg of script) yield { ...msg, session_id: 'claude-session' }
      yield { type: 'result', subtype: 'success', session_id: 'claude-session', result: 'done', usage: { output_tokens: 1 } }
    })()
  }
}

async function runTurn(ctx, { tools = [], settings = {}, script = [] } = {}) {
  const captured = []
  for await (const _chunk of streamClaudeChunks(
    ctx,
    {
      provider: 'claude-code',
      model: 'sonnet',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools,
    },
    {
      resumeChain: false,
      harvestOrphanedSubagents: false,
      waitForBackgroundTasks: false,
      nativeToolCards: false,
      mirrorSubagents: false,
      queryImpl: fakeQuery(captured, script),
      ...settings,
    },
  )) {
    // drain
  }
  return captured[0]
}

test('native AskUserQuestion is answered through the DSH question card', async () => {
  const asked = []
  const ctx = baseCtx({
    userQuestions: {
      ask: async (request) => {
        asked.push(request)
        return {
          answers: [
            { id: 'claude-question-0', selected: ['A'] },
            { id: 'claude-question-1', selected: ['X', 'Y'], custom: 'Z' },
          ],
        }
      },
    },
  })
  const sdk = await runTurn(ctx, { settings: { bridgeTools: false } })
  assert.equal(typeof sdk.canUseTool, 'function', 'native mapping installs canUseTool without any DSH tool bridge')
  assert.ok(!(sdk.disallowedTools ?? []).includes('AskUserQuestion'), 'the native question tool stays offered')
  assert.equal(sdk.mcpServers, undefined, 'no DSH ask tool is bridged')

  const input = {
    questions: [
      { question: 'Which route?', header: 'Route', options: [{ label: 'A', description: 'uses A' }, { label: 'B' }], multiSelect: false },
      { question: 'Extras?', options: [{ label: 'X' }, { label: 'Y' }], multiSelect: true },
    ],
  }
  const result = await sdk.canUseTool('AskUserQuestion', input, {
    toolUseID: 'toolu_ask',
    signal: new AbortController().signal,
  })

  assert.equal(asked.length, 1)
  assert.equal(asked[0].agent, agent)
  assert.deepEqual(asked[0].questions, [
    {
      id: 'claude-question-0',
      question: 'Which route?',
      header: 'Route',
      options: [{ label: 'A', description: 'uses A' }, { label: 'B', description: 'B' }],
      multiSelect: false,
    },
    {
      id: 'claude-question-1',
      question: 'Extras?',
      header: 'Question 2',
      options: [{ label: 'X', description: 'X' }, { label: 'Y', description: 'Y' }],
      multiSelect: true,
    },
  ])
  assert.deepEqual(result, {
    behavior: 'allow',
    updatedInput: {
      ...input,
      answers: { 'Which route?': 'A', 'Extras?': 'X, Y, Z' },
    },
    toolUseID: 'toolu_ask',
  })
})

test('a failing DSH question service denies the native question instead of hanging it', async () => {
  const ctx = baseCtx({
    userQuestions: {
      ask: async () => {
        throw Object.assign(new Error('no answerer'), { code: 'NO_PROVIDER' })
      },
    },
  })
  const sdk = await runTurn(ctx, { settings: { bridgeTools: false } })
  const result = await sdk.canUseTool('AskUserQuestion', {
    questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }],
  }, { signal: new AbortController().signal })
  assert.equal(result.behavior, 'deny')
  assert.match(result.message, /DSH user question bridge error/)
})

function goalService() {
  let current
  const calls = []
  return {
    calls,
    get current() { return current },
    service: {
      get: () => current,
      create: (_agent, request) => {
        calls.push(['create', request])
        current = { id: 'goal-1', revision: 1, objective: request.objective, phase: 'active', activation: 'armed' }
        return current
      },
      disarm: () => {
        calls.push(['disarm'])
        current = { ...current, activation: 'disarmed' }
        return current
      },
      edit: (_agent, ref, request) => {
        calls.push(['edit', ref, request])
        current = { ...current, revision: current.revision + 1, objective: request.objective }
        return current
      },
      complete: (_agent, ref) => {
        calls.push(['complete', ref])
        current = { ...current, revision: current.revision + 1, phase: 'complete', activation: 'disarmed' }
        return current
      },
    },
  }
}

test('SDK active_goal messages mirror into the DSH goal without arming its round driver', async () => {
  const goals = goalService()
  const ctx = baseCtx({ goals: goals.service })
  const sdk = await runTurn(ctx, {
    settings: { bridgeTools: false },
    script: [
      { type: 'active_goal', value: { condition: 'all tests pass', iterations: 0, set_at: 1, tokens_at_start: 0 } },
      { type: 'active_goal', value: { condition: 'all tests pass', iterations: 1, last_reason: 'one failure' } },
      { type: 'active_goal', value: { condition: 'all tests pass and lint is clean', iterations: 2 } },
      { type: 'active_goal', value: null },
    ],
  })

  assert.equal(sdk.canUseTool, undefined, 'no DSH bridge was needed')
  assert.deepEqual(goals.calls, [
    ['create', { objective: 'all tests pass' }],
    ['disarm'],
    ['edit', { id: 'goal-1', revision: 1 }, { objective: 'all tests pass and lint is clean' }],
    ['complete', { id: 'goal-1', revision: 2 }],
  ])
  assert.equal(goals.current.phase, 'complete')
  assert.equal(goals.current.activation, 'disarmed')
})

test('bridged DSH goal tools own the goal row, so native goals are not mirrored', async () => {
  const goals = goalService()
  const ctx = baseCtx({
    goals: goals.service,
    tools: { execute: async () => ({ results: [], contexts: [], concluded: false }) },
  })
  const sdk = await runTurn(ctx, {
    tools: [schema('create_goal')],
    settings: { bridgeTools: 'plugins', bridgeToolNames: ['create_goal'] },
    script: [{ type: 'active_goal', value: { condition: 'all tests pass', iterations: 0 } }],
  })
  assert.ok(sdk.mcpServers?.['dsh-tools'], 'the DSH goal tool is bridged')
  assert.deepEqual(goals.calls, [], 'the DSH goal remains the sole owner')
})

test('mapNativeGoals:false turns the mirror off', async () => {
  const goals = goalService()
  const ctx = baseCtx({ goals: goals.service })
  await runTurn(ctx, {
    settings: { bridgeTools: false, mapNativeGoals: false },
    script: [{ type: 'active_goal', value: { condition: 'all tests pass', iterations: 0 } }],
  })
  assert.deepEqual(goals.calls, [])
})
