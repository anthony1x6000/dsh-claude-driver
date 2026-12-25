// Two-way code-level goal routing between DSH and Claude Code:
// - A DSH goal round becomes one native `/goal <condition>` prompt.
// - DSH goal edits/clear/pause become native `/goal` controls.
// - Claude's active_goal messages keep mirroring into the DSH goal row.
// The native routing only runs while the DSH goal tools are not bridged.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  apply,
  dshGoalToolsBridged,
  getResumeSessions,
  planPrompt,
  runNativeGoalControl,
  streamClaudeChunks,
} from '../lib/index.js'
import {
  MAX_NATIVE_GOAL_CHARS,
  createNativeGoalChangeHandler,
  hasDirectHumanPrompt,
  hasGoalRoundPrompt,
  isMirroringNativeGoal,
  mirrorNativeGoal,
  nativeGoalControlMessage,
  nativeGoalRoundPlan,
} from '../lib/native-mapping.js'

const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const humanPrompt = (text) => ({ ...user(text), source: { kind: 'user' } })
const schema = (name) => ({ name, description: name, parameters: { type: 'object', properties: {} } })
const goalRound = (source = {}) => ({
  role: 'user',
  content: [{ type: 'text', text: '<goal_round>\nObjective: "all tests pass"\n</goal_round>' }],
  source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 1, ...source },
})
const assistant = (text) => ({ role: 'assistant', content: [{ type: 'text', text }] })
const activeGoal = (overrides = {}) => ({
  id: 'goal-1',
  revision: 1,
  objective: 'all tests pass',
  phase: 'active',
  activation: 'armed',
  maxGoalRounds: 256,
  roundsStarted: 0,
  ...overrides,
})

function makeAgent(sessionId = 'dsh-goal-session', overrides = {}) {
  const session = {
    id: sessionId,
    header: { cwd: '/workspace' },
    append: () => ({ seq: 1 }),
  }
  return {
    id: sessionId,
    session,
    status: 'idle',
    model: { current: () => ({ provider: 'claude-code', model: 'sonnet' }) },
    whenIdle: async () => {},
    ...overrides,
  }
}

function agentsService(agent) {
  return {
    get: (id) => (id === agent.id ? agent : undefined),
    currentInitiator: () => agent,
  }
}

function goalService(initial, { onCall } = {}) {
  let current = initial
  const calls = []
  const record = (entry) => {
    calls.push(entry)
    onCall?.(entry)
  }
  return {
    calls,
    get current() { return current },
    service: {
      get: () => current,
      create: (_agent, request) => {
        record(['create', request])
        current = { ...activeGoal(), id: 'goal-new', objective: request.objective }
        return current
      },
      disarm: () => {
        record(['disarm'])
        if (current !== undefined) current = { ...current, activation: 'disarmed' }
        return current
      },
      edit: (_agent, ref, request) => {
        record(['edit', ref, request])
        current = { ...current, revision: ref.revision + 1, objective: request.objective }
        return current
      },
      complete: (_agent, ref) => {
        record(['complete', ref])
        current = { ...current, revision: ref.revision + 1, phase: 'complete', activation: 'disarmed' }
        return current
      },
      resume: (_agent, ref) => {
        record(['resume', ref])
        current = { ...current, revision: ref.revision + 1, phase: 'active', activation: 'armed' }
        return current
      },
      pause: (_agent, ref) => {
        record(['pause', ref])
        current = { ...current, revision: ref.revision + 1, phase: 'paused', activation: 'disarmed' }
        return current
      },
      clear: (_agent, ref) => {
        record(['clear', ref])
        current = undefined
        return { id: ref.id, revision: ref.revision + 1 }
      },
    },
  }
}

function ctxFor(agent, extra = {}) {
  const services = { agents: agentsService(agent), ...extra }
  return {
    get: (name) => services[name],
    logger: { info() {}, warn() {} },
  }
}

function deferred() {
  let resolve
  const promise = new Promise((complete) => { resolve = complete })
  return { promise, resolve }
}

function fakeQuery(captured, script = []) {
  return ({ prompt, options }) => {
    captured.push({ prompt, options })
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'claude-goal-session' }
      for (const msg of script) yield { ...msg, session_id: 'claude-goal-session' }
      yield { type: 'result', subtype: 'success', session_id: 'claude-goal-session', result: 'done', usage: { output_tokens: 1 } }
    })()
  }
}

