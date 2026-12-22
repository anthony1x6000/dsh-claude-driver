# DSH ↔ Claude Code feature map

How each DSH feature reaches Claude Code on a `claude-code` session, and how
each Claude Code capability reaches DSH. Checked against DSH 0.3.x (latest,
next, alpha) and Claude Agent SDK 0.3.x. "Direct" means the DSH feature drives
Claude Code's own native equivalent.

Status: **direct** · **bridged** (DSH runs it; Claude calls it) · **limited** · **n/a**

## DSH → Claude Code

| DSH feature | Status | How |
|---|---|---|
| Model picker, reasoning effort | direct | Picker lists Claude Code's own `supportedModels()` (control-only discovery: no user turn, no session file); the selection is Claude's `model`/`effort`. |
| `/compact`, automatic compaction | direct | Claude's own `/compact` on the live session (same id); its summary is DSH's summary. Native-only: no session to compact, a failed `/compact`, or a CLI-reported id mismatch fails with `NATIVE_COMPACTION` and leaves the session unchanged — no one-shot fallback, no fresh session. |
| Plan-window stop (5-hour, weekly) | direct | At `usageStopPercent` (95% default) or `weeklyStopPercent` (98% default) the active turn ends at its next safe tool boundary, the goal pauses, the live session is compacted once at the agent's next idle transition (visible `/compact` card plus the compaction marker), that same Claude session is kept, and new Claude turns are refused until that window resets. |
| Native context autocompaction | direct | `compactAtTokens` (off by default): once a turn reports a context at least that large, the next turn end compacts the live session with Claude's own `/compact` at its next idle transition (visible in the transcript), keeps the session, and re-arms only after the context drops below the threshold; a failed compaction re-arms for a later turn. |
| Permission mode / sandbox (`/permission`, presets) | direct | `danger-full-access`→`bypassPermissions`, `workspace-write`→`acceptEdits`, `read-only`→`plan`. |
| Working directory | direct | Claude starts in the DSH session's `session.header.cwd` (an explicit `cwd` setting wins); a `claude-code` subagent starts in `request.cwd`, falling back to the parent session's `header.cwd` and then legacy `meta.cwd`, and fails loudly when no usable directory is available. |
| Approval (ask/never) | bridged | Bridged DSH tools run through DSH approval; `approveBuiltinTools` routes Claude built-ins through it too. |
| System prompt, persona, plan-mode policy, skills index, tool guidance | direct | DSH's system prompt becomes Claude's system prompt (appended to the `claude_code` preset), re-rendered every request so changes reach a resumed session. |
| AGENTS.md / workspace instructions, runtime context | direct | Delivered as conversation context exactly as DSH builds it. |
| Every DSH tool (bash, fs, search, web, jobs, goal, schedule, todo, skill, subagent, workflow, MCP-client tools, plugin tools) | bridged | One in-process MCP server `dsh-tools`; calls execute in DSH and render as native DSH tool cards. |
| Tool surface / MCP connectors | direct | `disallowedTools` withholds the listed built-ins from the main query and propagates into Claude's own `Agent`/`Task` subagents (denied built-ins stay absent there; explicit MCP tools still reach them); the minimal 25-name list leaves Task/Agent, ListAgents, SendMessage, TaskStop, ToolSearch and bridged DSH tools (`ToolSearch` is kept deliberately to avoid materializing deferred tools). `strictMcpConfig: true` (default false, forwarded on the main route and the `claude-code` subagent) drops `claude.ai`/dynamic MCP connectors while keeping the explicit `dsh-tools` bridge; it does not replace the `Artifact` deny. |
| Plan mode (`/plan`, `exit_plan_mode` review) | direct | DSH's plan policy is in Claude's system prompt. Claude's own plan tools stay by default; bridge `exit_plan_mode` and set `preferDshTools: true` to withhold `EnterPlanMode`/`ExitPlanMode` and keep the DSH review UI instead. |
| Scheduling, todo list, web search/fetch | direct or bridged | Claude's native tools stay by default and render as DSH cards. Bridge the DSH tools (or set `preferDshTools: true`) to use DSH's `Cron*`/`TodoWrite`/`WebSearch`/`WebFetch` instead. |
| Goals (`/goal`, `SetGoal`, goal rounds) | direct | DSH `/goal <objective>` routes to Claude's own `/goal`: when the goal round is the whole prompt or resumed tail it becomes exactly one `/goal <objective>` prompt, and Claude's goal/Stop hook drives and verifies it. SDK `active_goal` frames keep the DSH goal row in sync (disarmed, display-only); DSH `/goal edit/clear/pause/resume` become native controls, including an idle-session `/goal clear` query. A non-routable goal round (fresh chain with earlier history or an invalid/too-long condition) falls back to live DSH goal tools for that one turn; on other turns their schemas stay bridged for a stable cache prefix but `create_goal`/`update_goal` refuse to run. Bridging `create_goal`/`update_goal` (via `bridgeToolNames` or a non-`plugins` bridge) turns native goal mapping off. |
| Subagents (DSH `subagent`, delegation) | direct | A `claude-code` subagent provider runs DSH subagents on Claude Code. |
| Subagent model selection (`subagent` child routes) | bridged | DSH gates explicit child `provider`/`model` (and `list_subagent_models`) on a per-Session allowlist it records only while creating a top-level Session. The driver backfills that policy with the routes `delegate` already reaches (`delegateModels` plus the DeepSeek-first default route, every model the `opencode-go` route serves, and the Claude aliases `sonnet`/`opus`/`haiku`/`fable`) before its first non-internal turn on a Session that has none, so a `claude-code` session can select DeepSeek/opencode-go children now and Claude children after a later provider switch. It never rewrites a recorded policy; `subagentModelRoutes: false` leaves the Session alone and an array is an explicit allowlist. |
| Subagents Claude starts itself (the Agent/Task tool) | direct | Claude runs its own subagents inside the CLI process, where the framework's out-of-process provider publishes no local child. With `mirrorSubagents` (default on) each launch becomes a real DSH child Session: a `subagent/catalog` row on the delegating Session, the delegation prompt as the child's user message, the SDK-forwarded subagent conversation (`forwardSubagentText`) as its transcript, and a closing turn when the launch's result or its background-task notification arrives; the child is stored through the profile's session persistence before its first event (so it reopens later) and then detached from the live store. Nested subagents nest under their parent subagent. `mirrorSubagents: false` restores the card-and-job-only surface. |
| `delegate` (child on any DSH model) | bridged | A driver-registered DSH tool: one call starts a fresh child session on the chosen `provider/model` and returns its final answer to the same call. Omitted models use the DeepSeek-first chain (`deepseek-v4.1-flash`, then any other DeepSeek model, then anything advertised). The child inherits the caller's sandbox and approval; `delegateTool: true` controls registration and `delegateModels` overrides the chain. |
| Background jobs (`job_list`/`job_output`/`job_kill`, jobs panel) | direct | Claude's own background tasks are mirrored as DSH `claude-task` jobs; `job_kill` stops the real task. Only real top-level background tasks are reported in the reply (not foreground commands, a call's own error, or a subagent's inner tasks); stopped, failed, deadline and interrupted endings each have their own wording. |
| File attachments | direct | DSH file blocks become the same readable-path handle DSH gives every model; Claude reads them with its file tools. |
| Image attachments | direct | Sent to Claude as native image blocks. |
| `read_image` | bridged | DSH `read_image` is bridged like any other tool, and its image block crosses the MCP boundary as image content: the model sees pixels, and the read renders as a DSH tool card. Claude's own `Read` stays as a second path. |
| Ask-user questions | direct | The driver intercepts Claude's native `AskUserQuestion` and asks through DSH's `userQuestions` service, returning the picked labels as `updatedInput.answers`; no DSH ask tool is bridged. With `mapNativeAskUserQuestion: false`, bridge `ask_user_question` and the native tool is withheld. |
| Setup (`dsh plugin add`, `/claude-doctor`) | direct | The CLI is installed automatically only when missing (see README); `/claude-doctor` reports every dependency and the login state. |
| Session resume / fork | direct | One Claude session per DSH session (resume chain), persisted as soon as the CLI reports its session id (not only after a clean turn) so a host crash or restart resumes it instead of replaying the whole history as a cold cache prefix; a mapping first created by a turn that ends in a reported error result (e.g. expired login) is rolled back so the retry starts fresh. An established id is never silently replaced: compaction keeps it, an id mismatch or failed resume fails with the mapping intact, and a provider round trip blocks further Claude turns until `/claude-fresh` resets it explicitly. |
| Session title | bridged | DSH's title request runs on Claude as a one-shot (not on the user's chain). |
| Token meter / context % | direct | Real per-request usage from Claude; context windows from Claude's model info. |
| `/export`, `/feedback`, session log, telemetry, settings UI, sidebar, terminal, file browser | n/a | DSH-side features over the DSH session log; they work unchanged because every Claude turn is recorded as DSH events. |

