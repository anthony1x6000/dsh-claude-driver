// Repro tests for live chat visibility during multi-tool Claude turns:
//  1. appendToolCallCard's synthetic pairing `assistant/message` (stream: [],
//     tool-call blocks only) must not settle the `assistant-step` node in
//     ui-chat, or every subsequent live text/reasoning delta vanishes until
//     step/end.
//  2. Separate Claude API assistant messages within one DSH step must be
//     separated by a blank line instead of jammed together.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import { streamClaudeChunks } from '../lib/index.js'

const clientSource = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')

function loadClient({ injectCb } = {}) {
  const fakeDocument = {
    querySelector: () => null,
    createElement: () => ({ dataset: {}, textContent: '' }),
    head: { appendChild: () => {} },
    body: {},
    addEventListener: () => {},
    querySelectorAll: () => [],
  }
  let registration
  const sandbox = {
    window: { __ModuleLoader__: { load: (reg) => (registration = reg) } },
    document: fakeDocument,
    Element: class {},
    WeakMap,
    WeakSet,
    Map,
    Set,
    MutationObserver: class { observe() {} },
    requestAnimationFrame: () => {},
  }
  vm.runInNewContext(clientSource, sandbox, { filename: 'client/client.js' })
  const fakeRequire = () => ({ createPortal: () => null, createElement: () => null, useState: (v) => [v, () => {}], useEffect: () => {} })
  const exportsObj = registration.factory(fakeRequire)
  const cleanups = []
  const ctx = {
    slots: {
      inject: () => {},
      register: (reg, Component) => ({ reg, Component }),
    },
    inject: (_deps, fn) => {
      if (injectCb) injectCb(fn, cleanups)
    },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
  }
  return { exportsObj, ctx, cleanups }
}

function createFakeEventRegistry() {
  const definitions = new Map()
  const tables = new WeakMap()
  const listeners = new Set()
  const routes = new Map()
  let refreshCount = 0

  const registry = {
    definitions,
    tables,
    routes,
    get refreshCount() { return refreshCount },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    register(input) {
      if (typeof input.match === 'function') {
        definitions.set(input.kind, input)
      } else {
        const table = new Map(Object.entries(input.match))
        const def = { ...input, match: (ev) => table.get(ev.type)?.call(def, ev) ?? null }
        tables.set(def, table)
        definitions.set(input.kind, def)
      }
      registry.refresh()
    },
    forEvent(type) {
      return routes.get(type) ?? new Set()
    },
    refresh() {
      refreshCount += 1
      routes.clear()
      for (const def of definitions.values()) {
        const table = tables.get(def)
        if (!table) continue
        for (const [type, match] of table) {
          let set = routes.get(type)
          if (!set) { set = new Set(); routes.set(type, set) }
          set.add({ definition: def, match: match.bind(def) })
        }
      }
      for (const fn of listeners) fn()
    },
  }
  return registry
}

const syntheticPairing = {
  type: 'assistant/message',
  surfaceOp: 'append',
  data: {
    turn: 22,
    step: 1,
    stream: [],
    message: {
      id: 'm1',
      role: 'assistant',
      source: { kind: 'model', provider: 'claude-code', model: 'sonnet' },
      content: [{ type: 'tool-call', id: 'toolu_1', name: 'bash', arguments: '{}' }],
    },
  },
}

const realAssistantMessage = {
  type: 'assistant/message',
  surfaceOp: 'append',
  data: {
    turn: 22,
    step: 1,
    stream: [{ type: 'chunk', time: 1, chunk: { type: 'block-start', index: 0, blockType: 'text' } }],
    message: {
      id: 'm2',
      role: 'assistant',
      source: { kind: 'model', provider: 'claude-code', model: 'sonnet' },
      content: [{ type: 'text', text: 'hello' }],
    },
  },
}

const assistantStepDef = () => ({
  kind: 'assistant-step',
  match: {
    'step/start': (ev) => ({ id: `${ev.data.turn}:${ev.data.step}`, role: 'start' }),
    'assistant/live-chunk': (ev) => ({ id: `${ev.data.turn}:${ev.data.step}`, role: 'update' }),
    'assistant/message': (ev) => (ev.surfaceOp === 'append' ? { id: `${ev.data.turn}:${ev.data.step}`, role: 'update' } : null),
  },
})

