// Code-level mapping of Claude Code's native state into DSH and back.
//
// Claude Code keeps its own tools on a claude-code turn. T3 Code does the same:
// its adapter translates the few native surfaces that need host UI instead of
// asking the model to call host tools (AskUserQuestion -> user-input request,
// ExitPlanMode -> proposed plan, TodoWrite -> todo list). The driver already
// mirrors native tool calls onto DSH cards; this module adds the two native
// surfaces DSH can represent directly, plus the reverse goal controls:
//
//   AskUserQuestion -> ctx.userQuestions.ask(...) -> updatedInput.answers
//   SDK active_goal messages -> DSH's goal row (display only, never armed)
//   DSH goal rounds / edit / clear / pause -> Claude's native /goal
//
// The question conversion follows Claude's own input/output shape: questions
// are keyed by their text in the SDK answer object, and multi-select labels are
// comma-joined.

function unwrapRecord(value) {
  if (value !== null && typeof value === 'object' && value.type === 'record' && value.value !== null && typeof value.value === 'object') {
    return value.value
  }
  return value
}

/**
 * Convert Claude Code's native AskUserQuestion input into the DSH
 * user-questions request, keeping the native question text so the answer can be
 * mapped back.
 *
 * @param {unknown} input native `AskUserQuestion` tool input.
 * @returns {{questions: Array<object>, native: Array<{id: string, question: string}>}}
 */
export function mapNativeAskUserQuestionInput(input) {
  const value = unwrapRecord(input)
  const raw = value !== null && typeof value === 'object' && Array.isArray(value.questions) ? value.questions : []
  const questions = []
  const native = []
  raw.forEach((entry, index) => {
    if (entry === null || typeof entry !== 'object') return
    const question = typeof entry.question === 'string' ? entry.question.trim() : ''
    if (!question) return
    const header = typeof entry.header === 'string' && entry.header.trim() ? entry.header.trim() : `Question ${index + 1}`
    const options = Array.isArray(entry.options)
      ? entry.options.flatMap((option) => {
        if (option === null || typeof option !== 'object') return []
        const label = typeof option.label === 'string' ? option.label.trim() : ''
        if (!label) return []
        const description = typeof option.description === 'string' && option.description.trim()
          ? option.description.trim()
          : label
        return [{ label, description }]
      })
      : []
    const id = `claude-question-${index}`
    questions.push({ id, question, header, options, multiSelect: entry.multiSelect === true })
    native.push({ id, question })
  })
  return { questions, native }
}

/**
 * Turn the DSH answer batch back into Claude's `updatedInput.answers` map
 * (question text -> selected labels, comma-joined, with free text appended).
 *
 * @param {Array<{id: string, question: string}>} native mapping from mapNativeAskUserQuestionInput.
 * @param {{answers?: Array<{id: string, selected?: string[], custom?: string}>} | undefined} answer DSH result.
 */
export function mapNativeAskUserQuestionAnswers(native, answer) {
  const byId = new Map()
  for (const item of answer?.answers ?? []) {
    if (item !== null && typeof item === 'object' && typeof item.id === 'string') byId.set(item.id, item)
  }
  const answers = {}
  for (const question of native) {
    const item = byId.get(question.id)
    const parts = []
    for (const label of item?.selected ?? []) if (typeof label === 'string' && label) parts.push(label)
    if (typeof item?.custom === 'string' && item.custom.trim()) parts.push(item.custom.trim())
    answers[question.question] = parts.join(', ')
  }
  return answers
}

/** Resolve the live DSH agent owning a Claude run. */
function resolveAgent(ctx, sessionId) {
  const agents = ctx?.get?.('agents')
  if (!agents) return undefined
  try {
    return (sessionId === undefined ? undefined : agents.get?.(sessionId)) ?? agents.currentInitiator?.()
  } catch {
    return undefined
  }
}

/** Maximum native Claude goal condition length (Claude Code `/goal`). */
export const MAX_NATIVE_GOAL_CHARS = 4000

let mirroringNativeGoal = 0

/** Whether DSH goal mutations in the current task originate from Claude state. */
export function isMirroringNativeGoal() {
  return mirroringNativeGoal > 0
}