async function runTurn(ctx, options, settings) {
  const captured = []
  const chunks = []
  for await (const chunk of streamClaudeChunks(ctx, options, {
    bridgeTools: false,
    waitForBackgroundTasks: false,
    nativeToolCards: false,
    mirrorSubagents: false,
    harvestOrphanedSubagents: false,
    resumeChain: false,
    queryImpl: fakeQuery(captured, settings.script ?? []),
    ...settings,
  })) {
    chunks.push(chunk)
  }
  return { captured, chunks }
}

test('a DSH goal round is sent as one native /goal prompt and disarms the local round driver', async () => {
  const agent = makeAgent('dsh-goal-round')
  const goals = goalService(activeGoal({ activation: 'armed' }))
  const ctx = ctxFor(agent, { goals: goals.service })
  const options = {
    provider: 'claude-code',
    model: 'sonnet',
    sessionId: agent.session.id,
    messages: [goalRound()],
    tools: [],
  }
  const { captured } = await runTurn(ctx, options, {
    script: [
      { type: 'active_goal', value: { condition: 'all tests pass', iterations: 0, set_at: 1, tokens_at_start: 0 } },
      { type: 'active_goal', value: null },
    ],
  })

  assert.equal(captured.length, 1)
  assert.equal(captured[0].prompt, '/goal all tests pass')
  assert.ok(!String(captured[0].prompt).includes('<goal_round>'), 'the Claude model never sees DSH goal-round instructions')
  assert.deepEqual(goals.calls[0], ['disarm'], 'the DSH goal-round driver is stopped before it can send a second prompt')
  assert.deepEqual(goals.calls.at(-1), ['complete', { id: 'goal-1', revision: 1 }], 'native completion still mirrors back')
})

test('a goal round with earlier history falls back to bridged DSH goal tools instead of losing its goal', async () => {
  const agent = makeAgent('dsh-goal-fallback')
  const goals = goalService(activeGoal())
  const ctx = ctxFor(agent, {
    goals: goals.service,
    tools: { execute: async () => ({ results: [], additionalContexts: [], concluded: false }) },
  })
  const options = {
    provider: 'claude-code',
    model: 'sonnet',
    sessionId: agent.session.id,
    messages: [user('earlier'), assistant('ok'), goalRound()],
    tools: [schema('create_goal'), schema('get_goal'), schema('update_goal')],
  }
  const { captured } = await runTurn(ctx, options, { bridgeTools: 'plugins' })
  assert.equal(captured.length, 1)
  assert.match(String(captured[0].prompt), /<goal_round>/, 'the local round prompt keeps the earlier history')
  assert.ok(captured[0].options.mcpServers?.['dsh-tools'], 'the fallback round bridges the DSH goal tools it needs')
  assert.deepEqual(goals.calls, [], 'no native conversion or disarm happens on the fallback')
})

test('hasGoalRoundPrompt only recognizes a trailing positive round', () => {
  assert.equal(hasGoalRoundPrompt({ messages: [goalRound()] }), true)
  assert.equal(hasGoalRoundPrompt({ messages: [goalRound(), user('next')] }), false)
  assert.equal(hasGoalRoundPrompt({ messages: [goalRound({ round: 0 })] }), false)
  assert.equal(hasGoalRoundPrompt({ messages: [assistant('done')] }), false)
})

test('hasDirectHumanPrompt recognizes a trailing human message only', () => {
  assert.equal(hasDirectHumanPrompt({ messages: [humanPrompt('Set a goal')] }), true)
  assert.equal(hasDirectHumanPrompt({ messages: [goalRound()] }), false)
  assert.equal(hasDirectHumanPrompt({ messages: [humanPrompt('Set a goal'), assistant('ok')] }), false)
  assert.equal(hasDirectHumanPrompt({ messages: [user('no source')] }), false)
})