test('Claude replies stay below their steering messages during streaming and on replay', () => {
  const events = createFakeEventRegistry()
  events.register({ ...assistantStepDef(), buildViewNode: (context) => context.node })
  const definition = {
    target: 'chat',
    create() {
      let nodes = new Map()
      const sorted = () => [...nodes.values()]
        .filter((node) => node.visibility !== 'hidden')
        .sort((a, b) => a.anchorSeq - b.anchorSeq)
        .map((node) => node.data.blocks?.filter((block) => block.kind === 'text').map((block) => block.text).join('') ?? node.kind)
      return {
        replace({ nodes: next }) {
          nodes = new Map(next.map((node) => [node.key, node]))
          return sorted()
        },
        apply({ upserts }) {
          for (const node of upserts) nodes.set(node.key, node)
          return sorted()
        },
      }
    },
  }
  const views = { entries: () => [definition], subscribe: () => () => {}, refresh() {} }
  const { exportsObj, ctx } = loadClient({
    injectCb: (fn) => fn({ uiConversation: { events, views }, effect: (eff) => eff() }),
  })
  exportsObj.apply(ctx)
  const assistant = events.definitions.get('assistant-step')
  const location = { kind: 'step', turn: { turn: 22 }, step: { step: 1 } }
  const steer = (seq) => ({ target: 'chat', key: `steer:${seq}`, kind: 'steering', location, anchorSeq: seq, data: { seq, time: seq * 10 } })
  const tool = (seq) => ({ target: 'chat', key: `tool:${seq}`, kind: 'tool', location, anchorSeq: seq, data: {} })
  const first = steer(10)
  const second = steer(20)
  const chunks = ['Before', '\n\nFirst reply', '\n\nSecond reply'].map((text) => ({ type: 'text-delta', index: 0, text }))
  const live = chunks.map((chunk, index) => ({ event: { type: 'assistant/live-chunk', seq: index * 10 + 5.5, time: index * 100 + 55, data: { chunk } } }))
  const node = (blocks, status, matches, anchorSeq = 5.5) => assistant.buildViewNode({
    matches,
    node: { target: 'chat', key: 'assistant:22:1', kind: 'assistant-step', location, anchorSeq, data: { blocks, status } },
  })
  const blocks = (length) => [{ kind: 'text', text: chunks.slice(0, length).map((chunk) => chunk.text).join('') }]
  const builder = definition.create()
  assert.deepEqual(builder.replace({ nodes: [node(blocks(1), 'running', live.slice(0, 1)), tool(8), first] }), ['Before', 'tool', 'steering'])
  assert.deepEqual(builder.apply({ upserts: [node(blocks(2), 'running', live.slice(0, 2))] }), ['Before', 'tool', 'steering', '\n\nFirst reply'])
  const expected = ['Before', 'tool', 'steering', '\n\nFirst reply', 'steering', '\n\nSecond reply']
  assert.deepEqual(builder.apply({ upserts: [second, node(blocks(3), 'running', live)] }), expected)

  const settled = node([{ kind: 'reasoning', text: 'Thinking' }, ...blocks(3)], 'settled', [{ event: {
    ...realAssistantMessage,
    data: { ...realAssistantMessage.data, stream: [
      { type: 'chunk', time: 45, chunk: { type: 'reasoning-delta', index: 1, text: 'Thinking' } },
      { type: 'text-chunks', index: 0, time0: 55, dt: [100, 100], texts: chunks.map((chunk) => chunk.text) },
    ] },
  } }], 30)
  const replayed = ['tool', 'Before', 'steering', '\n\nFirst reply', 'steering', '\n\nSecond reply']
  assert.deepEqual(builder.apply({ upserts: [settled] }), expected)
  assert.deepEqual(definition.create().replace({ nodes: [first, second, tool(8), settled] }), replayed)

  // A reconnect may assign every live chunk a seq after the steering rows.
  const reconnected = node(blocks(3), 'running', live.map(({ event }, index) => ({ event: { ...event, seq: 30 + index / 10 } })), 30)
  assert.deepEqual(definition.create().replace({ nodes: [first, second, tool(8), reconnected] }), replayed)

  // A retry drops prior stream content and the extra rows derived from it.
  const restarted = node([{ kind: 'text', text: chunks[2].text }], 'running', [live[0], { event: { type: 'llm/retry' } }, live[2]])
  assert.deepEqual(builder.apply({ upserts: [restarted] }), ['tool', 'steering', 'steering', '\n\nSecond reply'])
})