/**
 * Mirror one SDK `active_goal` message into DSH's current goal.
 *
 * The DSH goal is deliberately disarmed: Claude Code runs the goal loop
 * itself, and DSH's goal-round driver would otherwise send a second round for
 * the same objective. Only the objective and completion state are mirrored;
 * DSH pause/clear controls are forwarded to Claude separately.
 *
 * @param {object} ctx Cordis context with `agents` and `goals` services.
 * @param {{sessionId?: string, value: {condition: string} | null, logger?: object}} input
 * @returns {boolean} whether a DSH goal mutation happened.
 */
export function mirrorNativeGoal(ctx, input = {}) {
  // Goal-change listeners must not route a mirror-originated edit/create back
  // into Claude. The guard is synchronous, matching goal-service emission.
  mirroringNativeGoal += 1
  try {
    return mirrorNativeGoalInner(ctx, input)
  } finally {
    mirroringNativeGoal -= 1
  }
}

function mirrorNativeGoalInner(ctx, { sessionId, value, logger } = {}) {
  const goals = ctx?.get?.('goals')
  if (!goals) return false
  const agent = resolveAgent(ctx, sessionId)
  if (!agent) return false
  try {
    const current = goals.get?.(agent)
    if (value === null || value === undefined) {
      // A paused DSH goal is an intentional local state (often on its way to a
      // native `/goal clear`). Native completion must not erase its objective
      // or prevent the pending `/goal resume` from restarting it.
      if (!current || current.phase === 'complete' || current.phase === 'paused') return false
      goals.complete(agent, { id: current.id, revision: current.revision })
      return true
    }
    const condition = typeof value.condition === 'string' ? value.condition.trim() : ''
    if (!condition) return false
    if (!current || current.phase === 'complete') {
      // create() arms DSH's automatic round driver. Disarm in the same task,
      // before the driver can observe a quiescent agent; this run is still
      // active, so no goal round can be queued in this window.
      goals.create(agent, { objective: condition })
      goals.disarm(agent)
      return true
    }
    let ref = { id: current.id, revision: current.revision }
    if (current.objective !== condition) {
      const edited = goals.edit(agent, ref, { objective: condition })
      ref = { id: edited.id, revision: edited.revision }
    }
    if (goals.get?.(agent)?.activation !== 'disarmed') goals.disarm(agent)
    return true
  } catch (error) {
    logger?.warn?.(`claude-driver: could not mirror the native Claude goal into DSH: ${String(error?.message ?? error)}`)
    return false
  }
}

/** Whether this turn's bridge lets Claude change the DSH goal, so DSH owns the goal row. */
export function bridgeOwnsGoal(bridge) {
  if (bridge?.goalsLive === false) return false
  return bridge?.bridgedNames?.has('create_goal') === true || bridge?.bridgedNames?.has('update_goal') === true
}

/** Extract the messages that belong to the current prompt. */
function promptTail(messages, mode) {
  const list = Array.isArray(messages) ? messages : []
  if (mode === 'resume') {
    let start = list.length
    while (start > 0 && list[start - 1]?.role !== 'assistant') start -= 1
    return list.slice(start)
  }
  return list
}

/**
 * The one automatic goal round as a native `/goal` prompt, when the current
 * request consists of nothing but that round. The local goal-round prompt is
 * replaced (not wrapped) so Claude sees exactly the slash command.
 *
 * @param {object} ctx Cordis context with `agents` and `goals` services.
 * @param {object} input conversion context.
 * @param {object} input.options current llm/stream options.
 * @param {object} input.basePlan untouched planPrompt result.
 * @param {string} [input.sessionId] DSH session id owning the turn.
 * @param {object|null} [input.bridge] actual tool bridge for this turn.
 * @param {object} [input.settings] driver settings.
 * @param {boolean} [input.internal] internal (title/compaction) call.
 * @param {boolean} [input.disarm] disarm the DSH goal on success (false probes only).
 * @returns {object} the converted plan, or basePlan unchanged.
 */