test('a direct human turn bridges the DSH goal tools so "set a goal" can create one', async () => {
  const agent = makeAgent('dsh-goal-human')
  const goals = goalService(undefined)
  const ctx = ctxFor(agent, {
    goals: goals.service,
    tools: { execute: async () => ({ results: [], additionalContexts: [], concluded: false }) },
  })
  const options = {
    provider: 'claude-code',
    model: 'sonnet',
    sessionId: agent.session.id,
    messages: [humanPrompt('Set a goal in this session as well')],
    tools: [schema('create_goal'), schema('get_goal'), schema('update_goal')],
  }
  const { captured } = await runTurn(ctx, options, { bridgeTools: 'plugins' })
  assert.equal(captured.length, 1)
  assert.ok(captured[0].options.mcpServers?.['dsh-tools'], 'the human turn bridges create_goal so Claude can call it')
  assert.ok(!String(captured[0].prompt).startsWith('/goal'), 'no native /goal control is sent on a bridged human turn')
})

test('a direct human turn with no goal tools offered stays unbridged', async () => {
  const agent = makeAgent('dsh-plain-human')
  const ctx = ctxFor(agent, { goals: goalService(undefined).service })
  const options = {
    provider: 'claude-code',
    model: 'sonnet',
    sessionId: agent.session.id,
    messages: [humanPrompt('hello')],
    tools: [],
  }
  const { captured } = await runTurn(ctx, options, { bridgeTools: 'plugins' })
  assert.equal(captured.length, 1)
  assert.equal(captured[0].options.mcpServers?.['dsh-tools'], undefined)
})

test('a convertibility probe does not disarm the DSH goal', () => {
  const agent = makeAgent('dsh-goal-probe')
  const goals = goalService(activeGoal())
  const ctx = ctxFor(agent, { goals: goals.service })
  const options = { sessionId: agent.session.id, messages: [goalRound()] }
  const basePlan = planPrompt(options, { resumeChain: false }, new Map())
  const plan = nativeGoalRoundPlan(ctx, {
    options,
    basePlan,
    sessionId: agent.session.id,
    bridge: null,
    settings: { mapNativeGoals: true },
    internal: false,
    disarm: false,
  })
  assert.equal(plan.prompt, '/goal all tests pass')
  assert.deepEqual(goals.calls, [], 'probing must leave the local round driver armed')
})

test('nativeGoalRoundPlan converts only a single goal-round message, fresh or resumed', () => {
  for (const [mode, messages] of [
    ['fresh', [goalRound()]],
    ['resume', [user('earlier'), assistant('ok'), goalRound()]],
  ]) {
    const agent = makeAgent(`dsh-plan-${mode}`)
    const goals = goalService(activeGoal())
    const ctx = ctxFor(agent, { goals: goals.service })
    const options = { sessionId: agent.session.id, messages }
    const basePlan = planPrompt(options, { resumeChain: false }, mode === 'resume' ? new Map([[agent.session.id, 'claude-old']]) : new Map())
    assert.equal(basePlan.mode, mode)
    const plan = nativeGoalRoundPlan(ctx, {
      options,
      basePlan,
      sessionId: agent.session.id,
      bridge: null,
      settings: { provider: 'claude-code', mapNativeGoals: true },
      internal: false,
    })
    assert.equal(plan.prompt, '/goal all tests pass')
    assert.deepEqual(plan.segments, ['/goal all tests pass'])
    assert.equal(plan.mode, basePlan.mode, 'routing only replaces the prompt')
  }
})

test('nativeGoalRoundPlan leaves every non-single-round shape untouched', () => {
  const cases = [
    { name: 'fresh history before the round', mode: 'fresh', messages: [user('earlier'), assistant('ok'), goalRound()] },
    { name: 'resume with a steering tail before the round', mode: 'resume', messages: [user('earlier'), assistant('ok'), user('steer'), goalRound()] },
  ]
  for (const entry of cases) {
    const agent = makeAgent(`dsh-shape-${entry.mode}`)
    const goals = goalService(activeGoal())
    const ctx = ctxFor(agent, { goals: goals.service })
    const options = { sessionId: agent.session.id, messages: entry.messages }
    const basePlan = planPrompt(options, { resumeChain: false }, entry.mode === 'resume' ? new Map([[agent.session.id, 'claude-old']]) : new Map())
    const plan = nativeGoalRoundPlan(ctx, {
      options,
      basePlan,
      sessionId: agent.session.id,
      bridge: null,
      settings: { mapNativeGoals: true },
      internal: false,
    })
    assert.equal(plan, basePlan, entry.name)
    assert.deepEqual(goals.calls, [], `${entry.name} must not disarm the goal`)
  }
})