test('isSyntheticToolCallPairing identifies only empty-stream tool-call-only assistant messages', () => {
  const { exportsObj } = loadClient()
  assert.equal(typeof exportsObj.isSyntheticToolCallPairing, 'function')
  assert.equal(exportsObj.isSyntheticToolCallPairing(syntheticPairing), true)
  assert.equal(exportsObj.isSyntheticToolCallPairing(realAssistantMessage), false)
  assert.equal(exportsObj.isSyntheticToolCallPairing({
    ...syntheticPairing,
    data: { ...syntheticPairing.data, stream: [{ type: 'chunk' }] },
  }), false, 'non-empty stream is a real assistant message')
  assert.equal(exportsObj.isSyntheticToolCallPairing({
    ...syntheticPairing,
    data: {
      ...syntheticPairing.data,
      message: {
        ...syntheticPairing.data.message,
        content: [
          { type: 'text', text: 'hi' },
          { type: 'tool-call', id: 'toolu_1', name: 'bash', arguments: '{}' },
        ],
      },
    },
  }), false, 'message containing text is not synthetic tool-call-only')
  assert.equal(exportsObj.isSyntheticToolCallPairing({
    ...syntheticPairing,
    data: { ...syntheticPairing.data, message: { ...syntheticPairing.data.message, content: [] } },
  }), false, 'empty content is not synthetic tool-call-only')
  assert.equal(exportsObj.isSyntheticToolCallPairing({ type: 'tool/call', data: {} }), false)
})

test('client filters synthetic tool-call pairing events when assistant-step is already registered', () => {
  const events = createFakeEventRegistry()
  events.register(assistantStepDef())
  const before = events.refreshCount

  const { exportsObj, ctx, cleanups } = loadClient({
    injectCb: (fn) => {
      const injectedCtx = {
        uiConversation: { events },
        effect: (eff) => {
          const dispose = eff()
          if (typeof dispose === 'function') cleanups.push(dispose)
          return dispose
        },
      }
      fn(injectedCtx)
    },
  })
  exportsObj.apply(ctx)

  const matchers = [...events.forEvent('assistant/message')]
  assert.equal(matchers.length, 1)
  assert.equal(matchers[0].match(syntheticPairing), null, 'synthetic pairing must not settle assistant-step')
  assert.deepEqual(matchers[0].match(realAssistantMessage), { id: '22:1', role: 'update' }, 'real assistant/message must still settle')
  assert.equal(events.refreshCount, before + 1, 'refresh runs once when patching')

  for (const dispose of cleanups) dispose()
  const restored = [...events.forEvent('assistant/message')]
  assert.deepEqual(restored[0].match(syntheticPairing), { id: '22:1', role: 'update' }, 'dispose restores original matcher')
})

test('client filters synthetic tool-call pairing events when assistant-step registers later', () => {
  const events = createFakeEventRegistry()
  const { exportsObj, ctx } = loadClient({
    injectCb: (fn) => fn({ uiConversation: { events }, effect: (eff) => eff() }),
  })
  exportsObj.apply(ctx)
  assert.equal(events.refreshCount, 0)

  events.register(assistantStepDef())
  const matchers = [...events.forEvent('assistant/message')]
  assert.equal(matchers.length, 1)
  assert.equal(matchers[0].match(syntheticPairing), null)
  assert.deepEqual(matchers[0].match(realAssistantMessage), { id: '22:1', role: 'update' })
  assert.equal(events.refreshCount, 2, 'register refreshes once, patch refreshes once (no loop)')
})

test('client filter degrades safely when uiConversation.events internals are absent', () => {
  const { exportsObj, ctx } = loadClient({
    injectCb: (fn) => fn({ uiConversation: { events: {} }, effect: (eff) => eff() }),
  })
  assert.doesNotThrow(() => exportsObj.apply(ctx))
})

