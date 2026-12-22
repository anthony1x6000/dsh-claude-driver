// Token-burn regressions measured on session-f8f0ceb8 (2026-12): cache-prefix
// churn, discarded follow-up turns, duplicate notices and wrong accounting.
// Scripted SDK streams only: no CLI, no network.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { priceFor } from '../lib/claude-prices.js'
import * as stats from '../lib/claude-session-stats.js'
import { createClaudeCodeProvider } from '../lib/subagent-provider.js'

const home = mkdtempSync(join(tmpdir(), 'token-burn-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = home
const driver = await import('../lib/index.js')
after(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

const text = (value) => [{ type: 'text', text: value }]
const user = (value, source) => ({ role: 'user', content: text(value), ...(source ? { source } : {}) })
const reply = (value) => ({ role: 'assistant', content: text(value) })
const system = (value) => ({ role: 'system', content: text(value) })
const schema = (name) => ({ name, description: name, parameters: { type: 'object', properties: {} } })
const GOAL_TOOLS = ['create_goal', 'get_goal', 'update_goal']
const TOOLS = [...GOAL_TOOLS, 'notion_search', 'cu_mouse'].map(schema)

let nextId = 0
const init = (extra = {}) => ({ type: 'system', subtype: 'init', session_id: 'claude-1', ...extra })
const answer = (value, id = `msg_${(nextId += 1)}`) => ({
  type: 'assistant',
  session_id: 'claude-1',
  message: { id, content: text(value), usage: { input_tokens: 1, output_tokens: 1 } },
})
const result = (value = '', extra = {}) => ({ type: 'result', subtype: 'success', session_id: 'claude-1', result: value, usage: { output_tokens: 1 }, ...extra })
const live = (...ids) => ({ type: 'system', subtype: 'background_tasks_changed', session_id: 'claude-1', tasks: ids.map((id) => ({ task_id: id, task_type: 'local_bash', description: id })) })
const settledTask = (id, status = 'completed') => ({ type: 'system', subtype: 'task_notification', session_id: 'claude-1', task_id: id, status, summary: `${id} ${status}`, output_file: '' })
// The real CLI keeps the stream open until the driver tears it down.
const HANG = Symbol('stream stays open')

function makeCtx({ sessionId = 'dsh-1', jobs, goals } = {}) {
  const executed = []
  const session = { id: sessionId, events: [], header: { cwd: tmpdir() }, append: () => ({ seq: 1 }) }
  const agent = { id: sessionId, session }
  const services = {
    agents: { currentInitiator: () => agent, get: () => agent },
    tools: { execute: async ({ calls }) => { executed.push(calls[0].name); return { results: [{ result: { content: text('ran'), isError: false } }] } } },
    ...(jobs ? { jobs } : {}),
    ...(goals ? { goals } : {}),
  }
  return { ctx: { get: (name) => services[name], logger: { info() {}, warn() {} } }, executed }
}

function scripted(turns, calls) {
  return ({ prompt, options }) => {
    const script = turns[calls.length] ?? turns.at(-1)
    const call = { options, prompt: undefined, aborted: false }
    calls.push(call)
    return (async function* () {
      if (typeof prompt === 'string') call.prompt = prompt
      else call.prompt = (await prompt[Symbol.asyncIterator]().next()).value.message.content.map((block) => block.text).join('')
      for (const step of script) {
        if (step === HANG) {
          await new Promise((resolve) => {
            if (options.abortController.signal.aborted) resolve()
            else options.abortController.signal.addEventListener('abort', resolve, { once: true })
          })
          call.aborted = true
          return
        }
        yield step
      }
    })()
  }
}

async function turn(ctx, options, settings) {
  const chunks = []
  for await (const chunk of driver.streamClaudeChunks(ctx, { provider: 'claude-code', model: 'sonnet', ...options }, {
    provider: 'claude-code',
    harvestOrphanedSubagents: false,
    mirrorSubagents: false,
    subagentModelRoutes: false,
    ...settings,
  })) chunks.push(chunk)
  return { finish: chunks.at(-1).reason, text: chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('') }
}

// ---- prices ---------------------------------------------------------------

test('the 5.6 / 5.2 models are priced', () => {
  assert.deepEqual(priceFor('claude-sonnet-5-6'), { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 })
  assert.deepEqual(priceFor('claude-opus-5-6'), { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 })
  assert.deepEqual(priceFor('claude-fable-5-2'), { input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 })
})

// ---- goal tools: one stable tool set ----------------------------------------

test('the bridged tool set is the same on human, notice and native goal turns', async () => {
  const goal = { id: 'g1', revision: 1, objective: 'ship it', phase: 'active', activation: 'armed' }
  const goals = { get: () => goal, disarm: () => goal, complete: () => goal }
  const names = []
  const prompts = []
  for (const message of [
    user('set a goal', { kind: 'user' }),
    user('job finished', { kind: 'job' }),
    user('<goal_round>', { kind: 'goal', goalId: 'g1', revision: 1, round: 1 }),
  ]) {
    const { ctx } = makeCtx({ goals })
    const calls = []
    await turn(ctx, { messages: [message], tools: TOOLS }, { bridgeTools: 'plugins', resumeChain: false, queryImpl: scripted([[init(), answer('ok'), result('ok')]], calls) })
    names.push(Object.keys(calls[0].options.mcpServers['dsh-tools'].instance._registeredTools))
    prompts.push(calls[0].prompt)
  }
  assert.deepEqual(names[0], TOOLS.map((tool) => tool.name))
  assert.deepEqual(names[1], names[0])
  assert.deepEqual(names[2], names[0])
  assert.equal(prompts[2], '/goal ship it', 'a goal round still runs Claude\'s native /goal')
})

test('goal tools bridged only for prefix stability do not run', async () => {
  const { ctx, executed } = makeCtx()
  const bridge = driver.buildToolBridge(ctx, { messages: [], tools: TOOLS }, { bridgeTools: 'plugins' }, new AbortController())
  for (const name of ['create_goal', 'update_goal']) {
    const outcome = await bridge.handlers.get(name)({})
    assert.equal(outcome.isError, true)
  }
  assert.deepEqual(executed, [])
  bridge.goalsLive = true
  await bridge.handlers.get('create_goal')({})
  assert.deepEqual(executed, ['create_goal'])
})

// ---- system prompt: append-only updates -------------------------------------

test('a later DSH system update leaves Claude\'s system prompt unchanged', () => {
  const before = driver.dshSystemPrompt({ messages: [system('HEAD'), user('a')] })
  const later = driver.dshSystemPrompt({ messages: [system('HEAD'), user('a'), reply('b'), system('web tools removed'), user('c')] })
  assert.equal(before, 'HEAD')
  assert.equal(later, before)
})

test('a later system update reaches a resumed session once, and again after Claude compacts', async () => {
  const sessionId = 'dsh-updates'
  const { ctx } = makeCtx({ sessionId })
  const calls = []
  const plain = [init(), answer('ok'), result('ok')]
  const compacting = [init(), { type: 'system', subtype: 'compact_boundary', session_id: 'claude-1', compact_metadata: {} }, answer('ok'), result('ok')]
  const settings = { queryImpl: scripted([plain, plain, compacting, plain, plain], calls) }
  const history = [system('HEAD'), user('one')]
  await turn(ctx, { sessionId, messages: history }, settings)
  history.push(reply('ok'), system('PLAN MODE ON'), user('two'))
  await turn(ctx, { sessionId, messages: history }, settings)
  history.push(reply('ok'), user('three'))
  await turn(ctx, { sessionId, messages: history }, settings)
  history.push(reply('ok'), user('four'))
  await turn(ctx, { sessionId, messages: history }, settings)
  history.push(reply('ok'), user('five'))
  await turn(ctx, { sessionId, messages: history }, settings)
  assert.equal(calls[0].options.systemPrompt.append, 'HEAD')
  assert.equal(calls[1].options.systemPrompt.append, 'HEAD')
  assert.match(calls[1].prompt, /<Harness>\nPLAN MODE ON\n<\/Harness>[\s\S]*two/)
  assert.equal(calls[2].prompt, 'three', 'already delivered: not repeated')
  assert.match(calls[3].prompt, /PLAN MODE ON[\s\S]*four/, 'Claude\'s own compaction may have dropped it')
  assert.equal(calls[4].prompt, 'five')
  driver.endClaudeSession(sessionId)
})

test('systemPromptMode none keeps DSH system updates out of the transcript', () => {
  const messages = [system('HEAD'), user('a'), reply('b'), system('UPDATE'), user('c')]
  const fresh = driver.planPrompt({ messages }, { systemPromptMode: 'none' }, new Map())
  const resumed = driver.planPrompt({ sessionId: 's', messages }, { systemPromptMode: 'none' }, new Map([['s', 'claude-1']]))
  assert.ok(!fresh.prompt.includes('UPDATE'))
  assert.equal(resumed.prompt, 'c')
})

// ---- /compact keeps the live prefix -----------------------------------------

test('/compact is sent with the live turn\'s tools and system prompt, and can run none of them', async () => {
  const sessionId = 'dsh-compact-prefix'
  const { ctx, executed } = makeCtx({ sessionId })
  const calls = []
  const compact = [init(), { type: 'system', subtype: 'compact_boundary', session_id: 'claude-1', compact_metadata: { pre_tokens: 10, post_tokens: 1 } }, result('')]
  const queryImpl = scripted([[init(), answer('ok'), result('ok')], compact], calls)
  const settings = { bridgeTools: 'plugins', disallowedTools: ['Artifact'], queryImpl }
  const messages = [system('HEAD'), user('hi', { kind: 'user' })]
  await turn(ctx, { sessionId, messages, tools: TOOLS }, settings)
  await turn(ctx, { sessionId, purpose: 'compaction', messages: [...messages, reply('ok'), user('summarise')], tools: TOOLS }, settings)
  const [main, compaction] = calls.map((call) => call.options)
  const namesOf = (options) => Object.keys(options.mcpServers['dsh-tools'].instance._registeredTools)
  assert.deepEqual(namesOf(compaction), namesOf(main))
  assert.equal(compaction.tools, main.tools, 'Claude\'s own tools stay in the request too')
  assert.deepEqual(compaction.disallowedTools, main.disallowedTools)
  assert.deepEqual(compaction.systemPrompt, main.systemPrompt)
  assert.equal(compaction.effort, main.effort)
  for (const entry of Object.values(compaction.mcpServers['dsh-tools'].instance._registeredTools)) {
    assert.equal((await entry.handler({}, {})).isError, true)
  }
  assert.deepEqual(executed, [])
  const decision = await compaction.hooks.PreToolUse[0].hooks[0]({ tool_name: 'Bash' })
  assert.equal(decision.hookSpecificOutput.permissionDecision, 'deny')
  driver.endClaudeSession(sessionId)
})

test('a session-title call still gets no tools at all', () => {
  const { ctx } = makeCtx()
  const options = driver.buildSdkOptions(ctx, { purpose: 'session-title', messages: [user('x')], tools: TOOLS }, {}, { controller: new AbortController(), model: 'haiku' })
  assert.deepEqual(options.tools, [])
})

// ---- deferral of bridged tools ----------------------------------------------

test('deferBridgedTools is on by default and selects tools by name or prefix pattern', () => {
  assert.equal(driver.isDeferredBridgeTool('cu_mouse', {}), true)
  assert.equal(driver.isDeferredBridgeTool('cu_mouse', { deferBridgedTools: true }), true)
  assert.equal(driver.isDeferredBridgeTool('cu_mouse', { deferBridgedTools: false }), false)
  assert.equal(driver.isDeferredBridgeTool('cu_mouse', { deferBridgedTools: [] }), false)
  const settings = { deferBridgedTools: ['cu_*', 'blender_render'] }
  assert.equal(driver.isDeferredBridgeTool('cu_mouse', settings), true)
  assert.equal(driver.isDeferredBridgeTool('blender_render', settings), true)
  assert.equal(driver.isDeferredBridgeTool('blender_render_frames', settings), false)
  assert.equal(driver.isDeferredBridgeTool('notion_search', settings), false)
})

test('a deferred bridged tool turns on Claude\'s ToolSearch in the CLI env', () => {
  const { ctx } = makeCtx()
  const options = { provider: 'claude-code', model: 'sonnet', messages: [user('hi')], tools: TOOLS }
  const controller = new AbortController()
  const bridgeWith = (settings) => driver.buildToolBridge(ctx, options, { bridgeTools: 'plugins', ...settings }, controller)
  const sdkFor = (settings) => driver.buildSdkOptions(ctx, options, { bridgeTools: 'plugins', ...settings }, { controller, model: 'sonnet', bridge: bridgeWith(settings) })
  assert.equal(sdkFor({}).env.ENABLE_TOOL_SEARCH, 'true')
  assert.equal(sdkFor({ deferBridgedTools: ['cu_*'] }).env.ENABLE_TOOL_SEARCH, 'true')
  assert.equal(sdkFor({ deferBridgedTools: false }).env.ENABLE_TOOL_SEARCH, process.env.ENABLE_TOOL_SEARCH)
})

// ---- model pin --------------------------------------------------------------

test('a resumed chain keeps the model its alias first resolved to', async () => {
  const sessionId = 'dsh-pin'
  const { ctx } = makeCtx({ sessionId })
  const calls = []
  const on = (model) => [init({ model }), answer('ok'), result('ok')]
  const compact = [init(), { type: 'system', subtype: 'compact_boundary', session_id: 'claude-1', compact_metadata: {} }, result('')]
  const settings = { queryImpl: (args) => {
    const query = scripted([on('claude-sonnet-5-5'), on('claude-sonnet-5-5'), on('claude-opus-5-6'), on('claude-sonnet-5-6'), compact, on('claude-sonnet-5-6')], calls)(args)
    void args.options.hooks?.PostCompact?.[0].hooks[0]({ compact_summary: 'summary' })
    return query
  } }
  const messages = [user('one'), reply('ok'), user('two')]
  const models = []
  const go = async (extra) => { await turn(ctx, { sessionId, messages, ...extra }, settings); models.push(calls.at(-1).options.model) }
  await go({ messages: [user('one')] })
  await go({})
  await go({ model: 'opus' })
  await go({})
  await go({ purpose: 'compaction' })
  await go({})
  assert.deepEqual(models, ['sonnet', 'claude-sonnet-5-5', 'opus', 'sonnet', 'claude-sonnet-5-6', 'sonnet'])
  driver.endClaudeSession(sessionId)
})

test('no configured model and no pin leaves the choice to Claude', () => {
  assert.equal(driver.resolveModelEffort({ sessionId: 'dsh-unknown' }, {}).model, undefined)
})

test('a pinned model the API no longer knows is dropped', async () => {
  const sessionId = 'dsh-pin-gone'
  const { ctx } = makeCtx({ sessionId })
  const calls = []
  const gone = [init(), { type: 'assistant', session_id: 'claude-1', error: 'model_not_found', message: { content: text('no such model') } }, result('', { subtype: 'error_during_execution' })]
  const settings = { queryImpl: scripted([[init({ model: 'claude-sonnet-5-5' }), answer('ok'), result('ok')], gone, [init(), answer('ok'), result('ok')]], calls) }
  const later = [user('one'), reply('ok'), user('two')]
  await turn(ctx, { sessionId, messages: [user('one')] }, settings)
  await turn(ctx, { sessionId, messages: later }, settings)
  await turn(ctx, { sessionId, messages: later }, settings)
  assert.deepEqual(calls.map((call) => call.options.model), ['sonnet', 'claude-sonnet-5-5', 'sonnet'])
  driver.endClaudeSession(sessionId)
})

// ---- accounting -------------------------------------------------------------

test('a request is counted once per message id, and each record carries only its own requests', () => {
  const meter = stats.createUsageMeter()
  for (const id of ['a', 'a', 'a', 'b']) meter.count(answer('x', id).message)
  const first = meter.record(result('', { duration_ms: 10, duration_api_ms: 5 }))
  meter.count(answer('x', 'c').message)
  const second = meter.record(result('', { duration_ms: 10, duration_api_ms: 9 }))
  assert.equal(first.requests, 2)
  assert.equal(second.requests, 1)
  assert.equal(first.continuation, undefined)
  assert.equal(second.continuation, true, 'a later result of the same run is not another turn')
  assert.equal(meter.record(result()), undefined, 'an idle result is not recorded')
  const state = [first, second].reduce(stats.foldUsage, undefined)
  assert.equal(state.turns, 1)
  assert.equal(state.requests, 3)
  assert.equal(state.durationMs, 20)
  assert.equal(state.durationApiMs, 9, 'duration_api_ms is cumulative, like the model tokens')
})

// ---- idle resume result -----------------------------------------------------

test('a zero-request result drained on resume does not end the turn before the prompt is answered', async () => {
  const { ctx } = makeCtx()
  const calls = []
  const outcome = await turn(ctx, { messages: [user('question')] }, { resumeChain: false, queryImpl: scripted([[init(), result('', { origin: { kind: 'task-notification' } }), init(), answer('the answer'), result('the answer'), HANG]], calls) })
  assert.equal(outcome.text, 'the answer')
  assert.equal(outcome.finish.kind, 'stop')
  assert.equal(calls.length, 1)
})

test('a run that only ever returns an idle result is still an empty response', async () => {
  const { ctx } = makeCtx()
  const outcome = await turn(ctx, { messages: [user('question')] }, { resumeChain: false, queryImpl: scripted([[init(), result('')]], []) })
  assert.equal(outcome.finish.failure.code, 'EMPTY_RESPONSE')
})

// ---- background follow-up ---------------------------------------------------

// Mirrors the DSH registry: a settlement someone waits for sends no notice.
function fakeJobs() {
  const notices = []
  const records = new Map()
  return {
    notices,
    start(spec) {
      const id = `${spec.kind}-${records.size + 1}`
      const waiters = new Set()
      records.set(id, waiters)
      const { done } = spec.run({ id, append() {}, updateProgress() {} })
      void done.then((outcome) => { if (waiters.size === 0) notices.push(`${id} ${outcome.status}`) })
      return id
    },
    wait: (id, timeoutMs, caller, signal) => new Promise((resolve, reject) => {
      const waiters = records.get(id)
      waiters.add(resolve)
      signal.addEventListener('abort', () => { waiters.delete(resolve); reject(new Error('aborted')) }, { once: true })
    }),
  }
}

test('Claude\'s own follow-up after a background task is kept, and DSH is not told twice', async () => {
  const jobs = fakeJobs()
  const { ctx } = makeCtx({ jobs })
  const outcome = await turn(ctx, { messages: [user('build')] }, { resumeChain: false, queryImpl: scripted([[
    init(), live('t1'), answer('started'), result('started'),
    settledTask('t1'), live(),
    init(), answer('build passed'), result('build passed'), HANG,
  ]], []) })
  assert.match(outcome.text, /started\n\nbuild passed/)
  assert.equal(outcome.finish.kind, 'stop')
  assert.deepEqual(jobs.notices, [])
})

test('without a follow-up the turn still ends, and DSH delivers the notice', async () => {
  const jobs = fakeJobs()
  const { ctx } = makeCtx({ jobs })
  const outcome = await turn(ctx, { messages: [user('build')] }, { resumeChain: false, queryImpl: scripted([[
    init(), live('t1'), answer('started'), result('started'), settledTask('t1'), live(), HANG,
  ]], []) })
  assert.equal(outcome.finish.kind, 'stop')
  assert.deepEqual(jobs.notices, ['claude-task-1 completed'])
})

test('a task killed by the teardown is still reported to DSH', async () => {
  const jobs = fakeJobs()
  const { ctx } = makeCtx({ jobs })
  await turn(ctx, { messages: [user('build')] }, { resumeChain: false, queryImpl: scripted([[init(), live('t1'), answer('started'), result('started')]], []) })
  assert.deepEqual(jobs.notices, ['claude-task-1 killed'])
})

test('a follow-up that fails does not turn the delivered answer into an error', async () => {
  const { ctx } = makeCtx()
  const outcome = await turn(ctx, { messages: [user('build')] }, { resumeChain: false, queryImpl: scripted([[
    init(), live('t1'), answer('started'), result('started'), settledTask('t1'), live(),
    init(), result('overloaded', { subtype: 'error_during_execution' }), HANG,
  ]], []) })
  assert.equal(outcome.finish.kind, 'stop')
  assert.match(outcome.text, /started[\s\S]*overloaded/)
})

test('a delegated run keeps Claude\'s follow-up too', async () => {
  const provider = createClaudeCodeProvider({ cwd: process.cwd(), queryImpl: scripted([[
    init(), live('t1'), answer('started'), result('started'), settledTask('t1'), live(),
    init(), answer('build passed'), result('build passed'), HANG,
  ]], []) })
  const handle = await provider.start({ prompt: text('build'), signal: new AbortController().signal })
  const outcome = await handle.result
  assert.equal(outcome.stopReason, 'completed')
  assert.match(outcome.output[0].text, /started\n\nbuild passed/)
})