export function nativeGoalRoundPlan(ctx, {
  options,
  basePlan,
  sessionId,
  bridge,
  settings = {},
  internal = false,
  disarm = true,
  logger,
} = {}) {
  if (!basePlan || internal || settings.mapNativeGoals === false) return basePlan
  if (bridgeOwnsGoal(bridge)) return basePlan

  const mode = basePlan.mode
  if (mode !== 'fresh' && mode !== 'resume') return basePlan
  const tail = promptTail(options?.messages, mode).filter((message) => message?.role !== 'system')
  if (tail.length !== 1) return basePlan
  const message = tail[0]
  const source = message?.source
  if (message?.role !== 'user' || source?.kind !== 'goal') return basePlan
  if (!Number.isInteger(source.round) || source.round <= 0) return basePlan

  const goals = ctx?.get?.('goals')
  if (!goals || typeof goals.get !== 'function') return basePlan
  const agent = resolveAgent(ctx, sessionId)
  if (!agent) return basePlan
  let goal
  try {
    goal = goals.get(agent)
  } catch (error) {
    logger?.warn?.(`claude-driver: could not read the goal for native routing: ${String(error?.message ?? error)}`)
    return basePlan
  }
  if (!goal || goal.phase !== 'active' || goal.id !== source.goalId || goal.revision !== source.revision) return basePlan

  const objective = typeof goal.objective === 'string' ? goal.objective.trim() : ''
  if (!objective || objective.length > MAX_NATIVE_GOAL_CHARS) return basePlan

  // The DSH goal-round driver must not queue a second round once Claude owns
  // the goal. Keep this after validation so a failure leaves the local driver
  // armed and working exactly as before.
  if (disarm) {
    try {
      if (goal.activation !== 'disarmed') goals.disarm(agent)
    } catch (error) {
      logger?.warn?.(`claude-driver: could not hand the DSH goal to Claude Code: ${String(error?.message ?? error)}`)
      return basePlan
    }
  }

  const prompt = `/goal ${objective}`
  return { ...basePlan, prompt, segments: [prompt] }
}

/**
 * Whether the prompt ends in an automatic DSH goal round. Independent of the
 * single-message shape check in nativeGoalRoundPlan: used to choose the
 * local-goal-tools fallback when a goal round cannot be replaced by `/goal`.
 *
 * @param {object} options current llm/stream options.
 * @returns {boolean}
 */
export function hasGoalRoundPrompt(options) {
  const messages = Array.isArray(options?.messages) ? options.messages : []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role === 'system') continue
    if (message?.role !== 'user') return false
    const source = message.source
    return source?.kind === 'goal' && Number.isInteger(source.round) && source.round > 0
  }
  return false
}

/**
 * Whether the prompt ends in a message the human typed directly. Such a turn
 * can ask for a goal ("set a goal ...") that only the DSH goal tools can create.
 *
 * @param {object} options current llm/stream options.
 * @returns {boolean}
 */
export function hasDirectHumanPrompt(options) {
  const messages = Array.isArray(options?.messages) ? options.messages : []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role === 'system') continue
    if (message?.role !== 'user') return false
    return message.source?.kind === 'user'
  }
  return false
}

/** One streamed SDK user message carrying a native `/goal` control. */
export function nativeGoalControlMessage(text) {
  return {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    priority: 'next',
  }
}

/**
 * Build the DSH goal-change listener that forwards local console controls to
 * Claude Code. Create/resume are driven by the round prompt (see
 * nativeGoalRoundPlan); edit/clear/pause need an explicit native command.
 *
 * @param {object} input listener dependencies.
 * @param {object} input.ctx Cordis context with `agents` and `goals`.
 * @param {object} input.settings driver settings.
 * @param {(agent: object) => boolean} input.isClaudeAgent whether this DSH agent routes through Claude.
 * @param {(agent: object, prompt: string) => boolean} input.pushControl stream a command into a live query.
 * @param {(agent: object, prompt: string, isCurrent: () => boolean) => void} input.scheduleControl queue an idle native query.
 * @param {() => boolean} [input.isMirroring] mirror-originated mutation guard.
 * @param {object} [input.logger] logger.
 * @returns {(event: {agent?: object, change?: object}) => void}
 */
