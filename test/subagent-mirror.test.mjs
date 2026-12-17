// Claude Code's own subagents (the Agent/Task tool) become DSH child Sessions:
// the parent gets a `subagent/catalog` row, the child gets the delegation
// prompt, the forwarded conversation and a closing turn, so every subagent
// Claude starts is visible and openable in the DSH interface.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CLAUDE_SUBAGENT_TOOLS, createSubagentMirror } from '../lib/subagent-mirror.js'
import { realShapedSession } from './support/real-session.mjs'
import { streamClaudeChunks } from '../lib/index.js'

function fakeParent() {
  const parent = realShapedSession([
    ['turn/start', { turn: 1 }],
    ['step/start', { turn: 1, step: 1 }],
  ])
  parent.id = 'session-parent'
  parent.header = { id: 'session-parent', cwd: '/home/virt/Projects/work', createdAt: 1_000 }
  return parent
}

function harness({ store = true, prepareThrows = false, persist = true, parent = fakeParent() } = {}) {
  const created = []
  const disposed = []
  const ops = []
  const stored = []
  const metas = new Map()
  const sessionPersistence = {
    async create(header) {
      ops.push('persist')
      stored.push(header)
      return { append() {}, close() {}, flush() {} }
    },
  }
  const sessionData = {
    async create(id, meta) {
      ops.push('create')
      metas.set(id, meta)
      const header = {
        id,
        createdAt: 2_000,
        parentSession: meta?.parentSession,
        origin: meta?.origin,
        ...(meta?.cwd === undefined ? {} : { cwd: meta.cwd }),
      }
      if (persist) await sessionPersistence.create(header)
      return {
        header,
        append() {},
        async flush() { ops.push('flush') },
        async close() { ops.push('close') },
      }
    },
  }
  const sessions = {
    prepare(data, options) {
      if (prepareThrows) throw new Error('session store is down')
      const child = realShapedSession()
      child.id = data.header.id
      child.header = data.header
      const append = child.append
      child.append = (type, data, opts) => {
        ops.push(`append:${type}`)
        return append(type, data, opts)
      }
      ops.push('prepare')
      created.push({ child, data, options, meta: metas.get(data.header.id) })
      return child
    },
    enter() {
      ops.push('enter')
      return () => { disposed.push('detach') }
    },
    announce() { ops.push('announce') },
  }
  const warnings = []
  const logger = { warn: (line) => { warnings.push(String(line)) } }
  const ctx = {
    get: (name) => {
      if (!store) return undefined
      if (name === 'sessions') return sessions
      if (name === 'sessionData') return sessionData
      if (name === 'sessionPersistence' && persist) return sessionPersistence
      return undefined
    },
    effect: (execute) => {
      const cleanups = []
      const result = execute()
      if (result !== undefined && typeof result.next === 'function') {
        let step = result.next()
        while (step.done !== true) {
          if (typeof step.value === 'function') cleanups.push(step.value)
          step = result.next()
        }
      }
      return () => {
        disposed.push('effect')
        for (const cleanup of cleanups.reverse()) cleanup()
      }
    },
  }
  const mirror = createSubagentMirror({ ctx, parentSession: parent, logger })
  return { parent, mirror, created, disposed, warnings, ctx, sessions, ops, stored }
}

const agentCall = (id, input = {}) => ({
  type: 'assistant',
  session_id: 'claude-1',
  parent_tool_use_id: null,
  message: {
    id: `msg-${id}`,
    model: 'claude-haiku-4-5',
    content: [{
      type: 'tool_use',
      id,
      name: 'Agent',
      input: { description: 'Map the cost path', prompt: 'Read the crate and report the hot path', model: 'haiku', subagent_type: 'Explore', ...input },
    }],
  },
})

const subAssistant = (parentId, content, messageId) => ({
  type: 'assistant',
  session_id: 'claude-1',
  parent_tool_use_id: parentId,
  message: { id: messageId ?? `sub-${parentId}-${JSON.stringify(content).length}`, model: 'claude-haiku-4-5', content },
})