test('nativeGoalRoundPlan refuses unsafe conversions and leaves the DSH goal armed', () => {
  const make = (overrides = {}, source = {}, bridge = null, settings = {}) => {
    const agent = makeAgent(`dsh-refuse-${Math.random()}`)
    const goals = goalService(activeGoal(overrides))
    const ctx = ctxFor(agent, { goals: goals.service })
    const options = { sessionId: agent.session.id, messages: [goalRound(source)] }
    const basePlan = planPrompt(options, { resumeChain: false }, new Map())
    return {
      goals,
      plan: nativeGoalRoundPlan(ctx, {
        options,
        basePlan,
        sessionId: agent.session.id,
        bridge,
        settings: { mapNativeGoals: true, ...settings },
        internal: false,
      }),
      basePlan,
    }
  }
  for (const entry of [
    { name: 'bridged create_goal', ...make({}, {}, { bridgedNames: new Set(['create_goal']) }) },
    { name: 'bridged update_goal', ...make({}, {}, { bridgedNames: new Set(['update_goal']) }) },
    { name: 'mapping disabled', ...make({}, {}, null, { mapNativeGoals: false }) },
    { name: 'paused goal', ...make({ phase: 'paused' }) },
    { name: 'mismatched revision', ...make({}, { revision: 9 }) },
    { name: 'goal round zero', ...make({}, { round: 0 }) },
    { name: 'objective over 4000 chars', ...make({ objective: 'x'.repeat(MAX_NATIVE_GOAL_CHARS + 1) }) },
  ]) {
    assert.equal(entry.plan, entry.basePlan, entry.name)
    assert.deepEqual(entry.goals.calls, [], `${entry.name} must not disarm the goal`)
  }

  const internalAgent = makeAgent('dsh-refuse-internal')
  const internalGoals = goalService(activeGoal())
  const internalOptions = { sessionId: internalAgent.session.id, messages: [goalRound()], purpose: 'compaction' }
  const internalPlan = planPrompt(internalOptions, { resumeChain: false }, new Map())
  const result = nativeGoalRoundPlan(ctxFor(internalAgent, { goals: internalGoals.service }), {
    options: internalOptions,
    basePlan: internalPlan,
    sessionId: internalAgent.session.id,
    bridge: null,
    settings: { mapNativeGoals: true },
    internal: true,
  })
  assert.equal(result, internalPlan)
  assert.deepEqual(internalGoals.calls, [])
})

test('a 4000-character objective still converts to a native goal', () => {
  const agent = makeAgent('dsh-goal-boundary')
  const objective = 'x'.repeat(MAX_NATIVE_GOAL_CHARS)
  const goals = goalService(activeGoal({ objective }))
  const ctx = ctxFor(agent, { goals: goals.service })
  const options = { sessionId: agent.session.id, messages: [goalRound()] }
  const basePlan = planPrompt(options, { resumeChain: false }, new Map())
  const plan = nativeGoalRoundPlan(ctx, {
    options,
    basePlan,
    sessionId: agent.session.id,
    bridge: null,
    settings: { mapNativeGoals: true },
    internal: false,
  })
  assert.equal(plan.prompt, `/goal ${objective}`)
})

test('dshGoalToolsBridged follows the effective bridge selection', () => {
  assert.equal(dshGoalToolsBridged({}), true, 'generic bridgeTools bridges the goal tools')
  assert.equal(dshGoalToolsBridged({ bridgeTools: false }), false)
  assert.equal(dshGoalToolsBridged({ bridgeTools: 'plugins' }), false, 'goal tools are DSH core tools, so plugins-only leaves them native')
  assert.equal(dshGoalToolsBridged({ bridgeTools: 'plugins', bridgeToolNames: ['create_goal'] }), true)
  assert.equal(dshGoalToolsBridged({ bridgeTools: 'plugins', bridgeToolNames: ['update_goal'] }), true)
  assert.equal(dshGoalToolsBridged({ bridgeTools: 'plugins', bridgeToolNames: ['get_goal'] }), false, 'read-only goal exposure does not own the goal')
  assert.equal(dshGoalToolsBridged({ bridgeTools: 'plugins', coreTools: ['get_goal'] }), true, 'a narrowed core list bridges create/update')
})