export function createNativeGoalChangeHandler({
  ctx,
  settings = {},
  isClaudeAgent,
  pushControl,
  scheduleControl,
  isMirroring = isMirroringNativeGoal,
  logger = ctx?.logger,
} = {}) {
  const generations = new WeakMap()
  const warn = (message) => logger?.warn?.(`claude-driver: ${message}`)

  return function onNativeGoalChange({ agent, change } = {}) {
    if (!agent || !change) return
    if (settings.mapNativeGoals === false) return
    if (typeof isMirroring === 'function' && isMirroring()) return
    if (typeof isClaudeAgent === 'function' && !isClaudeAgent(agent)) return

    // Every mutation invalidates older queued controls: a clear/resume/edit
    // made after a pause/clear must not be undone by the stale native command.
    const generation = (generations.get(agent) ?? 0) + 1
    generations.set(agent, generation)
    const isCurrent = () => generations.get(agent) === generation
    const goals = ctx?.get?.('goals')

    const push = (prompt) => {
      if (typeof pushControl !== 'function') return false
      try {
        return pushControl(agent, prompt) === true
      } catch (error) {
        warn(`could not push native goal control "${prompt}": ${String(error?.message ?? error)}`)
        return false
      }
    }
    const schedule = (prompt) => {
      if (typeof scheduleControl !== 'function') return
      try {
        scheduleControl(agent, prompt, isCurrent)
      } catch (error) {
        warn(`could not schedule native goal control "${prompt}": ${String(error?.message ?? error)}`)
      }
    }

    if (change.operation === 'edit') {
      if (change.goal?.phase !== 'active') return
      const objective = typeof change.goal.objective === 'string' ? change.goal.objective.trim() : ''
      if (!objective || objective.length > MAX_NATIVE_GOAL_CHARS) {
        warn(`goal objective cannot be sent to Claude Code (empty or over ${MAX_NATIVE_GOAL_CHARS} characters)`)
        return
      }
      const prompt = `/goal ${objective}`
      if (push(prompt)) {
        // A live Claude query now owns the edited condition; stop any local
        // DSH round that may have been armed for the old objective.
        try {
          const current = goals?.get?.(agent)
          if (current?.phase === 'active' && current.activation === 'armed') goals.disarm(agent)
        } catch (error) {
          warn(`could not disarm the DSH goal after forwarding its edit: ${String(error?.message ?? error)}`)
        }
        return
      }
      // No live query to steer: re-arm an active/disarmed goal so the local
      // round driver asks for a round, which nativeGoalRoundPlan converts.
      try {
        const current = goals?.get?.(agent)
        if (current?.phase === 'active' && current.activation === 'disarmed') {
          goals.resume(agent, { id: current.id, revision: current.revision })
        }
      } catch (error) {
        warn(`could not re-arm the DSH goal after its edit: ${String(error?.message ?? error)}`)
      }
      return
    }

    if (change.operation === 'create') {
      // A live query takes the goal over, so disarm the DSH copy. Otherwise
      // leave it armed: DSH's round driver starts round 1 as soon as the agent
      // is idle, and nativeGoalRoundPlan turns that round into `/goal`.
      // Disarming here left the goal waiting for a manual resume.
      if (change.goal?.phase !== 'active') return
      const objective = typeof change.goal.objective === 'string' ? change.goal.objective.trim() : ''
      if (!objective || objective.length > MAX_NATIVE_GOAL_CHARS) {
        warn(`goal objective cannot be sent to Claude Code (empty or over ${MAX_NATIVE_GOAL_CHARS} characters)`)
        return
      }
      const prompt = `/goal ${objective}`
      if (!push(prompt)) return
      try {
        goals?.disarm?.(agent)
      } catch (error) {
        warn(`could not disarm the DSH goal after forwarding its creation: ${String(error?.message ?? error)}`)
      }
      return
    }

    if (change.operation === 'clear') {
      if (push('/goal clear')) return
      schedule('/goal clear')
      return
    }

    if (change.operation === 'pause') {
      // The goal-round driver cancels the live turn on pause. Clear native after
      // the agent is idle so the control query does not race that cancellation.
      schedule('/goal clear')
    }
    // resume/complete are driven by their goal rounds or by the native
    // mirror; only the generation bump above applies.
  }
}