const subResult = (parentId, toolUseId, content, isError = false) => ({
  type: 'user',
  session_id: 'claude-1',
  parent_tool_use_id: parentId,
  message: {
    id: `res-${parentId}-${toolUseId}`,
    content: [{ type: 'tool_result', tool_use_id: toolUseId, content, ...(isError ? { is_error: true } : {}) }],
  },
})

const launchResult = (id, text, isError = false) => ({
  type: 'user',
  session_id: 'claude-1',
  parent_tool_use_id: null,
  message: { id: `launch-res-${id}`, content: [{ type: 'tool_result', tool_use_id: id, content: text, ...(isError ? { is_error: true } : {}) }] },
})

const typesOf = (session) => session.snapshotEvents().map((event) => event.type)
const eventsOf = (session, type) => session.snapshotEvents().filter((event) => event.type === type)
const lastOf = (session, type) => eventsOf(session, type).at(-1)

test('Agent and Task are the tools Claude starts subagents with', async () => {
  assert.deepEqual([...CLAUDE_SUBAGENT_TOOLS].sort(), ['Agent', 'Task'])
})

test('a subagent launch becomes a child session with its prompt, linked from the parent catalog', async () => {
  const { parent, mirror, created } = harness()
  await mirror.noteAssistantMessage(agentCall('t1'))
  assert.equal(created.length, 1)
  const { child, options, meta } = created[0]
  assert.deepEqual(meta, { parentSession: 'session-parent', origin: 'subagent', cwd: '/home/virt/Projects/work' })
  assert.deepEqual(options, { mode: 'create' })
  const [descriptor] = eventsOf(child, 'subagent/descriptor')
  assert.deepEqual(descriptor.data, { version: 3, mode: 'one-shot', provider: 'claude-code', label: 'Map the cost path' })
  assert.deepEqual(typesOf(child), ['subagent/descriptor', 'turn/start', 'step/start', 'user/message'])
  // user/message data IS the message (there is no outer `message` field).
  const [prompt] = eventsOf(child, 'user/message')
  assert.equal(prompt.data.content[0].text, 'Read the crate and report the hot path')
  assert.equal(prompt.data.source.kind, 'user')
  const [catalog] = eventsOf(parent, 'subagent/catalog')
  assert.equal(catalog.data.childId, child.id)
  assert.equal(catalog.data.mode, 'one-shot')
  assert.equal(catalog.data.label, 'Map the cost path')
})