test('mirrorNativeGoal wraps DSH mutations with the mirror guard', () => {
  let observed
  const goals = goalService(activeGoal(), { onCall: () => { observed = isMirroringNativeGoal() } })
  const agent = makeAgent('dsh-mirror-guard')
  mirrorNativeGoal(ctxFor(agent, { goals: goals.service }), { sessionId: agent.session.id, value: { condition: 'changed' } })
  assert.equal(observed, true, 'goal listeners must see mirror-originated changes as mirroring')
  assert.equal(isMirroringNativeGoal(), false, 'the guard is released afterwards')
})

test('mirrorNativeGoal does not complete a DSH goal the user paused', () => {
  const goals = goalService(activeGoal({ phase: 'paused', activation: 'disarmed' }))
  const agent = makeAgent('dsh-mirror-paused')
  const changed = mirrorNativeGoal(ctxFor(agent, { goals: goals.service }), { sessionId: agent.session.id, value: null })
  assert.equal(changed, false)
  assert.deepEqual(goals.calls, [])
  assert.equal(goals.current.phase, 'paused')
})

test('nativeGoalControlMessage is a plain streamed user message whose slash command is dispatched', () => {
  const message = nativeGoalControlMessage('/goal clear')
  assert.deepEqual(message, {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: '/goal clear' }] },
    parent_tool_use_id: null,
    priority: 'next',
  })
  assert.ok(!('client_composed' in message), 'client_composed would disable slash dispatch')
})

function handlerHarness({ goal = activeGoal(), push: acceptPush = false, mirroring = false, enabled = true, claude = true } = {}) {
  const agent = makeAgent('dsh-handler')
  const goals = goalService(goal)
  const pushes = []
  const schedules = []
  const handler = createNativeGoalChangeHandler({
    ctx: { get: (name) => (name === 'goals' ? goals.service : undefined), logger: { info() {}, warn() {} } },
    settings: { provider: 'claude-code', mapNativeGoals: enabled },
    isClaudeAgent: () => claude,
    pushControl: (target, prompt) => {
      if (acceptPush) pushes.push([target, prompt])
      return acceptPush
    },
    scheduleControl: (target, prompt, isCurrent) => schedules.push({ target, prompt, isCurrent }),
    isMirroring: () => mirroring,
  })
  return { agent, goals, pushes, schedules, handler }
}

test('edit routes to Claude while a query is running, and disarms any local round', () => {
  const harness = handlerHarness({ goal: activeGoal({ activation: 'armed' }), push: true })
  harness.handler({
    agent: harness.agent,
    change: { operation: 'edit', ref: { id: 'goal-1', revision: 2 }, goal: activeGoal({ revision: 2, objective: 'ship the fix' }) },
  })
  assert.deepEqual(harness.pushes, [[harness.agent, '/goal ship the fix']])
  assert.deepEqual(harness.schedules, [])
  assert.deepEqual(harness.goals.calls, [['disarm']])
})

test('an idle active edit re-arms the DSH goal so the round driver can forward it', () => {
  const harness = handlerHarness({ goal: activeGoal({ activation: 'disarmed' }), push: false })
  harness.handler({
    agent: harness.agent,
    change: { operation: 'edit', ref: { id: 'goal-1', revision: 2 }, goal: activeGoal({ revision: 2, objective: 'ship the fix' }) },
  })
  assert.deepEqual(harness.pushes, [])
  assert.deepEqual(harness.schedules, [])
  assert.deepEqual(harness.goals.calls, [['resume', { id: 'goal-1', revision: 1 }]])
})

test('editing a paused or complete goal never starts a Claude goal', () => {
  for (const phase of ['paused', 'complete']) {
    const harness = handlerHarness({ goal: activeGoal({ phase }), push: true })
    harness.handler({
      agent: harness.agent,
      change: { operation: 'edit', ref: { id: 'goal-1', revision: 2 }, goal: activeGoal({ revision: 2, phase, objective: 'ship the fix' }) },
    })
    assert.deepEqual(harness.pushes, [], `${phase}: no native prompt`)
    assert.deepEqual(harness.schedules, [], `${phase}: no native control`)
    assert.deepEqual(harness.goals.calls, [], `${phase}: no local mutation`)
  }
})