test('client filter also wraps function-style definition.match when no table exists', () => {
  const events = createFakeEventRegistry()
  const fnDef = {
    kind: 'assistant-step',
    match: (ev) => (ev.type === 'assistant/message' ? { id: '22:1', role: 'update' } : null),
  }
  events.register(fnDef)
  const { exportsObj, ctx } = loadClient({
    injectCb: (fn) => fn({ uiConversation: { events }, effect: (eff) => eff() }),
  })
  exportsObj.apply(ctx)
  assert.equal(events.definitions.get('assistant-step').match(syntheticPairing), null)
  assert.deepEqual(events.definitions.get('assistant-step').match(realAssistantMessage), { id: '22:1', role: 'update' })
})

// --- Host paragraph separation between Claude API messages in one step ------
const mockCtx = () => ({ logger: { info() {}, warn() {} }, get: () => undefined })
const opts = { provider: 'claude-code', model: 'sonnet', messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }] }

async function collectText(events) {
  const queryImpl = () => (async function* () { for (const e of events) yield e })()
  let out = ''
  for await (const c of streamClaudeChunks(mockCtx(), opts, { resumeChain: false, queryImpl, showToolProgress: false, narrateBuiltinTools: false })) {
    if (c.type === 'text-delta') out += c.text
  }
  return out
}

test('partial-streamed text across two API messages in one step gets a paragraph break', async () => {
  const text = await collectText([
    { type: 'stream_event', session_id: 's1', event: { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 1 } } } },
    { type: 'stream_event', session_id: 's1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'First ' } } },
    { type: 'stream_event', session_id: 's1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'message.' } } },
    { type: 'assistant', session_id: 's1', message: { id: 'msg_1', content: [{ type: 'text', text: 'First message.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'date' } }] } },
    { type: 'user', session_id: 's1', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '12:00', is_error: false }] } },
    { type: 'stream_event', session_id: 's1', event: { type: 'message_start', message: { id: 'msg_2', usage: { input_tokens: 1 } } } },
    { type: 'stream_event', session_id: 's1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Second message.' } } },
    { type: 'assistant', session_id: 's1', message: { id: 'msg_2', content: [{ type: 'text', text: 'Second message.' }] } },
    { type: 'result', subtype: 'success', session_id: 's1', result: 'Second message.', usage: { input_tokens: 1, output_tokens: 1 } },
  ])
  assert.equal(text, 'First message.\n\nSecond message.')
})

test('whole-message text across two API messages in one step gets a paragraph break', async () => {
  const text = await collectText([
    { type: 'assistant', session_id: 's1', message: { id: 'msg_1', content: [{ type: 'text', text: 'First message.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'date' } }] } },
    { type: 'user', session_id: 's1', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '12:00', is_error: false }] } },
    { type: 'assistant', session_id: 's1', message: { id: 'msg_2', content: [{ type: 'text', text: 'Second message.' }] } },
    { type: 'result', subtype: 'success', session_id: 's1', result: 'Second message.', usage: { input_tokens: 1, output_tokens: 1 } },
  ])
  assert.equal(text, 'First message.\n\nSecond message.')
})

test('paragraph break does not multiply existing trailing newlines', async () => {
  const doubleNl = await collectText([
    { type: 'assistant', session_id: 's1', message: { id: 'msg_1', content: [{ type: 'text', text: 'First.\n\n' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'date' } }] } },
    { type: 'user', session_id: 's1', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '12:00', is_error: false }] } },
    { type: 'assistant', session_id: 's1', message: { id: 'msg_2', content: [{ type: 'text', text: 'Second.' }] } },
    { type: 'result', subtype: 'success', session_id: 's1', result: 'Second.', usage: { input_tokens: 1, output_tokens: 1 } },
  ])
  assert.equal(doubleNl, 'First.\n\nSecond.')

  const singleNl = await collectText([
    { type: 'assistant', session_id: 's1', message: { id: 'msg_1', content: [{ type: 'text', text: 'First.\n' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'date' } }] } },
    { type: 'user', session_id: 's1', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '12:00', is_error: false }] } },
    { type: 'assistant', session_id: 's1', message: { id: 'msg_2', content: [{ type: 'text', text: 'Second.' }] } },
    { type: 'result', subtype: 'success', session_id: 's1', result: 'Second.', usage: { input_tokens: 1, output_tokens: 1 } },
  ])
  assert.equal(singleNl, 'First.\n\nSecond.')
})
