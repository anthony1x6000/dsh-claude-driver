// Mirror Claude Code's own subagents into DSH child sessions.
//
// WHY
// ---
// A `claude-code` turn runs its subagents INSIDE the CLI process it spawns for
// the step (the Agent/Task tool). DSH only knows Sessions, and the framework's
// out-of-process subagent provider deliberately publishes no local child, so a
// Claude subagent used to leave exactly two traces: the launching tool card and
// a `claude-task` job. Nothing showed WHAT the subagent did and nothing could be
// opened in the session navigator.
//
// WHAT
// ----
// `forwardSubagentText` makes the SDK forward a subagent's conversation as
// ordinary messages carrying `parent_tool_use_id` (the launching tool_use id).
// Every launch then becomes a real DSH child Session:
//
//   parent  ← `subagent/catalog` row (label, one-shot mode)
//   child   ← `subagent/descriptor`, an open turn/step, the delegation prompt
//             as its user message, the forwarded assistant/tool traffic, and a
//             closing `turn/end` when the launch's result (or its background
//             task notification) arrives.
//
// The child is registered with the persistence backend before its first event
// through the session data service (the backend routes live events by session
// id), so it is an ordinary stored session that can be opened later. Once
// stored and closed it is detached from the live store, so the catalog shows it
// as inactive instead of running forever; a live-only session (no persistence
// backend) is left in the store instead of being lost.
//
// FAILURE POLICY
// --------------
// A mirror must never fail the turn it decorates. A missing session service, a
// rejected append, an unfamiliar message shape or a detached session is logged
// and skipped; the Claude turn itself is unaffected.

import { randomUUID } from 'node:crypto'

/** Tool names Claude Code uses to start a subagent. */
export const CLAUDE_SUBAGENT_TOOLS = new Set(['Agent', 'Task'])

/** The mirror writes one turn with one step, like a Claude turn is one DSH step. */
const TURN = 1
const STEP = 1
const PROVIDER = 'claude-code'

/** Claude's "started in the background" metadata — not the subagent's report. */
const BACKGROUND_LAUNCH = /async agent launched|working in the background|agent is working in the background/iu

const message = (value) => String(value?.message ?? value)

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : '')).join('')
}

/** Claude tool_result content → DSH tool-role content blocks (text only). */
function resultBlocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return []
  return content.flatMap((part) => (part?.type === 'text' && typeof part.text === 'string'
    ? [{ type: 'text', text: part.text }]
    : []))
}

/** Claude assistant content → DSH assistant content blocks. */
function assistantBlocks(content) {
  const blocks = []
  for (const block of content ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text !== '') {
      blocks.push({ type: 'text', text: block.text })
    } else if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking !== '') {
      blocks.push({ type: 'reasoning', text: block.thinking })
    } else if (block?.type === 'tool_use' && typeof block.id === 'string') {
      blocks.push({ type: 'tool-call', id: block.id, name: String(block.name ?? 'tool'), arguments: JSON.stringify(block.input ?? {}) })
    }
  }
  return blocks
}

/** One best-effort session append; returns the committed event or undefined. */
function write(logger, session, type, data, opts) {
  if (!session || typeof session.append !== 'function') return undefined
  try {
    return opts === undefined ? session.append(type, data) : session.append(type, data, opts)
  } catch (error) {
    logger?.warn?.(`claude-driver: subagent mirror "${type}" not appended: ${message(error)}`)
    return undefined
  }
}

/** Slug-free display label for one launch, matching the catalog's label field. */
function launchLabel(toolUse) {
  const input = toolUse?.input ?? {}
  const candidate = typeof input.description === 'string' && input.description.trim() !== ''
    ? input.description
    : typeof input.subagent_type === 'string' && input.subagent_type.trim() !== ''
      ? input.subagent_type
      : undefined
  return candidate?.trim() ?? 'subagent'
}

function launchPrompt(toolUse) {
  const prompt = toolUse?.input?.prompt
  return typeof prompt === 'string' && prompt.trim() !== '' ? prompt : launchLabel(toolUse)
}