test('clear pushes to the live query or schedules an idle native control', () => {
  const live = handlerHarness({ push: true })
  live.handler({ agent: live.agent, change: { operation: 'clear', ref: { id: 'goal-1', revision: 2 } } })
  assert.deepEqual(live.pushes, [[live.agent, '/goal clear']])
  assert.deepEqual(live.schedules, [])

  const idle = handlerHarness({ push: false })
  idle.handler({ agent: idle.agent, change: { operation: 'clear', ref: { id: 'goal-1', revision: 2 } } })
  assert.deepEqual(idle.pushes, [])
  assert.equal(idle.schedules.length, 1)
  assert.equal(idle.schedules[0].prompt, '/goal clear')
  assert.equal(typeof idle.schedules[0].isCurrent, 'function')
})

test('pause schedules an idle native clear instead of racing the goal driver cancel', () => {
  const harness = handlerHarness({ push: true })
  harness.handler({ agent: harness.agent, change: { operation: 'pause', ref: { id: 'goal-1', revision: 2 } } })
  assert.deepEqual(harness.pushes, [])
  assert.equal(harness.schedules.length, 1)
  assert.equal(harness.schedules[0].prompt, '/goal clear')
})

test('a goal created on an idle agent stays armed so its first round starts without pressing play', () => {
  const harness = handlerHarness({ goal: activeGoal({ activation: 'armed' }), push: false })
  harness.handler({
    agent: harness.agent,
    change: { operation: 'create', ref: { id: 'goal-2', revision: 1 }, goal: activeGoal({ id: 'goal-2', objective: 'new work', activation: 'armed' }) },
  })
  assert.deepEqual(harness.schedules, [], 'no hidden control query: its output never reaches the DSH session')
  assert.deepEqual(harness.goals.calls, [], "DSH's round driver only starts a round for an armed goal")
})

test('a goal created while a Claude query is live is pushed to it and disarmed', () => {
  const harness = handlerHarness({ goal: activeGoal({ activation: 'armed' }), push: true })
  harness.handler({
    agent: harness.agent,
    change: { operation: 'create', ref: { id: 'goal-2', revision: 1 }, goal: activeGoal({ id: 'goal-2', objective: 'new work', activation: 'armed' }) },
  })
  assert.deepEqual(harness.pushes, [[harness.agent, '/goal new work']])
  assert.deepEqual(harness.schedules, [])
  assert.deepEqual(harness.goals.calls, [['disarm']], 'only one loop may run the goal')
})

test('a newer goal change makes an older scheduled control stale', () => {
  const harness = handlerHarness({ push: false })
  harness.handler({ agent: harness.agent, change: { operation: 'clear', ref: { id: 'goal-1', revision: 2 } } })
  const scheduled = harness.schedules[0]
  assert.equal(scheduled.isCurrent(), true)
  harness.handler({
    agent: harness.agent,
    change: { operation: 'create', ref: { id: 'goal-2', revision: 1 }, goal: activeGoal({ id: 'goal-2', objective: 'new work' }) },
  })
  assert.equal(scheduled.isCurrent(), false, 'a new create/resume must not be cleared by an older pause/clear')
})

test('the goal change handler ignores mirroring, non-Claude agents and mapping disabled', () => {
  for (const entry of [
    { name: 'mirroring', options: { mirroring: true, push: true } },
    { name: 'non-Claude agent', options: { claude: false, push: true } },
    { name: 'mapping disabled', options: { enabled: false, push: true } },
  ]) {
    const harness = handlerHarness(entry.options)
    harness.handler({
      agent: harness.agent,
      change: { operation: 'clear', ref: { id: 'goal-1', revision: 2 } },
    })
    assert.deepEqual(harness.pushes, [], entry.name)
    assert.deepEqual(harness.schedules, [], entry.name)
    assert.deepEqual(harness.goals.calls, [], entry.name)
  }
})