## Claude Code → DSH

| Claude Code capability | Status | How |
|---|---|---|
| Streamed text and thinking | direct | Token-level text and reasoning blocks; redacted thinking shows a live heartbeat. |
| Built-in tools (Bash, Read, Edit, Write, Grep, Glob, WebFetch, WebSearch, ...) | direct | Rendered as DSH's own tool cards (`bash`, `read`, `edit`, `write`, `grep`, `glob`, `web_fetch`, `web_search`; others as a generic card), opened when the tool starts and closed with its output (Bash results end with DSH's `[exit code: N]` marker). A card still open when the turn ends is closed as interrupted. Optional DSH approval. |
| Liveness (no silent gaps) | direct | While Claude or a tool is quiet, a throttled "still working Ns — <tool: subject>" pulse appears in the thinking block (`pulseMs`); Claude's API retries (from the second) and its own compaction are announced as they happen. |
| Background tasks | direct | DSH jobs (see above). |
| Native compaction (`compact_boundary`) | direct | Driven by DSH compaction; Claude's own automatic compaction is reported as a note. |
| API errors (auth expired, billing, rate limit, overloaded, invalid request) | direct | End the DSH turn as a typed DSH error (`AUTH`, `RATE_LIMIT`, `SERVER`, `INVALID_REQUEST`) instead of an answer; auth errors say to run `claude /login`. |
| Permission denials, model refusal fallback, notifications | direct | Shown as notes in the reasoning block. |
| Network stalls / unreachable API | direct | Turn ends with a clear error (stall guard) instead of spinning. |
| Usage / context usage | direct | DSH usage chunk from Claude's per-request usage. |
| Claude slash commands (`/review`, `/init`, `/simplify`, ...) | limited | Not exposed as DSH commands. Claude Code skills still load inside Claude. |
| Claude MCP servers configured in `~/.claude` | limited | Usable by Claude inside its own turn; not registered as DSH tools. |
| Claude hooks, output styles, `CLAUDE.md` | limited | Apply inside Claude as usual; DSH does not see or edit them. |
| Claude file checkpoints / rewind | n/a | DSH's own workspace changes and checkpoints are the source of truth. |

## Verification

Every row marked direct or bridged has a test. Real-CLI end-to-end tests run
the real Claude Code CLI against a local Anthropic API double in CI; the
compaction, system-prompt, tool-list and file-attachment rows were also
verified on a real DSH host (headless profile) driving the real Claude CLI.