/**
 * Create the live child session for one mirrored subagent.
 *
 * In DSH 0.3 the session data service owns the durable header and, when a
 * persistence backend is mounted, the write handle. The session store prepares
 * a Session from those data and publishes it with enter/announce, so the
 * mirror owns the detach disposer: a finished subagent must stop reading as
 * "running". A live-only session (no persistence backend) stays in the store.
 *
 * @returns the session plus its detach disposer when it is durably stored.
 */
async function openChild(ctx, logger, parentSession) {
  const store = ctx?.get?.('sessions')
  const sessionData = ctx?.get?.('sessionData')
  if (
    !store
    || typeof store.prepare !== 'function'
    || typeof store.enter !== 'function'
    || typeof store.announce !== 'function'
    || !sessionData
    || typeof sessionData.create !== 'function'
  ) return undefined
  let data
  let closed = false
  const closeData = () => {
    if (closed || typeof data?.close !== 'function') return undefined
    closed = true
    try {
      const closing = data.close()
      if (closing !== undefined && typeof closing.then === 'function') {
        return Promise.resolve(closing).catch((error) => {
          logger?.warn?.(`claude-driver: subagent mirror session not closed: ${message(error)}`)
        })
      }
      return closing
    } catch (error) {
      logger?.warn?.(`claude-driver: subagent mirror session not closed: ${message(error)}`)
      return undefined
    }
  }
  try {
    // Mirrors the agent loop's order: sessionData.create registers the stored
    // header (and persistence writer) before prepare/enter/announce, so no
    // event can be routed to an id the persistence backend does not own yet.
    data = await sessionData.create(randomUUID(), childMeta(parentSession))
    const session = store.prepare(data, { mode: 'create' })
    await data.flush()
    // A mounted persistence backend makes the created header durable; without
    // it the session is live-only and must not be detached when it closes.
    const stored = typeof ctx?.get?.('sessionPersistence')?.create === 'function'
    const dispose = ctx.effect(function* () {
      yield store.enter(session)
      yield closeData
      store.announce(session)
    }, 'claude-driver: mirrored subagent session')
    return { session, dispose: stored ? dispose : undefined }
  } catch (error) {
    logger?.warn?.(`claude-driver: subagent mirror session not opened: ${message(error)}`)
    await closeData()
    return undefined
  }
}

function childMeta(parentSession) {
  const cwd = parentSession?.header?.cwd
  return {
    parentSession: parentSession?.id,
    origin: 'subagent',
    ...(cwd === undefined ? {} : { cwd }),
  }
}

/**
 * Start mirroring one Claude subagent launch.
 * @returns the launch record, or undefined when the mirror is unavailable.
 */
async function startLaunch(mirror, parentSession, toolUse, sourceMessage) {
  if (!toolUse?.id || mirror.launches.has(toolUse.id)) return undefined
  const opened = await openChild(mirror.ctx, mirror.logger, parentSession)
  if (opened === undefined) return undefined
  const { session: child, dispose } = opened
  const label = launchLabel(toolUse)
  const input = toolUse.input ?? {}
  const model = typeof input.model === 'string' && input.model !== ''
    ? input.model
    : typeof sourceMessage?.message?.model === 'string' && sourceMessage.message.model !== ''
      ? sourceMessage.message.model
      : PROVIDER
  const launch = {
    toolUseId: toolUse.id,
    label,
    model,
    child,
    parent: parentSession,
    dispose,
    closed: false,
    calls: new Map(),
    seenAssistant: new Set(),
    seenResults: new Set(),
    taskId: undefined,
    sawText: false,
  }
  mirror.launches.set(toolUse.id, launch)
  write(mirror.logger, child, 'subagent/descriptor', { version: 3, mode: 'one-shot', provider: PROVIDER, label })
  write(mirror.logger, child, 'turn/start', { turn: TURN })
  write(mirror.logger, child, 'step/start', { turn: TURN, step: STEP })
  write(
    mirror.logger,
    child,
    'user/message',
    { id: randomUUID(), role: 'user', content: [{ type: 'text', text: launchPrompt(toolUse) }], source: { kind: 'user' } },
    { surfaceOp: 'append' },
  )
  write(mirror.logger, parentSession, 'subagent/catalog', {
    version: 1,
    childId: child.id,
    childCreatedAt: Number.isFinite(child.header?.createdAt) ? child.header.createdAt : Date.now(),
    mode: 'one-shot',
    label,
  })
  return launch
}

