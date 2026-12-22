import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { resolveClaudeExecutable } from './claude-executable.js'
import { applyClaudePriority, claudeProcessEnv } from './claude-process.js'
import { createStallGuard } from './stall-guard.js'
import { createTaskLedger } from './task-ledger.js'
import { resolvePermissions } from './permission-sync.js'
import { BACKGROUND_DRAIN_MS, createGrace, followUpFailureNote, openEndedPrompt, renderBackgroundNote, startsClaudeTurn } from './background-tasks.js'
import { claudeAutoCompactEnv } from './context-autocompact.js'
import {
  formatStopNotice,
  isPlanLimitError,
  normalizeStopPercent,
  parseResetFromLimitText,
  usageGuard,
  usageSnapshotFromRateLimit,
} from './usage-guard.js'
import { createUsageWatch } from './usage-watch.js'

const NO_START_CAPABILITIES = Object.freeze({
  agentOptions: false,
  agentPreset: false,
  outputSchema: false,
  depthLimit: false,
})

function isEnterableDirectory(path) {
  try {
    if (!statSync(path).isDirectory()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

// Mirror of dsh-subagent's resolveChildCwd semantics: configured override, else
// the delegating parent session's workspace cwd; fail loud instead of silently
// binding the child to the harness launch directory.
function resolveChildCwd(configured, parentCwd) {
  if (configured !== undefined) {
    if (!isAbsolute(configured) || !isEnterableDirectory(configured)) {
      throw new Error(`claude-code provider: config cwd is not an accessible absolute directory: ${configured}`)
    }
    return configured
  }
  if (typeof parentCwd !== 'string' || !isEnterableDirectory(parentCwd)) {
    throw new Error('claude-code provider: no working directory — configure `cwd` or delegate from a parent session that has one')
  }
  return parentCwd
}

function promptText(request) {
  const blocks = Array.isArray(request?.prompt) ? request.prompt : []
  return blocks
    .map((block) => (block?.type === 'text' && block.text ? block.text : JSON.stringify(block)))
    .join('\n\n')
}

/**
 * The `claude-code` SubagentProvider (fills the seam reserved by the shipped
 * `tool-subagent-claude-code` preset row). One delegation = one official Claude
 * Agent SDK query. The result promise never rejects: cancellation settles as
 * `stopReason: 'aborted'`, failures as `'error'`, success as `'completed'`.
 *
 * `localAgent` is always `undefined` here by design, not a gap: this provider
 * spawns an out-of-process Claude Code CLI (a "remote" provider in
 * @deepseek-ai/dsh-subagent's terms), so there is no local DSH child
 * session/Agent to expose. Per that package's README ("远程提供方...返回
 * localAgent: undefined；由于没有本地 child 会话，其一次性运行不会进入基于
 * 追踪的枚举结果"), remote runs are therefore never enumerated by
 * list_agents/listChildren — the same documented limitation the framework
 * calls out for its other remote (ACP) provider. That is why a claude-code
 * delegation does not show up in a live agent-tracking UI and instead
 * surfaces only as this tool call's own result in the delegating session.
 */
export function createClaudeCodeProvider(settings = {}, ctx) {
  const config = {
    model: 'fable',
    // Unset: follows the delegating session's DSH permissions (permission-sync.js).
    permissionMode: undefined,
    followDshPermissions: true,
    // Unset on purpose: same as the main route (see DEFAULTS.maxTurns in index.js).
    maxTurns: undefined,
    effort: 'high',
    nice: 19,
    proxy: undefined,
    cwd: undefined,
    // Same explicit withhold list as the main route (e.g. ['Artifact'] to stop
    // the claude-artifacts MCP connector racing each delegated run's first
    // request). The driver's profile settings flow into this provider.
    disallowedTools: undefined,
    // Same as the main route: ignore Claude Code's own MCP config/connectors,
    // keeping the delegated run's tool block deterministic. Explicitly passed
    // mcpServers would still connect.
    strictMcpConfig: false,
    pathToClaudeCodeExecutable: undefined,
    // Same fix as the main-model takeover's `waitForBackgroundTasks` (see
    // background-tasks.js and CHANGELOG.md [0.3.0]): left at the SDK's
    // one-shot default, Claude Code kills its own `run_in_background` work
    // ~3-5s after this call's `result`, so a delegated run that kicked off
    // background work silently comes back incomplete — indistinguishable
    // from "delegation failed" from the caller's side. Sharing settings with
    // the main plugin config means a profile that already set these for the
    // main route gets the same behavior here for free. There is no hold
    // deadline (same reason as the main route: a timer can only end the wait
    // by killing the tasks); a legacy `backgroundTaskTimeoutMs` is ignored.
    waitForBackgroundTasks: true,
    // Same account-wide 5-hour stop as the main route (usage-guard.js).
    usageStopPercent: 95,
    weeklyStopPercent: 98,
    // How often the open child run refreshes the plan snapshot; same default as
    // the main route (usage-watch.js).
    usagePollMs: undefined,
    // Test seam: inject a fake SDK query (no network) via settings.queryImpl.
    queryImpl: undefined,
    ...settings,
  }
  const runQuery = typeof config.queryImpl === 'function' ? config.queryImpl : query
  return {
    name: 'claude-code',
    inheritsParentContext: false,
    capabilities: NO_START_CAPABILITIES,
    async start(request) {
      const controller = new AbortController()
      const onAbort = () => controller.abort()
      request?.signal?.addEventListener('abort', onAbort, { once: true })

      // DSH resolves the child workspace and passes it as `request.cwd`; the
      // parent session header is the fallback, with legacy `meta.cwd` last.
      const cwd = resolveChildCwd(
        config.cwd,
        request?.cwd ?? request?.parent?.session?.header?.cwd ?? request?.parent?.session?.meta?.cwd,
      )
      let disposal
      const runId = `claude-code-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
      // Account-wide usage stop: refusing the child is part of stopping every
      // Claude turn, not just the main model's.
      const stopPercent = normalizeStopPercent(config.usageStopPercent)
      if (stopPercent !== null && usageGuard.stopped()) {
        const notice = formatStopNotice(usageGuard.state(), { stopAtPercent: stopPercent, blocked: true })
        return {
          id: runId,
          localAgent: undefined,
          result: Promise.resolve({ output: [{ type: 'text', text: notice }], stopReason: 'error', diagnostic: notice }),
          dispose() { return Promise.resolve() },
        }
      }
      const waitForBackground = config.waitForBackgroundTasks !== false

      const result = (async () => {
        let output = ''
        // Background-task bookkeeping — same contract as the main-model loop
        // (see background-tasks.js): `liveBackgroundTasks` mirrors the CLI's
        // `background_tasks_changed` LEVEL signal (REPLACE semantics),
        // `backgroundOutcomes` collects `task_notification` edges.
        let liveBackgroundTasks = []
        let backgroundOutcomes = []
        let sawResult = false
        let stallGuard
        const taskLedger = createTaskLedger()
        let driverStopping = false
        let settled // {stopReason, diagnostic?} captured at `result`, returned once background work settles
        // A follow-up turn Claude starts by itself after a background task settles
        // (see BACKGROUND_DRAIN_MS); its failure never undoes the delivered answer.
        let answered = false
        let paragraphDue = false
        let followUpFailure
        let outcomePending = false
        const grace = createGrace(() => {
          driverStopping = true
          stallGuard?.end()
          controller.abort()
        })
        let usageWatch
        let usageStopNotice
        let usageStopped = false
        try {
          try {
            const permissions = resolvePermissions(ctx, config, request?.parent?.session)
            const sdkOptions = {
              cwd,
              model: config.model,
              permissionMode: permissions.permissionMode,
              maxTurns: config.maxTurns,
              effort: config.effort,
              abortController: controller,
              // Same native context auto-compaction window as the main route:
              // a delegated Claude run is a full conversation that grows its
              // own context, and it must compact mid-run like any other Claude
              // conversation. A host window already set wins.
              env: { ...claudeProcessEnv({ proxy: config.proxy }), ...claudeAutoCompactEnv(config) },
            }
            if (permissions.allowDangerouslySkipPermissions) sdkOptions.allowDangerouslySkipPermissions = true
            const disallowed = Array.isArray(config.disallowedTools)
              ? config.disallowedTools.filter((name) => typeof name === 'string' && name)
              : []
            if (disallowed.length) sdkOptions.disallowedTools = disallowed
            if (config.strictMcpConfig === true) sdkOptions.strictMcpConfig = true
            // Declares a per-task stop affordance, which is what lets the CLI
            // spare running background tasks instead of failing closed on
            // them. Only meaningful together with the open-input prompt below.
            if (waitForBackground) sdkOptions.perTaskStopAffordance = true
            const executable = resolveClaudeExecutable(config.pathToClaudeCodeExecutable, config.depsOptions)
            if (executable) sdkOptions.pathToClaudeCodeExecutable = executable
            applyClaudePriority(sdkOptions, config.nice)
            const promptInput = waitForBackground
              ? openEndedPrompt([{ type: 'text', text: promptText(request) }])
              : promptText(request)
            const q = runQuery({
              prompt: promptInput,
              options: sdkOptions,
            })
            // The child run spends the same account-wide window as the parent.
            // Watch it while its query is open: its own usage reading can trip
            // the shared guard (stopping the main route too), and a trip seen by
            // another run aborts this one instead of letting it run to the end.
            const weeklyStopPercent = normalizeStopPercent(config.weeklyStopPercent)
            if (stopPercent !== null || weeklyStopPercent !== null) {
              usageWatch = createUsageWatch({
                query: () => q,
                sessionId: request?.parent?.session?.id,
                stopPercent,
                weeklyStopPercent,
                intervalMs: config.usagePollMs,
                logger: ctx?.logger,
                onStop: (state) => {
                  usageStopped = true
                  usageStopNotice = formatStopNotice(state, { stopAtPercent: stopPercent ?? 95 })
                  controller.abort()
                },
              })
              usageWatch.start()
            }
            stallGuard = createStallGuard(config, () => controller.abort())
            for await (const msg of stallGuard.guard(q)) {
              if (msg.type === 'system' && msg.subtype === 'init') outcomePending = false
              if (sawResult && startsClaudeTurn(msg)) {
                sawResult = false
                paragraphDue = true
                grace.clear()
              }
              if (msg.type === 'rate_limit_event') {
                const info = msg.rate_limit_info
                if (info?.status === 'rejected') {
                  const weekly = String(info?.rateLimitType ?? '').startsWith('seven_day')
                  usageGuard.latch(
                    {
                      window: weekly ? 'weekly' : 'fiveHour',
                      percent: Number.isFinite(info?.utilization) ? info.utilization : 100,
                      resetsAtMs: Number.isFinite(info?.resetsAt) ? (info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt) : undefined,
                    },
                    { sessionId: request?.parent?.session?.id },
                  )
                } else {
                  usageGuard.observe(usageSnapshotFromRateLimit(info), { sessionId: request?.parent?.session?.id, stopAtPercent: stopPercent, weeklyStopPercent })
                }
              } else if (msg.type === 'assistant' && msg.error) {
                // A plan-window exhaustion in a delegated run is account-wide:
                // latch from the CLI's own text and report it as a stop, never
                // as a retryable error the parent would try again.
                const errText = (msg.message?.content ?? []).filter((block) => block?.type === 'text').map((block) => block.text).join('')
                if (stopPercent !== null && isPlanLimitError(msg.error, errText)) {
                  const weekly = /weekly/i.test(errText)
                  usageGuard.latch(
                    { window: weekly ? 'weekly' : 'fiveHour', percent: 100, resetsAtMs: parseResetFromLimitText(errText) },
                    { sessionId: request?.parent?.session?.id },
                  )
                }
              } else if (msg.type === 'assistant' && !msg.error) {
                if (!msg.parent_tool_use_id && msg.message?.usage) await usageWatch?.sample()
                for (const block of msg.message?.content ?? []) {
                  if (block.type !== 'text' || !block.text) continue
                  if (paragraphDue && output) output += '\n\n'
                  paragraphDue = false
                  output += block.text
                }
              } else if (msg.type === 'system' && msg.subtype === 'background_tasks_changed') {
                // LEVEL signal: swap the whole set (REPLACE semantics).
                // `ambient` entries are CLI housekeeping, never delegated
                // work, so they must not hold the run open.
                liveBackgroundTasks = (msg.tasks ?? []).filter((task) => task?.ambient !== true && !task?.parent_task_id)
                taskLedger.level(liveBackgroundTasks)
              } else if (msg.type === 'user' && !msg.parent_tool_use_id) {
                for (const block of msg.message?.content ?? []) {
                  if (block?.type === 'tool_result') taskLedger.toolResult(block.tool_use_id, block.is_error === true)
                }
              } else if (msg.type === 'system' && msg.subtype === 'task_started') {
                taskLedger.started(msg)
              } else if (msg.type === 'system' && msg.subtype === 'task_notification') {
                const outcome = taskLedger.notification(msg, { driverStopping })
                if (outcome) {
                  backgroundOutcomes.push(outcome)
                  outcomePending = true
                }
              } else if (msg.type === 'result') {
                if (msg.subtype === 'success') {
                  if (!output && typeof msg.result === 'string' && msg.result.trim()) output = msg.result
                  settled = { stopReason: 'completed' }
                  answered = true
                } else if (answered) {
                  followUpFailure = (typeof msg.result === 'string' && msg.result) || msg.error || msg.subtype
                } else {
                  const diagnostic = typeof msg.result === 'string' && msg.result ? msg.result : msg.error ?? msg.subtype
                  settled = {
                    stopReason: controller.signal.aborted ? 'aborted' : 'error',
                    ...(diagnostic !== undefined ? { diagnostic: String(diagnostic) } : {}),
                  }
                }
                sawResult = true
                // Nothing live to wait for (or waiting disabled / already
                // failing / caller aborted): finish exactly as the one-shot
                // path did.
                if (
                  !waitForBackground ||
                  settled.stopReason !== 'completed' ||
                  (liveBackgroundTasks.length === 0 && !outcomePending) ||
                  controller.signal.aborted
                ) {
                  break
                }
                if (liveBackgroundTasks.length === 0) grace.arm(BACKGROUND_DRAIN_MS)
                // Otherwise hold the run open. Tearing it down here is
                // precisely what kills the tasks, so keep draining the
                // stream until the live set empties or the caller aborts.
                // No deadline: a timer can only end this wait by killing
                // the tasks.
                continue
              }
              // Post-result drain: leave as soon as the background work
              // settles or the caller aborts.
              if (sawResult) {
                if (controller.signal.aborted) break
                if (liveBackgroundTasks.length === 0) grace.arm(BACKGROUND_DRAIN_MS)
                else grace.clear()
              }
            }
          } catch (error) {
            // A throw AFTER `result` arrived is typically the CLI dying while
            // the background wait was draining the stream — must not turn a
            // completed run into a failure.
            if (!sawResult && !answered) throw error
            if (!sawResult && !controller.signal.aborted) followUpFailure ??= String(error?.message ?? error)
          } finally {
            grace.clear()
            usageWatch?.stop()
            usageWatch = undefined
          }
          // A usage stop is an account-wide condition, not a failure of this
          // delegation: report it with the notice so the parent stops turning
          // instead of retrying against an exhausted window.
          if (usageStopped) {
            return {
              output: output.trim() ? [{ type: 'text', text: output.trim() }] : [],
              stopReason: 'error',
              diagnostic: usageStopNotice,
            }
          }
          if (!sawResult && answered) followUpFailure ??= stallGuard?.reason()
          if (!sawResult && !answered && stallGuard?.reason() !== undefined) {
            return { output: output.trim() ? [{ type: 'text', text: output.trim() }] : [], stopReason: 'error', diagnostic: stallGuard.reason() }
          }
          if (!sawResult && !answered) {
            return { output: output.trim() ? [{ type: 'text', text: output.trim() }] : [], stopReason: 'completed' }
          }
          // Background-task narration, success only — a note must never
          // paper over (or be attached to) a failed run.
          const note =
            waitForBackground && settled.stopReason === 'completed'
              ? renderBackgroundNote(backgroundOutcomes, liveBackgroundTasks, { interrupted: controller.signal.aborted })
              : ''
          const finalText = `${output.trim()}${followUpFailure === undefined ? '' : followUpFailureNote(followUpFailure)}${note}`.trim()
          return {
            output: finalText ? [{ type: 'text', text: finalText }] : [],
            stopReason: settled.stopReason,
            ...(settled.diagnostic !== undefined ? { diagnostic: settled.diagnostic } : {}),
          }
        } catch (error) {
          // An aborted run that was aborted BY the usage stop must still carry
          // the stop notice; the SDK often throws while unwinding the stream.
          return {
            output: output.trim() ? [{ type: 'text', text: output.trim() }] : [],
            stopReason: usageStopped ? 'error' : controller.signal.aborted ? 'aborted' : 'error',
            diagnostic: usageStopped ? usageStopNotice : String(error?.message ?? error),
          }
        } finally {
          request?.signal?.removeEventListener('abort', onAbort)
        }
      })()

      return {
        id: runId,
        localAgent: undefined,
        result,
        dispose() {
          if (disposal !== undefined) return disposal
          request?.signal?.removeEventListener('abort', onAbort)
          controller.abort()
          disposal = Promise.resolve()
          return disposal
        },
      }
    },
  }
}