test('an edit while Claude is running pushes one native /goal control into the open input', async () => {
  const agent = makeAgent('dsh-goal-push')
  const goals = goalService(activeGoal())
  const handlers = new Map()
  const ctx = {
    logger: { info() {}, warn() {} },
    on: (event, fn) => { handlers.set(event, fn); return () => {} },
    get: (name) => {
      if (name === 'agents') return agentsService(agent)
      if (name === 'goals') return goals.service
      return undefined
    },
  }
  const started = deferred()
  const release = deferred()
  const prompts = []
  const queryImpl = ({ prompt }) => {
    const input = prompt[Symbol.asyncIterator]()
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'claude-push' }
      started.resolve()
      await release.promise
      const first = await input.next()
      prompts.push(first.value.message.content[0].text)
      const next = await input.next()
      prompts.push(next.value.message.content[0].text)
      yield { type: 'result', subtype: 'success', session_id: 'claude-push', result: 'done', usage: {} }
    })()
  }
  apply(ctx, {
    bridgeTools: false,
    checkCliOnLoad: false,
    registerCatalog: false,
    resumeChain: false,
    harvestOrphanedSubagents: false,
    mirrorSubagents: false,
    nativeToolCards: false,
    startupTimeoutMs: 0,
    pulseMs: 0,
    queryImpl,
  })
  const stream = handlers.get('llm/stream')
  const draining = (async () => {
    for await (const _chunk of stream({
      provider: 'claude-code',
      model: 'sonnet',
      sessionId: agent.session.id,
      messages: [goalRound()],
      tools: [],
    }, () => { throw new Error('not claimed') })) {
      // drain
    }
  })()
  await started.promise
  handlers.get('goal/changed')({
    agent,
    change: { operation: 'edit', ref: { id: 'goal-1', revision: 2 }, goal: activeGoal({ revision: 2, objective: 'ship the fix' }) },
  })
  release.resolve()
  await draining
  assert.deepEqual(prompts, ['/goal all tests pass', '/goal ship the fix'])
})

test('runNativeGoalControl sends /goal clear to the mapped live Claude session', async () => {
  const agent = makeAgent('dsh-goal-control')
  const sessions = getResumeSessions()
  const claudeId = 'claude-goal-control'
  sessions.set(agent.session.id, claudeId)
  try {
    const calls = []
    const queryImpl = ({ prompt, options }) => {
      calls.push({ prompt, options })
      return (async function* () {
        yield { type: 'system', subtype: 'init', session_id: claudeId }
        yield { type: 'result', subtype: 'success', session_id: claudeId, result: '', usage: {} }
      })()
    }
    const ctx = { get: () => undefined, logger: { info() {}, warn() {} } }
    const result = await runNativeGoalControl(
      ctx,
      { provider: 'claude-code', model: 'sonnet', cwd: '/workspace', queryImpl },
      agent,
      '/goal clear',
    )
    assert.equal(result, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].prompt, '/goal clear')
    assert.equal(calls[0].options.resume, claudeId)
    assert.equal(calls[0].options.maxTurns, 1)
    assert.equal(calls[0].options.cwd, '/workspace')
    assert.equal(calls[0].options.permissionMode, 'bypassPermissions')
    assert.equal(calls[0].options.abortController.signal.aborted, true, 'the control process is aborted after its result')
  } finally {
    sessions.delete(agent.session.id)
  }
})

test('runNativeGoalControl skips a session with no Claude session mapping', async () => {
  const agent = makeAgent('dsh-goal-no-mapping')
  let called = 0
  const result = await runNativeGoalControl(
    { get: () => undefined, logger: { info() {}, warn() {} } },
    { provider: 'claude-code', model: 'sonnet', queryImpl: () => { called += 1 } },
    agent,
    '/goal clear',
  )
  assert.equal(result, false)
  assert.equal(called, 0)
})

test('apply registers goal-change routing only while goal tools are not bridged', () => {
  const handlers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    on: (event, fn) => { handlers.push([event, fn]); return () => {} },
    get: () => undefined,
  }
  apply(ctx, { provider: 'claude-code', checkCliOnLoad: false, registerCatalog: false, bridgeTools: 'plugins' })
  assert.ok(handlers.some(([event]) => event === 'goal/changed'), 'goal routing is on with the goal tools left native')

  handlers.length = 0
  apply(ctx, {
    provider: 'claude-code',
    checkCliOnLoad: false,
    registerCatalog: false,
    bridgeTools: 'plugins',
    bridgeToolNames: ['create_goal'],
  })
  assert.ok(!handlers.some(([event]) => event === 'goal/changed'), 'a bridged goal tool owns the goal row')
})