/** A launch that never received its own result stays readable, then closes. */
function closeLaunch(mirror, launch, { completed, text }) {
  if (launch.closed) return
  launch.closed = true
  if (typeof text === 'string' && text.trim() !== '' && !launch.sawText) {
    write(
      mirror.logger,
      launch.child,
      'assistant/message',
      {
        turn: TURN,
        step: STEP,
        message: {
          id: randomUUID(),
          role: 'assistant',
          source: { kind: 'model', provider: PROVIDER, model: launch.model },
          content: [{ type: 'text', text }],
        },
        stream: [],
      },
      { surfaceOp: 'append' },
    )
  }
  write(mirror.logger, launch.child, 'step/end', { turn: TURN, step: STEP })
  write(mirror.logger, launch.child, 'turn/end', { turn: TURN, reason: completed ? { kind: 'completed' } : { kind: 'interrupted' } })
  // A live-only session has no stored copy to fall back on: leave it in the
  // store instead of making it disappear.
  launch.dispose?.()
}

/** Forward one assistant message, nested launches included. */
async function ingestAssistant(mirror, msg) {
  const parentId = msg?.parent_tool_use_id
  const launch = parentId == null ? undefined : mirror.launches.get(parentId)
  if (launch === undefined || launch.closed) return
  const rawId = typeof msg?.message?.id === 'string' ? msg.message.id : undefined
  const id = rawId ?? randomUUID()
  if (launch.seenAssistant.has(id)) return
  launch.seenAssistant.add(id)
  const blocks = assistantBlocks(msg.message?.content)
  if (blocks.length > 0) {
    if (blocks.some((block) => block.type === 'text')) launch.sawText = true
    write(
      mirror.logger,
      launch.child,
      'assistant/message',
      {
        turn: TURN,
        step: STEP,
        message: {
          id,
          role: 'assistant',
          source: { kind: 'model', provider: PROVIDER, model: launch.model },
          content: blocks,
        },
        stream: [],
      },
      { surfaceOp: 'append' },
    )
  }
  for (const block of msg.message?.content ?? []) {
    if (block?.type !== 'tool_use' || typeof block.id !== 'string') continue
    const event = write(mirror.logger, launch.child, 'tool/call', {
      turn: TURN,
      step: STEP,
      callId: block.id,
      name: String(block.name ?? 'tool'),
      arguments: JSON.stringify(block.input ?? {}),
    })
    if (event !== undefined) launch.calls.set(block.id, event.seq)
    // A subagent may start subagents of its own: mirror them under it.
    if (CLAUDE_SUBAGENT_TOOLS.has(block.name)) await startLaunch(mirror, launch.child, block, msg)
  }
}

