// Code-level mirroring of Claude Code's native state into DSH.
//
// Claude Code keeps its own tools on a claude-code turn. T3 Code does the same:
// its adapter translates the few native surfaces that need host UI instead of
// asking the model to call host tools (AskUserQuestion -> user-input request,
// ExitPlanMode -> proposed plan, TodoWrite -> todo list). The driver already
// mirrors native tool calls onto DSH cards; this module adds the two native
// surfaces DSH can represent directly:
//
//   AskUserQuestion -> ctx.userQuestions.ask(...) -> updatedInput.answers
//   SDK active_goal messages -> DSH's goal row (display only, never armed)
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

/**
 * Mirror one SDK `active_goal` message into DSH's current goal.
 *
 * The DSH goal is deliberately disarmed: Claude Code runs the goal loop
 * itself, and DSH's goal-round driver would otherwise send a second round for
 * the same objective. Only the objective and completion state are mirrored;
 * DSH's pause/resume controls are not forwarded to Claude.
 *
 * @param {object} ctx Cordis context with `agents` and `goals` services.
 * @param {{sessionId?: string, value: {condition: string} | null, logger?: object}} input
 * @returns {boolean} whether a DSH goal mutation happened.
 */
export function mirrorNativeGoal(ctx, { sessionId, value, logger } = {}) {
  const goals = ctx?.get?.('goals')
  if (!goals) return false
  const agent = resolveAgent(ctx, sessionId)
  if (!agent) return false
  try {
    const current = goals.get?.(agent)
    if (value === null || value === undefined) {
      if (!current || current.phase === 'complete') return false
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