test('a Task call mirrors, and non-subagent built-ins start nothing', async () => {
  const { mirror, created } = harness()
  await mirror.noteAssistantMessage({
    ...agentCall('t1'),
    message: { id: 'm-task', model: 'claude-opus-4-5', content: [{ type: 'tool_use', id: 't1', name: 'Task', input: { description: 'Sweep tests', prompt: 'Run the suite' } }] },
  })
  await mirror.noteAssistantMessage({
    ...agentCall('t2'),
    message: { id: 'm-read', content: [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/a' } }] },
  })
  await mirror.noteAssistantMessage({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-text', content: [{ type: 'text', text: 'thinking out loud' }] } })
  assert.equal(created.length, 1)
  assert.equal(lastOf(created[0].child, 'subagent/descriptor').data.label, 'Sweep tests')
})

test('forwarded subagent text, thinking and tool calls land in the child transcript', async () => {
  const { parent, mirror, created } = harness()
  const parentBefore = parent.snapshotEvents().length
  await mirror.noteAssistantMessage(agentCall('t1'))
  await mirror.noteAssistantMessage(subAssistant('t1', [
    { type: 'text', text: 'Reading the crate now.' },
    { type: 'thinking', thinking: 'the hot path is in flush' },
    { type: 'tool_use', id: 'tool-a', name: 'Grep', input: { pattern: 'flush' } },
  ]))
  const child = created[0].child
  const assistant = eventsOf(child, 'assistant/message').at(-1)
  assert.deepEqual(assistant.data.message.content, [
    { type: 'text', text: 'Reading the crate now.' },
    { type: 'reasoning', text: 'the hot path is in flush' },
    { type: 'tool-call', id: 'tool-a', name: 'Grep', arguments: '{"pattern":"flush"}' },
  ])
  assert.equal(assistant.data.message.source.provider, 'claude-code')
  assert.equal(assistant.data.message.source.model, 'haiku')
  const [call] = eventsOf(child, 'tool/call')
  assert.equal(call.data.callId, 'tool-a')
  assert.equal(call.data.name, 'Grep')
  // The parent log only gained the catalog row: a subagent transcript never
  // bleeds into the delegating conversation.
  assert.deepEqual(typesOf(parent).slice(parentBefore), ['subagent/catalog'])
})

test('a subagent tool result answers its own call and keeps the error flag', async () => {
  const { mirror, created } = harness()
  await mirror.noteAssistantMessage(agentCall('t1'))
  await mirror.noteAssistantMessage(subAssistant('t1', [
    { type: 'tool_use', id: 'tool-a', name: 'Grep', input: { pattern: 'flush' } },
    { type: 'tool_use', id: 'tool-b', name: 'Bash', input: { command: 'false' } },
  ]))
  await mirror.noteUserMessage(subResult('t1', 'tool-a', [{ type: 'text', text: 'no matches' }]))
  await mirror.noteUserMessage(subResult('t1', 'tool-b', [{ type: 'text', text: 'exit 1' }], true))
  const child = created[0].child
  const results = eventsOf(child, 'tool/result')
  assert.equal(results.length, 2)
  assert.equal(results[0].data.message.toolCallId, 'tool-a')
  assert.equal(results[0].data.message.source.kind, 'tool')
  assert.deepEqual(results[0].data.message.content, [{ type: 'text', text: 'no matches' }])
  assert.equal(results[0].data.message.isError, undefined)
  assert.equal(results[1].data.message.isError, true)
  const callSeqs = eventsOf(child, 'tool/call').map((event) => event.seq)
  assert.deepEqual(results[0].sourceEventSeqs, [callSeqs[0]])
  assert.deepEqual(results[1].sourceEventSeqs, [callSeqs[1]])
})

test('the launch result closes the child turn without duplicating forwarded text', async () => {
  const { mirror, created, disposed } = harness()
  await mirror.noteAssistantMessage(agentCall('t1'))
  await mirror.noteAssistantMessage(subAssistant('t1', [{ type: 'text', text: 'The hot path is flush().' }]))
  await mirror.noteUserMessage(launchResult('t1', 'The hot path is flush().'))
  const child = created[0].child
  const texts = eventsOf(child, 'assistant/message').map((event) => event.data.message.content.map((block) => block.text).join(''))
  assert.deepEqual(texts, ['The hot path is flush().'])
  assert.deepEqual(eventsOf(child, 'step/end')[0].data, { turn: 1, step: 1 })
  assert.deepEqual(eventsOf(child, 'turn/end')[0].data, { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(disposed, ['effect', 'detach'])
})

test('without forwarded text the launch result becomes the child\'s closing message', async () => {
  const { mirror, created } = harness()
  await mirror.noteAssistantMessage(agentCall('t1'))
  await mirror.noteUserMessage(launchResult('t1', 'Final report: flush dominates.'))
  const child = created[0].child
  const assistant = eventsOf(child, 'assistant/message')
  assert.equal(assistant.length, 1)
  assert.equal(assistant[0].data.message.content[0].text, 'Final report: flush dominates.')
  assert.deepEqual(eventsOf(child, 'turn/end')[0].data.reason, { kind: 'completed' })
})

test('a background launch stays open until its task notification settles it', async () => {
  const { mirror, created } = harness()
  await mirror.noteAssistantMessage(agentCall('t1'))
  await mirror.noteUserMessage(launchResult('t1', 'Async agent launched successfully. (This tool result is internal metadata.)\nagentId: a8950731a30b24e7b'))
  const child = created[0].child
  assert.equal(eventsOf(child, 'turn/end').length, 0)
  await mirror.noteSystemMessage({ type: 'system', subtype: 'task_started', tool_use_id: 't1', task_id: 'task-1' })
  await mirror.noteSystemMessage({ type: 'system', subtype: 'task_notification', task_id: 'task-1', status: 'completed', summary: 'Mapped the flush path' })
  const [end] = eventsOf(child, 'turn/end')
  assert.deepEqual(end.data.reason, { kind: 'completed' })
  assert.equal(eventsOf(child, 'assistant/message').at(-1).data.message.content[0].text, 'Mapped the flush path')
})

test('a failed background task closes the mirror as interrupted', async () => {
  const { mirror, created } = harness()
  await mirror.noteAssistantMessage(agentCall('t1'))
  await mirror.noteUserMessage(launchResult('t1', 'Async agent launched successfully.'))
  await mirror.noteSystemMessage({ type: 'system', subtype: 'task_started', tool_use_id: 't1', task_id: 'task-2' })
  await mirror.noteSystemMessage({ type: 'system', subtype: 'task_notification', task_id: 'task-2', status: 'failed', summary: 'too many turns' })
  const child = created[0].child
  assert.deepEqual(eventsOf(child, 'turn/end')[0].data.reason, { kind: 'interrupted' })
})

test('mirrors still open at run end close as interrupted', async () => {
  const { mirror, created, disposed } = harness()
  await mirror.noteAssistantMessage(agentCall('t1'))
  mirror.finishAll()
  const child = created[0].child
  assert.deepEqual(eventsOf(child, 'turn/end')[0].data, { turn: 1, reason: { kind: 'interrupted' } })
  assert.deepEqual(disposed, ['effect', 'detach'])
  mirror.finishAll() // idempotent
  assert.equal(eventsOf(child, 'turn/end').length, 1)
})

test('replayed protocol messages never duplicate transcript rows', async () => {
  const { mirror, created } = harness()
  await mirror.noteAssistantMessage(agentCall('t1'))
  const forwarded = subAssistant('t1', [{ type: 'tool_use', id: 'tool-a', name: 'Grep', input: { pattern: 'x' } }], 'sub-1')
  await mirror.noteAssistantMessage(forwarded)
  await mirror.noteAssistantMessage(forwarded)
  await mirror.noteUserMessage(subResult('t1', 'tool-a', 'hit'))
  await mirror.noteUserMessage(subResult('t1', 'tool-a', 'hit'))
  const child = created[0].child
  assert.equal(eventsOf(child, 'assistant/message').length, 1)
  assert.equal(eventsOf(child, 'tool/call').length, 1)
  assert.equal(eventsOf(child, 'tool/result').length, 1)
})

test('a subagent that starts a subagent nests under its own session', async () => {
  const { mirror, created } = harness()
  await mirror.noteAssistantMessage(agentCall('outer'))
  await mirror.noteAssistantMessage(subAssistant('outer', [{
    type: 'tool_use',
    id: 'inner',
    name: 'Agent',
    input: { description: 'Inner sweep', prompt: 'look closer' },
  }]))
  assert.equal(created.length, 2)
  const inner = created[1]
  assert.equal(inner.meta.parentSession, created[0].child.id)
  const [catalog] = eventsOf(created[0].child, 'subagent/catalog')
  assert.equal(catalog.data.childId, inner.child.id)
  assert.equal(catalog.data.label, 'Inner sweep')
})

test('the child session is stored before its first event, so it survives detach', async () => {
  const { mirror, created, ops, stored } = harness()
  await mirror.noteAssistantMessage(agentCall('t1'))
  assert.equal(stored.length, 1)
  assert.equal(stored[0].id, created[0].child.id)
  // Ordering matters: sessionData.create stores the header (and persistence
  // writer) before the session is prepared, entered, announced or appended to,
  // and the session data is flushed before publication.
  assert.deepEqual(ops.slice(0, 7), [
    'create', 'persist', 'prepare', 'flush', 'enter', 'announce', 'append:subagent/descriptor',
  ])
  assert.ok(ops.indexOf('persist') < ops.indexOf('append:user/message'))
})

test('without a persistence backend the session stays live instead of vanishing', async () => {
  const { mirror, created, disposed } = harness({ persist: false })
  await mirror.noteAssistantMessage(agentCall('t1'))
  await mirror.noteUserMessage(launchResult('t1', 'done'))
  assert.equal(created.length, 1)
  assert.deepEqual(eventsOf(created[0].child, 'turn/end')[0].data.reason, { kind: 'completed' })
  // A live-only session has no stored copy: detaching it would erase the only
  // evidence of the subagent, so the mirror leaves it in the store.
  assert.deepEqual(disposed, [])
})

test('no session service, or a store that refuses, is logged and never thrown', async () => {
  const bare = harness({ store: false })
  await bare.mirror.noteAssistantMessage(agentCall('t1'))
  await bare.mirror.noteUserMessage(launchResult('t1', 'done'))
  bare.mirror.finishAll()
  assert.equal(bare.created.length, 0)
  assert.equal(bare.mirror.launches.size, 0)

  const broken = harness({ prepareThrows: true })
  await broken.mirror.noteAssistantMessage(agentCall('t1')) // logged, never thrown
  assert.equal(broken.created.length, 0)
  assert.ok(broken.warnings.some((line) => line.includes('session not opened')))
  assert.ok(broken.ops.includes('close'), 'the unused session data is closed after a prepare failure')
})

test('top-level traffic that launches no subagent is ignored', async () => {
  const { mirror, created, parent } = harness()
  const before = parent.snapshotEvents().length
  await mirror.noteAssistantMessage({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', content: [{ type: 'text', text: 'hi' }] } })
  await mirror.noteUserMessage(launchResult('unknown', 'nothing'))
  await mirror.noteSystemMessage({ type: 'system', subtype: 'task_notification', task_id: 'task-9', status: 'completed' })
  assert.equal(created.length, 0)
  assert.equal(parent.snapshotEvents().length, before)
})

test('the stream mirrors a real Claude subagent end to end', async () => {
  const parent = fakeParent()
  const created = []
  const sessions = {
    prepare(data, options) {
      const child = realShapedSession()
      child.id = data.header.id
      child.header = data.header
      created.push({ child, data, options })
      return child
    },
    enter() { return () => {} },
    announce() {},
  }
  const sessionData = {
    async create(id, meta) {
      return {
        header: { id, createdAt: 2_000, ...meta },
        append() {},
        async flush() {},
        async close() {},
      }
    },
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    get: (name) => {
      if (name === 'agents') return { currentInitiator: () => ({ id: 'agent-1', session: parent }) }
      if (name === 'sessions') return sessions
      if (name === 'sessionData') return sessionData
      return undefined
    },
    effect: (execute) => {
      const result = execute()
      if (result !== undefined && typeof result.next === 'function') {
        let step = result.next()
        while (step.done !== true) step = result.next()
      }
      return () => {}
    },
  }
  const events = [
    agentCall('t1'),
    subAssistant('t1', [{ type: 'text', text: 'Looking at the flush path.' }]),
    subAssistant('t1', [{ type: 'tool_use', id: 'tool-a', name: 'Grep', input: { pattern: 'flush' } }]),
    subResult('t1', 'tool-a', [{ type: 'text', text: 'flush is at live/mod.rs:120' }]),
    launchResult('t1', 'Report: flush dominates.'),
    { type: 'assistant', session_id: 'claude-1', parent_tool_use_id: null, message: { id: 'm-final', content: [{ type: 'text', text: 'done' }] } },
    { type: 'result', subtype: 'success', session_id: 'claude-1', result: 'done', usage: { input_tokens: 1, output_tokens: 1 } },
  ]
  const queryImpl = () => (async function* () {
    for (const event of events) yield event
  })()
  const chunks = []
  for await (const chunk of streamClaudeChunks(
    ctx,
    { provider: 'claude-code', model: 'opus', messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] },
    { resumeChain: false, queryImpl, narrateBuiltinTools: false },
  )) chunks.push(chunk)
  assert.equal(created.length, 1)
  const child = created[0].child
  assert.deepEqual(typesOf(child), [
    'subagent/descriptor', 'turn/start', 'step/start', 'user/message',
    'assistant/message',
    'assistant/message', 'tool/call',
    'tool/result',
    'step/end', 'turn/end',
  ])
  assert.equal(eventsOf(child, 'turn/end')[0].data.reason.kind, 'completed')
  assert.ok(chunks.length > 0)
})

test('mirroring is off for an internal call (no subagent transcript for a title request)', async () => {
  const parent = fakeParent()
  const created = []
  const ctx = {
    logger: { info() {}, warn() {} },
    get: (name) => {
      if (name === 'agents') return { currentInitiator: () => ({ id: 'agent-1', session: parent }) }
      if (name === 'sessions') {
        return {
          prepare() {
            created.push(true)
            return realShapedSession()
          },
          enter() { return () => {} },
          announce() {},
        }
      }
      if (name === 'sessionData') {
        return {
          async create(id) {
            return { header: { id, createdAt: 1 }, append() {}, async flush() {}, async close() {} }
          },
        }
      }
      return undefined
    },
    effect: (execute) => { execute(); return () => {} },
  }
  const queryImpl = () => (async function* () {
    yield agentCall('t1')
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', content: [{ type: 'text', text: 'A title' }] } }
    yield { type: 'result', subtype: 'success', session_id: 'claude-1', result: 'A title', usage: { input_tokens: 1, output_tokens: 1 } }
  })()
  for await (const _chunk of streamClaudeChunks(
    ctx,
    { provider: 'claude-code', model: 'opus', purpose: 'session-title', messages: [{ role: 'user', content: [{ type: 'text', text: 'title' }] }] },
    { resumeChain: false, queryImpl, narrateBuiltinTools: false },
  )) { /* drain */ }
  assert.equal(created.length, 0)
})

test('mirrorSubagents: false turns the feature off', async () => {
  const parent = fakeParent()
  let prepared = 0
  const ctx = {
    logger: { info() {}, warn() {} },
    get: (name) => {
      if (name === 'agents') return { currentInitiator: () => ({ id: 'agent-1', session: parent }) }
      if (name === 'sessions') return { prepare() { prepared += 1; return realShapedSession() }, enter() { return () => {} }, announce() {} }
      if (name === 'sessionData') return { async create() { return { header: { id: 'x', createdAt: 1 }, append() {}, async flush() {}, async close() {} } } }
      return undefined
    },
    effect: (execute) => { execute(); return () => {} },
  }
  const queryImpl = () => (async function* () {
    yield agentCall('t1')
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', content: [{ type: 'text', text: 'done' }] } }
    yield { type: 'result', subtype: 'success', session_id: 'claude-1', result: 'done', usage: { input_tokens: 1, output_tokens: 1 } }
  })()
  for await (const _chunk of streamClaudeChunks(
    ctx,
    { provider: 'claude-code', model: 'opus', messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] },
    { resumeChain: false, queryImpl, narrateBuiltinTools: false, mirrorSubagents: false },
  )) { /* drain */ }
  assert.equal(prepared, 0)
})