/** Forward a subagent's tool results, and close a launch on its own result. */
function ingestUser(mirror, msg) {
  const parentId = msg?.parent_tool_use_id
  if (parentId != null) {
    const launch = mirror.launches.get(parentId)
    if (launch === undefined || launch.closed) return
    const messageId = typeof msg?.message?.id === 'string' ? msg.message.id : undefined
    for (const block of msg?.message?.content ?? []) {
      if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
      const callSeq = launch.calls.get(block.tool_use_id)
      if (callSeq === undefined) continue
      const key = `${messageId ?? 'anonymous'}:${block.tool_use_id}`
      if (launch.seenResults.has(key)) continue
      launch.seenResults.add(key)
      write(
        mirror.logger,
        launch.child,
        'tool/result',
        {
          turn: TURN,
          step: STEP,
          message: {
            id: randomUUID(),
            role: 'tool',
            source: { kind: 'tool', callId: block.tool_use_id },
            toolCallId: block.tool_use_id,
            content: resultBlocks(block.content),
            ...(block.is_error === true ? { isError: true } : {}),
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [callSeq] },
      )
    }
    return
  }
  for (const block of msg?.message?.content ?? []) {
    if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
    const launch = mirror.launches.get(block.tool_use_id)
    if (launch === undefined || launch.closed) continue
    const text = textOf(block.content)
    // A background launch answers with "started" metadata, not a report: the
    // subagent is still running, so the mirror stays open for its notification.
    if (BACKGROUND_LAUNCH.test(text)) continue
    closeLaunch(mirror, launch, { completed: block.is_error !== true, text: block.is_error === true ? undefined : text })
  }
}

/** Background-task bookkeeping: remember the task id, close on its outcome. */
function ingestSystem(mirror, msg) {
  if (msg?.subtype === 'task_started') {
    const launch = mirror.launches.get(msg.tool_use_id)
    if (launch !== undefined && typeof msg.task_id === 'string' && msg.task_id !== '') launch.taskId = msg.task_id
    return
  }
  if (msg?.subtype !== 'task_notification') return
  const direct = mirror.launches.get(msg.tool_use_id)
  const launch = direct ?? [...mirror.launches.values()].find((candidate) => candidate.taskId !== undefined && candidate.taskId === msg.task_id)
  if (launch === undefined || launch.closed) return
  closeLaunch(mirror, launch, {
    completed: msg.status === 'completed',
    text: launch.sawText || typeof msg.summary !== 'string' ? undefined : msg.summary,
  })
}

/**
 * Build one run's mirror.
 * @param options - `{ ctx, parentSession, logger }`; the parent Session is the
 *   turn's own Session that receives the catalog rows.
 * @returns the mirror's message sinks plus its close-out.
 */
export function createSubagentMirror({ ctx, parentSession, logger } = {}) {
  const mirror = {
    ctx,
    logger: logger ?? ctx?.logger,
    parentSession,
    launches: new Map(),
    /** One SDK assistant message (top-level or forwarded from a subagent). */
    async noteAssistantMessage(msg) {
      try {
        if (msg?.type !== 'assistant') return
        if (msg.parent_tool_use_id == null) {
          // Top-level: starting a subagent is what creates a mirror.
          for (const block of msg?.message?.content ?? []) {
            if (block?.type === 'tool_use' && CLAUDE_SUBAGENT_TOOLS.has(block.name)) await startLaunch(mirror, parentSession, block, msg)
          }
        } else {
          await ingestAssistant(mirror, msg)
        }
      } catch (error) {
        mirror.logger?.warn?.(`claude-driver: subagent mirror ignored an assistant message: ${message(error)}`)
      }
    },
    /** One SDK user message (subagent tool results, or a launch's own result). */
    noteUserMessage(msg) {
      try {
        if (msg?.type !== 'user') return
        ingestUser(mirror, msg)
      } catch (error) {
        mirror.logger?.warn?.(`claude-driver: subagent mirror ignored a user message: ${message(error)}`)
      }
    },
    /** One SDK system message (background-task lifecycle). */
    noteSystemMessage(msg) {
      try {
        ingestSystem(mirror, msg)
      } catch (error) {
        mirror.logger?.warn?.(`claude-driver: subagent mirror ignored a system message: ${message(error)}`)
      }
    },
    /** Close every mirror this run still holds open. */
    finishAll() {
      for (const launch of [...mirror.launches.values()]) {
        try {
          closeLaunch(mirror, launch, { completed: false })
        } catch (error) {
          mirror.logger?.warn?.(`claude-driver: subagent mirror could not close a launch: ${message(error)}`)
        }
      }
    },
  }
  return mirror
}
