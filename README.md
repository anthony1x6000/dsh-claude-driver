# dsh-claude-driver

```sh
dsh plugin --profile web add "github:anthony1x6000/dsh-claude-driver#main" && echo "restart dsh web"
```

[![ci](https://github.com/anthony1x6000/dsh-claude-driver/actions/workflows/ci.yml/badge.svg)](https://github.com/anthony1x6000/dsh-claude-driver/actions/workflows/ci.yml)

Use [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) as your front end while **Claude Code does the thinking**, and keep your DSH plugins available to it.

## What this is for

You want to work in DSH (its UI, sessions, approvals, sandbox and plugin ecosystem), but for some sessions you want the model on the other end to be your local [Claude Code](https://claude.com/claude-code) subscription instead of a DeepSeek model. This plugin makes that a model-picker choice:

- **Your turns go to Claude Code.** Pick a model under **Claude Code** in the model picker and each step of that session is run through the official [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk), which drives your local `claude` CLI. Claude Code is the model and the agent loop for that session. Switch the picker back to a DeepSeek model at any time.
- **Claude Code can use your DSH tools.** DSH's tool registry is exposed to Claude Code through an in-process MCP bridge, so tools contributed by your DSH plugins show up as callable tools for Claude. Bridged calls still execute inside DSH, so DSH's sandbox and approval flow apply, and they render as native DSH tool cards. Tool results carry images too: a bridged `read_image` result reaches Claude as a real image block, so the model sees the picture instead of a JSON description.
- **DSH subagents can run on Claude Code too**, via a `claude-code` subagent provider.
- **Nothing changes until you opt in.** Mounting the plugin is inert; it only takes over a turn when a session selects the `claude-code` provider.

It uses the official SDK only: no OAuth tokens are extracted and the client is not impersonated.

### How a turn flows

```
You (DSH UI)  ->  DSH session  ->  llm/stream route "claude-code"
                                        |
                                        v
                          Claude Agent SDK -> local `claude` CLI  (the model + agent loop)
                                        |  tool calls
                                        v
                       MCP bridge  ->  DSH tools / plugins (sandbox + approval) -> result back to Claude
```

### What carries over, and what does not

| Carries over | Does not carry over automatically |
|---|---|
| Tools registered with DSH by your plugins (via the MCP bridge) | Plugins that only add UI panels, slash commands, hooks, prompt fragments or skills |
| DSH approval and sandbox for bridged tool calls | Claude Code's own skills and `CLAUDE.md` (they stay separate from DSH's) |
| Native DSH tool cards, usage and streaming | Claude's built-in tools (Bash, Edit, ...) run natively unless `approveBuiltinTools` is on |

`approveBuiltinTools` only works when `permissionMode` actually consults the permission bridge; `bypassPermissions` and `dontAsk` skip it, and the plugin logs a warning if you combine them.

Claude starts in the DSH session's workspace (`session.header.cwd`), not the directory the DSH host happened to be launched from, so Claude's built-in Bash/Read/Edit and its own project sessions are rooted in the session's directory. A `claude-code` subagent starts in the `request.cwd` DSH passes it, falling back to the parent session's `header.cwd` and then legacy `meta.cwd`; a missing or non-enterable directory fails loudly instead of binding the child to the host launch directory. An explicit `cwd` setting overrides either.

### Limits to know about

- Two agent loops are involved (DSH's and Claude Code's). Compaction is Claude's own `/compact` on the live session and the Claude session id is preserved; `/claude-fresh` is the only way to reset the chain.
- If your outbound IP is a datacenter IP, Anthropic answers 403; set `proxy` in your own profile patch.
- You need the `claude` CLI installed and logged in (or the SDK's platform binary present). Linux is the supported platform.

For the full feature list, tuning options and design notes, see the sections below (currently written in Chinese).

## Optimizations

A claude-code turn pays for three layers: Claude Code's own preset, the DSH system prompt appended to it, and the tool schemas bridged over MCP — plus, on a subscription, a quota weighting that can dwarf both.

### Bridge plugin tools only

`bridgeTools: 'plugins'` bridges every tool outside `DSH_CORE_TOOLS`; `coreTools` replaces that list and `bridgeToolNames` forces individual names through. By default no DSH core tool is forced through, and Claude Code's built-ins remain the only core toolset. `builtinToolCards` mirrors each built-in call and result 1:1 onto the matching DSH card (`bash`, `read`, `edit`, …), so the GUI and approval flow are unchanged. The two native control surfaces that need a host UI are mapped in code, the way T3 Code does it: `AskUserQuestion` is answered through DSH's question service and its labels are returned as `updatedInput.answers`; goals are shared both ways. A DSH `/goal` runs Claude's own `/goal` (a goal round that is the whole prompt or resumed tail is replaced by exactly one `/goal <condition>` line), SDK `active_goal` frames keep the DSH goal row in sync, and DSH `/goal edit`, `/goal clear`, `/goal pause`, and `/goal resume` become native controls. The normal native path bridges no goal tool schemas. A goal round that cannot be replaced (for example a fresh Claude chain whose prompt also carries earlier DSH history) bridges the DSH goal tools for that one turn so the local round still works. When the DSH goal tools are bridged (`bridgeToolNames`, or a non-`plugins` bridge), both directions are off and DSH owns the goal row. See `mapNativeAskUserQuestion` and `mapNativeGoals`.

Measured on a 65-tool web session: the bridged schemas are 63 KB ≈ 15.7k tokens per turn, of which ≈ 6.6k are the DSH twins of built-ins (`bash`, `read`, `edit`, `glob`, `grep`, `web_*`, `job_*`, `schedule_*`, …). Plugin tools (cu ≈ 4.4k, blender ≈ 2.7k, notion ≈ 0.9k) still cross the bridge. Core tools that stay unbridged — `skill`, `present`, `schedule_*`, `subagent`, `job_*`, … — stay out of Claude's schema; name them in `bridgeToolNames` only when you deliberately want the DSH tools instead of the native mapping. The three goal tools are the exception: with native goal mapping their schemas are present on every turn, so the tool set (the start of the cached prefix) never changes, but `create_goal`/`update_goal` only run on turns you typed yourself or on goal rounds Claude's `/goal` cannot take. Naming `create_goal` or `update_goal` in `bridgeToolNames` hands goals to DSH and turns native goal mapping off.

Built-ins execute inside Claude Code: `approveBuiltinTools` can route them through DSH approval, but DSH's filesystem sandbox applies only to bridged calls.

### Trim the system prompt

`systemPromptMode: 'user'` appends only operator instruction files — `~/.dsh/AGENTS.md` plus `AGENTS.md` from the workspace and its parents (64 KiB cap; `userPromptFiles` overrides the list). `'none'` appends nothing, leaving Claude Code's preset alone; both drop DSH's assembled prompt and every system-role message. `AGENTS.md` and skills still arrive as user messages, so `'none'` removes DSH's operational system prompt (measured ~7.2 KB on this host) without losing them, while `'user'` appends the same instruction files to the system prompt again — on a host whose AGENTS files total ~25 KB, that duplicates content already delivered as messages. The default is `'full'`; prewarm fingerprints include the mode and file contents, so a process started under one mode is never adopted by another.

Measured (Claude Haiku 5.5, effort low, prompt caching disabled, 23-tool headless profile): full **48,631** → `'user'` + plugin-only bridge **45,637** → `'none'` + no bridge **39,945** prompt tokens. A production web profile carries more core schemas and a larger DSH prompt, so the real saving is larger; Claude Code's own preset (~35k tokens) dominates what remains.

### Subscription quota: the entrypoint weighting

Independently reproduced in several A/Bs: Agent SDK entrypoints (`sdk-ts`, `sdk-cli`, `sdk-py`) burn the 5-hour window about **1.6×–3× faster per token** than interactive labels (`cli`, `claude-desktop`, `claude-vscode`); the weekly window appears unaffected. The weight follows `cc_entrypoint` in the `x-anthropic-billing-header` and the User-Agent. Anthropic has not documented it — see [anthropics/claude-code#97074](https://github.com/anthropics/claude-code/issues/97074) and the open permission question [#107106](https://github.com/anthropics/claude-code/issues/107106).

This driver deliberately keeps `CLAUDE_CODE_ENTRYPOINT=t3-code` — the [t3code workaround](https://github.com/pingdotgg/t3code/pull/28410) — because it is the proven label for quota metering; it is not configurable on purpose. Caveats worth knowing: `t3-code` is not on Claude Code's known-entrypoint list, so in **auto** permission mode the CLI bills a local per-tool-call classifier ([t3code#34562](https://github.com/pingdotgg/t3code/issues/34562)) — this driver's permission mapping never uses auto, so it does not fire here. Do not set `cli` or `claude-vscode`. The workaround is undocumented and may change.

### Prompt caching

Claude caches the prompt prefix for 5 minutes by default; a gap longer than that rewrites the cache. `ENABLE_PROMPT_CACHING_1H=1` raises the TTL to an hour (higher write price, cheaper for gappy delegation). For clean token comparisons set `DISABLE_PROMPT_CACHING=1` and read the per-turn `plugin:dsh-claude-driver/usage` records instead of the live meter.

### Effort, model and latency

`effort` defaults to `medium`; `low` plus `haiku` for light turns cuts thinking tokens far more than prompt trimming, and `maxTurns` bounds the internal loop. `prewarm: true` and `resumeChain` do not save tokens — they remove the ~4s cold CLI boot from follow-up turns.

### Minimal token usage

The expensive part is usually not one prompt's size but how often its prefix changes: an unchanged prefix is a cache read, a changed one is a cache write at 1.25×. The $36.55 session that motivated the Artifact fix shows the scale: the 65 requests whose tool block changed carried 5.27M cache-write tokens — 89.7% of all cache writes, about $21 at list price — and 62 of those 65 changes were Artifact representation toggles.

A profile that keeps DSH's defaults and trims the rest:

```yaml
# claude-driver config in your profile patch
autoDiscoverModels: false
models: [fable, sonnet, opus, haiku]   # or your curated model ids
disallowedTools:
  - Artifact
  - Bash
  - Read
  - Edit
  - Write
  - Glob
  - Grep
  - NotebookEdit
  - WebSearch
  - WebFetch
  - TodoWrite
  - CronCreate
  - CronDelete
  - CronList
  - EnterPlanMode
  - ExitPlanMode
  - Skill
  - ReportFindings
  - ScheduleWakeup
  - DesignSync
  - EnterWorktree
  - ExitWorktree
  - Monitor
  - PushNotification
  - RemoteTrigger
strictMcpConfig: true
```

- **Keep the tool block stable (`disallowedTools`).** Each DSH turn starts a fresh CLI process, so whether the `claude-artifacts` connector has registered can differ between turns; the block alternates between Claude's built-in `Artifact` tool (which itself switches between long and short descriptions) and the `mcp__claude-artifacts__*` tools. On Claude CLI 2.1.348, denying `Artifact` withholds the built-in tool and stops the `claude-artifacts` connection from appearing, so that toggle disappears. The full 25-name list above is the D3 surface: remaining native tools are Task/Agent, ListAgents, SendMessage, TaskStop and ToolSearch, plus bridged DSH tools. `ToolSearch` is deliberately kept — removing it inflates prompt tokens by materializing deferred tools. The deny list also covers Claude's own subagents: a probe confirmed `disallowedTools` propagates into `Agent`/`Task` subagents, where denied built-ins stay absent and explicit MCP tools still reach them.
- **Defer bridged tool schemas (`deferBridgedTools`, on by default).** Every bridged schema is otherwise re-read on every request. A deferred tool costs only its name until Claude loads it with ToolSearch; the driver turns ToolSearch on for the CLI whenever a bridged tool is deferred. Default `true` defers every bridged tool; set `false` or `[]` to send all schemas eagerly, or list names / `prefix*` patterns to defer only those, for example `['cu_*', 'blender_*', 'mcp__Roblox_Studio__*']`. To drop a tool completely, list it in `coreTools`, which replaces the default core list, so copy that list first.
- **Skip discovery for a curated list.** With a fixed `models` allowlist, `autoDiscoverModels: false` skips the periodic discovery CLI process; discovery itself is control-only (no user turn, no session file).
- **Use `strictMcpConfig: true` for determinism, not a token cut.** It removes `claude.ai`/dynamic MCP connectors while keeping the explicitly passed `dsh-tools` bridge, and is forwarded to the SDK on both the main route and the `claude-code` subagent. It does not replace the Artifact deny. Its measured token effect is negligible: 6,358 → 6,348 and 19,273 → 19,272 prompt tokens in the probes.
- **Keep the prompt and bridge defaults.** `systemPromptMode: 'full'` keeps DSH's operational prompt and `bridgeTools: true` keeps DSH's sandbox and approval on bridged tool calls; `bridgeTools: 'plugins'`, `'none'` and `'user'` are further levers whose tradeoffs are described above, not part of the minimal example.

Headless probe results (Haiku, `maxTurns: 1`, prompt caching disabled, no DSH bridge): Artifact-only 23 tools / 19,273 prompt tokens → D2 (the 23-name set without `Glob`/`Grep`) 7 tools / 6,358 → D3 (the full 25-name list, adding `Glob`/`Grep`) 5 tools / 4,798. Production adds the bridged DSH schemas, so absolute totals differ; the realized production saving after applying this profile has not been re-measured yet.

## Troubleshooting: "thinking forever"

A turn always ends now. If Claude Code cannot reach the Anthropic API (a configured `proxy` that is not running, no network, a firewall) the turn fails within seconds with `cannot reach the Anthropic API ... check that the proxy is running`. Earlier versions shipped a default `proxy` of `http://127.0.0.1:7897`; with nothing listening there the CLI retried silently for minutes and the UI spun forever. There is no default proxy any more: set `proxy` only if you need one.

## Models

The picker is built from Claude Code's own model list, so it shows the real names and versions (for example **Sonnet 5.5**, **Opus 5.5**, **Haiku 5.5**, **Fable 5.1**) plus pinned older versions such as Opus 4.8. It refreshes every 10 minutes while DSH runs, so a new release appears without reinstalling or restarting; if discovery fails it falls back to the `fable`/`sonnet`/`opus`/`haiku` aliases and retries. The bare aliases `fable`, `sonnet`, `opus` and `haiku` always resolve to the newest model of that family (today Fable 5.1, Sonnet 5.5, Opus 5.5, Haiku 5.5). The resolution happens inside the Claude CLI, so when a new generation ships the alias moves to it with no plugin change; there is no separate `*-latest` entry. Choose a versioned entry such as `claude-opus-4-8` only when you want to pin a specific model. Labels come from your account and CLI version, so they can differ slightly between machines. Discovery is control-only: it asks `supportedModels()` over an input stream that yields no user message, then closes the input and aborts the CLI process, so a refresh runs no model turn and writes no Claude session file. A profile with a curated `models` list can set `autoDiscoverModels: false` to skip the periodic discovery process as well.

**Choosing which models the picker offers.** Settings → Models now has a **Claude Code** card, the same place opencode-go is configured: one checkbox per model Claude Code reports, plus **Save** and **Every model**. Unchecking a model removes it from the model picker; it stays on the card so you can enable it again, and a session that already selected it keeps working (it still resolves, with its real label and context window, so compaction is unaffected). Checking every model again, or pressing **Every model**, drops the curated list entirely, which is also how a future release's new models appear without touching anything. What the card writes is `models` in the `claude-driver` settings namespace — the same field you can set in your profile patch: unset or empty means every model, a non-empty list is an exact allowlist in list order.

## Permissions and background tasks follow DSH

**Permissions.** The Claude Code permission mode is derived from the DSH session on every turn, so what you set in DSH (the permission selector, `/permission`) is what Claude Code runs under:

| DSH sandbox mode | Claude Code permission mode |
|---|---|
| `danger-full-access` (the "full access" preset) | `bypassPermissions` |
| `workspace-write` | `acceptEdits` |
| `read-only` | `plan` |

The mode is fixed when a Claude Code process starts, so a switch applies from the next turn; a prewarmed process spawned under the old mode is discarded instead of reused. The same mapping applies to the `claude-code` subagent, using the delegating session. An explicit `permissionMode` in your profile patch always wins, and `followDshPermissions: false` restores the fixed `acceptEdits` default. DSH tool calls bridged into Claude Code are still decided by DSH's own sandbox and approval, whatever mode Claude runs under. Under full access Claude's built-in tools no longer ask, so `approveBuiltinTools` has nothing to route (the same as the existing `bypassPermissions` caveat).

**Background tasks.** Tasks Claude Code starts itself (`Bash` with `run_in_background`, background agents, monitors) are mirrored into DSH as jobs of kind `claude-task`: they appear in `job_list` and the jobs panel, `job_output` returns their progress and final output, and `job_kill` stops the real Claude task. A job settles as completed, failed or killed to match Claude's own notice, and any job still open when the Claude session ends is settled as killed rather than left running. The existing in-reply status narration is unchanged. Set `mirrorBackgroundJobs: false` to turn the mirror off.

## Feature map

Every DSH feature and how it reaches Claude Code (and back) is listed in [docs/feature-map.md](docs/feature-map.md): what is driven natively, what is bridged as a DSH tool, and what does not apply.

## Dependencies and automatic CLI install

`dsh plugin add dsh-claude-driver` brings the Claude Agent SDK and `zod` with it. The Claude Code **CLI binary** normally comes with the SDK as an optional dependency, but an install with `--omit=optional`, a pruned store or an unusual libc can leave it missing. The driver handles that itself:

1. **It looks first.** In order: your configured `pathToClaudeCodeExecutable`, the SDK's bundled binary, a previous private install, `~/.local/bin/claude` and `~/.claude/local/claude`, then `claude` on `PATH`. If any of them works, **nothing is installed and no process is started**.
2. **Only if none exists** it installs the exact SDK-pinned platform package (`@anthropic-ai/claude-agent-sdk-<platform>@<sdk version>`) with `npm` (or `pnpm` if there is no `npm`) into its **own** directory, `$DSH_HOME/storages/claude-driver/cli`. Never global, never `sudo`, never an npm install script, and your profile and your own npm/pnpm state are untouched. The result is verified by running `--version`.
3. **Safe to repeat.** Concurrent starts install once (lock, stale-safe, bounded wait). A failed install (offline, no npm) is remembered for an hour and is not retried on every turn. A configured path that does not exist is reported, never silently replaced.
4. **When it runs:** once in the background at plugin load, and before a turn that has no CLI (the turn then continues with the installed binary, or ends with an error that says what to do). Set `autoInstallCli: false` to turn installing off; it still reports.

`/claude-doctor` shows Node, the SDK, `zod`, the CLI (version, where it was found) and whether you are logged in, with the exact fix for anything missing. `/claude-doctor install` installs a missing CLI on demand (even after a recent failure) and changes nothing when it is already there. The installer cannot log you in: run `claude /login` once.

## Compaction

DSH's `/compact` and its automatic compaction both compact the **live Claude Code session** with Claude's own `/compact`, on the same Claude session id. Claude's summary becomes the summary DSH records, so DSH and Claude hold the same condensed context, and the next turn simply resumes that session. Compaction is native-only: if there is no established Claude session to compact, or Claude's `/compact` fails (an error, a stall, or the CLI reporting a different session id), the request fails with a `NATIVE_COMPACTION` error and the session is left unchanged — the driver never spends a one-shot summary and never starts a fresh Claude session on its own. `nativeCompaction: false` is accepted but ignored.

DSH may ask for a summary more than once without a user turn in between (it retries when a summary is not small enough). Claude is compacted once; repeat requests reuse the same summary until the session runs another turn.

## Resume across restarts

The DSH-session → Claude-session mapping is persisted to `$DSH_HOME/storages/claude-driver/resume.json`, so restarting DSH resumes the existing Claude session instead of booting a new one. That difference is expensive: a fresh boot replays the whole rendered history as one prompt, a cold cache prefix, so every prompt token is billed as a cache write (1.25×). Measured on a 355k-token session, one restart cost 355,389 cache-write tokens and 0 cache reads; the resumed turn would have sent only the new tail and read the rest from cache.

The mapping is recorded the moment Claude Code reports its session id (its init frame), not only at a clean turn end. A crash, host shutdown, or aborted stream after that point therefore still leaves the entry, so the restarted host — including a `dsh-continue` continue prompt on the crashed session — resumes the warm Claude session and sends only the new tail. A turn that ends in a reported error result (for example an expired login before the automatic relogin retry) does not establish a fresh mapping, so the retry starts fresh and an established id is never replaced. A turn that fails before any session id is observed leaves no entry (the next turn starts fresh), and a turn off the resume chain (`resumeChain: false`, or an internal title/compaction call) never writes one.

An entry is used only when the session still routes to the same provider (current Claude Code resumes a session id from any working directory). An established id is never silently replaced: a compaction keeps it, a store write failure or an unreadable store is reported instead of swallowed, the file is never pruned out from under a live session, and a resumed turn that reports a different session id fails with the mapping intact. The entry is dropped only by `/claude-fresh` (or its programmatic twin, the `endClaudeSession` helper). A session that ran turns on another provider in between keeps its id but refuses further Claude turns (`CLAUDE_SESSION_RESUME`) until `/claude-fresh`, because resuming would silently skip that history. The file is safe to delete; a lost entry only costs one cold replay.

## Plan-window stop (5-hour and weekly)

The Claude plan windows are account-wide, so one long goal turn can consume the quota for every other session. At `usageStopPercent` (default `95`) of the 5-hour window, or `weeklyStopPercent` (default `98`) of the weekly window, the driver:

1. finishes the tool call in flight and keeps its result, then ends the turn at that boundary with a visible notice (never mid-write, never as an error);
2. pauses the session's active goal, so no further round starts against the stopped guard;
3. compacts the live Claude session once with Claude's own `/compact` at the agent's next idle transition, so resuming later does not replay the full history and the transcript shows it: a `/compact` command card plus the compaction marker carrying Claude's summary;
4. refuses every new `claude-code` turn in the host (main model and subagents) until the window resets.

The window is account-wide, and most of it can be spent by work that never produces a top-level message: Claude's own `Agent`/`Task` subagents run inside the CLI process, and a delegated `claude-code` subagent run is a second full conversation. `session-ab9cce6c` burned the 5-hour window that way — 42 Claude subagents, no stop, then five DSH retries against `You've hit your 5-hour limit`. The guard therefore takes readings from every source it can get:

- the SDK's `rate_limit_event` (a `rejected` status **is** the exhausted window, latched immediately instead of waiting for a successful sample);
- the CLI's own limit text (`You've hit your 5-hour limit · resets 12pm (America/Toronto)`), parsed into a reset instant even when no snapshot is available;
- a poll of the open run's usage control request every `usagePollMs` (default 20 s), because a long background hold can go minutes without a top-level message — plus one awaited sample at each top-level message boundary, so the boundary check sees the reading it just took.

A trip aborts every in-flight Claude run — the main route and every delegated `claude-code` child — at once, and a delegated run reports the stop as a graceful `error` carrying the notice, so the parent stops turning instead of retrying a dead window. The `claude-code` subagent provider inherits both this guard and `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (see the next section), so a delegated run compacts mid-run like the main route.

The stop **keeps** the compacted Claude session: the plan window is account-wide, so ending the session cannot reset the quota — a fresh session after the reset would only pay another cold replay. When the window resets the stop lifts by itself; a goal paused by the stop stays paused until you resume it, and resuming the goal continues on the same Claude session id. Internal maintenance calls (session title, compaction) still run. Set `usageStopPercent: false` (or `weeklyStopPercent: false`) to disable one guard, or `usageStopCompaction: false` to stop without spending the extra compaction request. `usageStopEndSession` is a legacy no-op (accepted in config and the settings file, ignored). Because the weekly window resets days later, a weekly stop can keep Claude paused that long — that is the point of a hard weekly guard.

## Native context autocompaction

`compactAtTokens` (default `0`, off) compacts the live Claude session with Claude's own `/compact` when a finished turn reports a context of at least that many tokens (the final request's input + cache read + cache write, the same number the token meter shows). The compaction runs at the following turn end, at the agent's first idle transition (the compaction service refuses a running agent), and goes through the `/compact` command so the transcript shows the cue. It keeps the same Claude session, and fires once per crossing: the watch re-arms only after a turn reports a context below the threshold, so a summary plus a large tail cannot loop. A failed compaction re-arms the watch so a later turn retries.

Inside a long turn (one Claude run of many requests, as a goal turn is) no turn end arrives, so the driver also starts Claude with `CLAUDE_CODE_AUTO_COMPACT_WINDOW` = threshold + 13k: Claude's own auto-compact then fires mid-run at about the threshold. Claude clamps that window to at least 100k, so thresholds under ~87k compact mid-run at ~87k. A `CLAUDE_CODE_AUTO_COMPACT_WINDOW` already in the host env wins. A changed threshold reaches a prewarmed process on its next spawn.

All of these knobs — both plan-window thresholds, the stop compaction, and `compactAtTokens` — are editable from **Plugins → Claude Code driver → claude-driver → Configure**, without editing YAML or restarting DSH. The page saves to `$DSH_HOME/storages/claude-driver/usage-stop.json`, which wins over the YAML values.

## Delegation to DSH subagents (`delegate`)

A `claude-code` turn normally spawns subagents on Claude itself: the DSH `subagent` tool inherits the parent route, and explicit child models are only offered when the session's subagent model-selection allowlist is on. The driver therefore registers one DSH tool of its own, `delegate`, which Claude (and every other DSH agent) can call at will:

- **It blocks and answers.** The call starts a fresh DSH child session and returns that child's final answer text. The child's intermediate steps stay in its own session; nothing has to be polled and no second turn is consumed on the parent.
- **It picks a DSH model.** `model` takes `provider/model` or a bare model id advertised by a DSH provider. Omitted, the route chain is `deepseek-v4.1-flash`, then any other DeepSeek model, then anything available — so delegating is cheap by default instead of another Claude turn.
- **It briefs like an intern.** The tool description tells Claude to write the child's prompt as a complete brief for a competent intern who cannot ask follow-ups: exact files and paths, the goal, what to read, what to change, the commands to run, the constraints, the required answer shape, and how to check the result.
- **It inherits authority.** The child inherits the caller's sandbox, approval flow and working directory through DSH's subagent service, and appears as its own DSH session.

Settings (profile patch or plugin config):

| Key | Default | Meaning |
|---|---|---|
| `delegateTool` | `true` | Register the `delegate` tool. `false` removes it from every agent in the profile. |
| `delegateProvider` | `spawn` | Subagent backend. It must support child model selection (`agentOptions`), which the in-process `spawn` provider does. |
| `delegateModels` | _(unset)_ | Ordered preference list for the child route, each entry `provider/model` or a bare model id; unset uses the DeepSeek-first chain. |
| `delegateTimeoutMs` | `0` | Ceiling for one call. `0` waits for the child; on expiry the child is stopped and the call fails, so a stuck child cannot wedge the parent turn. |

The tool is a normal DSH tool, so it crosses the MCP bridge and renders as a DSH tool card like any other. `delegate` does not replace `subagent`, and it does not consult the session's subagent model-selection allowlist: the point is to reach models that allowlist would not offer.

### The `subagent` tool on a DeepSeek route

DSH gates `subagent`'s explicit `provider`/`model` fields (and `list_subagent_models`) on a per-Session `subagent/model-selection-policy`. The host records that policy only while **creating** a top-level session, from the operator's allowlist. A `claude-code` session created before that allowlist took effect — or before this plugin was installed — therefore answers `LLM provider "opencode-go" is not allowed for this Session` and can only spawn Claude children.

The driver closes that gap by recording the same routes `delegate` already reaches on the Session, once, before its first non-internal turn: the `delegateModels` preference entries plus the DeepSeek-first default route, every model the `opencode-go` route serves, and the Claude aliases (`sonnet`, `opus`, `haiku`, `fable`) — both cross directions, because the first policy a Session records is the only one that ever applies. It never rewrites a policy the operator or a parent session recorded, and it grants no capability a `claude-code` turn did not already have through `delegate`.

| Key | Default | Meaning |
|---|---|---|
| `subagentModelRoutes` | _(unset)_ | Routes recorded as the Session's allowlist. Unset: `delegateModels` plus the DeepSeek-first default route, every `opencode-go` model served, and the Claude aliases. An array is an explicit allowlist used exactly as written (each entry `provider/model` or a bare model id). `false` never touches the Session's policy. |

### Claude's own subagents in the interface (`mirrorSubagents`)

Claude Code starts its own subagents with its `Agent`/`Task` tool, and those runs happen inside the CLI process this driver spawns for the step. DSH's subagent catalog only knows Sessions, and the framework's out-of-process subagent provider publishes no local child for them, so a Claude subagent used to leave exactly two traces — a launching tool card and a `claude-task` job — with no transcript and nothing to open.

With `mirrorSubagents` (default on) every launch becomes a real DSH child Session:

- the delegating Session records a `subagent/catalog` row, so the subagent appears in the conversation header's agent tree;
- the child Session carries the subagent's identity (`subagent/descriptor`), the delegation prompt as its first user message, and the SDK-forwarded conversation (`forwardSubagentText`: text, thinking, tool calls and their results) as its transcript;
- the launch's own result — or, for a `run_in_background` agent, its task notification — closes the child's turn; the child is an ordinary persisted session (registered with the profile's session persistence before its first event), so it can be reopened later, and it detaches from the live store once stored, so it reads as finished instead of running forever;
- a subagent that starts subagents of its own nests them under itself.

Open the row to read what the subagent did. Nothing is added to the delegating conversation, and a mirror failure is logged, never fatal to the turn.

| Key | Default | Meaning |
|---|---|---|
| `mirrorSubagents` | `true` | Mirror Claude's own subagents (the `Agent`/`Task` tool) into child DSH Sessions so they appear in the subagent catalog with their transcript. `false` keeps only the launching card and the `claude-task` job. |

## Install

Prerequisite: the `claude` CLI is installed and logged in (or the SDK's platform binary is present).

Install the bundle into your `web` profile (no profile hand-editing):

```sh
dsh plugin --profile web add "github:anthony1x6000/dsh-claude-driver#main"
```

Verify the layer without booting:

```sh
dsh --profile web --dump-config | grep -B 1 -A 4 claude-driver
```

Then restart `dsh web`, open the model picker and choose a model under **Claude Code**. Use `--profile desktop` for DSH Desktop. If your outbound IP is a datacenter IP (Anthropic answers 403), set `proxy` in your own profile patch, never in the shipped manifest. To uninstall: `dsh plugin --profile web remove dsh-claude-driver` and restart.

Local development: `npm install && npm test`, then `dsh plugin --profile web add link:/path/to/dsh-claude-driver`.

Linux is the supported platform; CI runs on Ubuntu only.

---

DSH（DeepSeek Harness）宿主插件：让 DSH 会话把**本地 Claude Code 订阅**（官方 Claude Agent SDK）当主模型用，工具活动以 DSH 原生卡片呈现。

- 合规：全程走官方 `@anthropic-ai/claude-agent-sdk`，**不提取任何 OAuth token**、不冒充客户端。
- 无内核改动：经 `llm/stream` 官方接管缝接管 provider 路由 `claude-code`。

## 功能

| 能力 | 说明 |
|---|---|
| 主模型接管（B1） | `llm/stream` 短路路由 `claude-code`，每步驱动 Claude Code |
| 模型选择器集成 | 注册目录 adapter，UI 里出现 "Claude Code" 分组；默认**自动发现** SDK 的真实模型（懒加载 + 缓存） |
| 模型目录自动发现 | `autoDiscoverModels`（默认开）：新模型升 SDK + 重启即自动进入 picker，零插件/配置改动 |
| resume 续接链 | 同一 DSH 会话复用同一个 Claude Code 会话，第 2 轮起免冷启动；映射持久化到磁盘，DSH 重启后继续 resume 而不是重开会话（重开会把整段历史当冷前缀重发，全部按 cache write 计费） |
| token 级流式 | `includePartialMessages`，文字逐 token 实时呈现 |
| DSH 工具桥接（B2） | DSH 工具经 MCP 桥进 Claude Code，走 DSH 沙箱/审批 |
| 原生工具卡片 | 桥接的 DSH 工具写 `tool/call`+`tool/result` 事件，前端渲染原生卡片 |
| 内置工具进度 | Claude 内置工具（Bash/Edit…）以文本进度旁白兜底 |
| subagent provider | 填上官方预留的 `claude-code` subagent 占位缝（`subagent_claude_code` 工具） |
| 跨模型历史兼容 | 补写配对 assistant tool-call 事件，切回 deepseek 不报 400 |
| resume 链治理 | 模型带 contextWindow（启用 DSH 自动压缩）+ 原生压缩保会话 + `/claude-fresh` 显式重置 + 切换 provider 后拒绝续接（需 `/claude-fresh`）+ 会话 id 不匹配/失败时报错不清链 |
| 登录过期自愈 | 回合因 Claude 登录过期/缺失失败（`AUTH`）时，自动拉起官方 `claude auth login`，把登录 URL 显示在思考区，登录完成后自动重试该回合**一次**；`/claude-login [code\|status\|cancel]` 手动入口；`autoLogin: false` 关闭自动流程 |
| 后台任务保活 | `waitForBackgroundTasks`：持有本步直到 Claude Code 自己的后台任务跑完，否则它们会在回合结束后被杀 |
| 子代理抢救 | `harvestOrphanedSubagents`：随进程一起死掉的子代理，下一轮从磁盘 transcript 捞回它们的产出 |
| 可执行文件回退 | SDK 原生二进制缺失时回退到全局 `claude`（`~/.local/bin/claude`） |

## 子代理抢救（harvestOrphanedSubagents）

`waitForBackgroundTasks` 只能让子代理熬过**正常结束**的一轮。另外两种退出它救不了：

1. **调用方 abort**——DSH 会话断开／重启／用户点停止：运行循环在 `signal.aborted` 上
   直接 break，transport 被拆掉；
2. **进程被硬杀**：连 `finally` 都不会执行。

两种情况下子代理都死在半路，**最终回复根本没生成**，从委派方看就是这次委派什么都没交付。

但回复没了不等于工作没了。Claude Code 边跑边把每个子代理写到磁盘：

```
<claudeHome>/projects/<项目>/<sessionId>/subagents/agent-<agentId>.jsonl
```

所以抢救是一次**读取**，不需要在「正在被杀死」这个最不可靠的时刻去 flush。

实现用的是**预写标记**而不是退出钩子：某次运行首次报出存活的后台工作时写一个标记，
正常收尾的运行删掉自己的标记；于是**任何残留标记都属于没能善终的运行**——包括被硬杀
的那种，而这正是 `finally` 方案看不见的情况。下一次运行开始时清扫残留标记，捞出每个
死掉子代理的最后一段 assistant 文本，按运行写一份报告：

```
$DSH_HOME/storages/claude-driver/recovered/<时间>-<sessionId>.md
```

并在本轮开头播报一行指向它。**抢救结果落在你回来的那一轮。**

```yaml
harvestOrphanedSubagents: true    # 默认；false 完全关闭
```

边界（诚实说明）：捞回来的是**过程**，不是那份没写出来的最终报告——子代理死前没生成的
内容不存在于任何地方。真要让长任务不受会话生死影响，让它**边跑边把结果写进文件**，
交付物落在磁盘上而不是攒在最后一条回复里（见 `deploy/长任务委派模板.md`）。

**长任务规范**（`deploy/长任务规范.md`）：凡超过 1 分钟的任务禁止用当前会话 shell 起
后台任务（会话/进程重启即丢失且无完成记录），必须用 `claude_code` 委派
（`run_in_background`）或 `nohup`/`setsid` 独立进程 + 日志落盘。规则同时落在
`~/.dsh/.agent-presets/<preset>/agent.cordis.yml` persona 与 `~/.claude/CLAUDE.md`，
对 DSH 主模型与被委派的 Claude Code 双侧强制。

## 原生提问与目标（代码映射）

Claude Code 的原生工具默认全部保留。需要宿主界面的两类原生状态由驱动在代码里
接到 DSH，不要求模型改叫同名 DSH 工具（与 T3 Code 的 adapter 做法一致）：

- **AskUserQuestion**：`canUseTool` 接到原生提问，转换成 DSH `userQuestions` 的
  问题请求；卡片显示并收到回答后，把 `selected`、`custom` 按题目文本回填到
  `updatedInput.answers`，Claude 继续执行自己的原生工具。这条路径不需要桥接 DSH
  的 `ask_user_question`。`mapNativeAskUserQuestion:false` 才回到旧方案：桥接 DSH
  `ask_user_question`，并屏蔽原生提问。
- **Goals（双向）**：DSH 的 `/goal` 与 Claude 自己的 `/goal` 是同一个 goal，不再
  有两个并行的 goal 循环。
  - DSH `/goal <objective>` 的 goal round 如果就是本轮唯一的提示（新会话，或已有
    Claude resume 链），驱动把 DSH 的 `<goal_round>` 整个替换成一条
    `/goal <objective>`；Claude 自己的 goal/Stop hook 负责推进与判定。SDK 的
    `active_goal` 帧（条件、iterations、`last_reason`、清空）镜像到 DSH 的 goal 行，
    并保持 disarm，DSH 的 goal-round driver 不会再发第二轮。
  - DSH `/goal edit <objective>`：有正在运行的 Claude 查询就直接 push
    `/goal <objective>`，否则重新 arm DSH goal，由下一轮 goal round 转发。
    `/goal clear` 优先 push `/goal clear`，空闲时在 agent idle 后用同一 Claude
    会话执行一次独立 `/goal clear`；`/goal pause` 等 DSH 取消当前 turn 后同样清除
    原生 goal，但 DSH goal 保持 paused，`/goal resume` 再启动。
  - 若 goal round 无法替换成单条原生命令（例如一个新 Claude 链的提示里还带着更早
    的 DSH 历史），本轮退回本地 DSH goal round，并且只在这一轮放行
    `create_goal`/`update_goal`，让本地 goal 仍可完成；其他轮次这三个工具的 schema
    仍然下发（保持工具集与缓存前缀不变），但调用会被拒绝。
  - 一旦 `create_goal`/`update_goal` 被部署主动桥接（`bridgeToolNames`，或
    `bridgeTools` 不是 `'plugins'`），原生 goal 双向映射自动关闭，DSH goal 工具
    重新成为唯一所有者。
  - Claude 原生 goal 条件最长 4000 字符；空目标或超长目标留在本地 goal round 路径。

背景：CLI 只有在宿主注册了 `canUseTool` 时才提供原生 `AskUserQuestion`；早期版本
只把 `canUseTool` 当作允许/拒绝通道，无法渲染选择题，于是摘掉原生工具、让模型
改用 DSH 的 `ask_user_question`。现在驱动会在回调里等待 DSH 的真正回答，再把答案
注入回原生工具，所以不再摘它。

`disableBuiltinAskUserQuestion` 只作为兜底保留：映射关闭且桥接了 DSH ask 工具，
或宿主没有 `userQuestions` 服务时，不提供没有可用回答路径的原生提问。
`narrateBuiltinToolErrors` 仍然保留：内置工具失败或返回「未作答」哨兵时补一行旁白，
避免静默失败。

## 思考过程可见性（thinkingDisplay / thinkingHeartbeat）

当代模型（Sonnet 4.6 / Fable 一代）默认走 **redacted thinking（加密思考）**：
`thinking_delta` 帧照常到达，但 `delta.thinking` 是**空串**，API 只流 ping 和一个
`estimated_tokens` running total。驱动早期版本的两处思考提取都要求文本非空，于是恒被
短路——一轮烧掉 650 个思考 token 的回合**一个 `reasoning-delta` 都没发出去**，GUI 里
没有思考块，只剩通用等待动画，无法区分「在想」和「卡死」。

两层修复，默认都开：

| 键 | 默认 | 作用 |
|---|---|---|
| `thinkingDisplay` | `'summarized'` | 以 CLI flag `--thinking-display` 请求 API 侧思考摘要，把可读文本要回来 |
| `thinkingHeartbeat` | `true` | 消费 `system/thinking_tokens` 帧，在加密阶段写一条会生长的点线作为活体信号 |

摘要可用时，思考块是正常的可读文本；摘要不可用（或 `thinkingDisplay: null`）时退化成：

```
🤔 Thinking (this turn's reasoning is encrypted; only progress is visible) · · ~ 550 tokens
```

真实摘要一旦出现，心跳自动让位（保留为块内历史，不再追加点）。

### 思考框限高（客户端半边，0.8.0）

思考内容一长会把整个对话撑爆。本插件从 0.8.0 起带一个**客户端半边**
（`dsh.client` + `client/client.js`，宿主自动送进浏览器执行）：

- 展开的思考正文限高 **320px**、内部滚动；改高度不用重装——在任意上层容器设
  CSS 变量 `--claude-driver-think-max-height` 即可
- **流式跟随**：思考还在流式输出时自动钉在底部，最新内容始终可见；向上滚动即
  暂停跟随，滚回底部自动恢复
- 选择器匹配稳定的 `_thinkBody` 类名后缀（不依赖 ui-chat 的构建哈希）；ui-chat
  未来改名则整体退化为原生无限高行为，不会弄坏页面

注意：这是前端样式，影响**所有模型**的思考框（包括原生 deepseek），不只 claude。
生效需要刷新页面或重启 DSH Desktop。

**坑**：query 的内联 `settings: { showThinkingSummaries: true }` 实测**不生效**
（0 字符），只有 CLI flag 管用——所以驱动走 `extraArgs`。

## 内置工具可见性（narrateBuiltinTools）

思考可见性修好之后，剩下的黑盒是**工具阶段**：原生卡片（`nativeToolCards`）只发给
**桥接的 DSH 工具**，Claude 自己的内置工具（Bash / Read / WebFetch / Task…）没有卡片，
唯一的兜底 `showToolProgress` 默认关——于是一轮花一分钟在 Bash 里的回合，在 GUI 上和
卡死长得一模一样。

`narrateBuiltinTools: true`（默认开）在承载 `tool_use` 的 assistant 消息到达时——也就是
**工具真正开跑之前**——补一行紧凑旁白，把随后的沉默归因到一个具名工具：

```
[Claude Code] ⚙ Bash · npm test
[Claude Code] ⚙ Read · lib/index.js
```

和旧的 `showToolProgress`（只有裸工具名 `正在调用工具 Bash…`）的区别是**带主语**，这也是
这行字值得占屏幕的原因。主语按固定键序取（`command` / `file_path` / `path` / `pattern` /
`url` / `query` / `description` / `prompt`），**不在表里的键永远不渲染**——所以 `Write`
显示的是路径而不是整个文件正文，新增内置工具最差只退化成裸工具名，不会漏出任意 blob。
主语压成单行并截到 80 字符。

两个旁白器互斥：`showToolProgress` 显式打开时它优先，旧输出逐字节不变，两者不会叠加。
桥接工具默认跳过（卡片已经说过了）；但当卡片不可用时（`rendersCard` 因为没有可 append 的
session 返回 false），桥接工具也会走这行旁白——否则它同样会零痕迹。

**放在哪（`toolNarrationChannel`，0.7.0）**：默认 `'reasoning'`——活动旁白和内置工具
错误旁白都追加进可折叠的「思考」块，而不是插进正文。实测把它们放正文时，`[Claude Code] ⚙`
行会直接黏在模型的句子中间，读起来是噪音。设 `'text'` 恢复 0.5.0 的正文放置。
`showToolProgress` 不受此开关影响（它承诺历史输出逐字节不变，永远走正文）。

## 后台任务（waitForBackgroundTasks）

Claude Code 用 `run_in_background` 起的任务，活在本驱动为这一步拉起的 CLI 进程里。
一次性 run（`prompt` 传字符串）下，CLI 在放出 `result` 之后约 3–5 秒**就会把它们杀掉**，
输出再也回收不到——用户看到的现象是「模型说在后台跑，但其实没跑完 / 没执行」。

实测（SDK 0.3.252，15 秒的后台任务）表明豁免需要**同时**满足三条，缺一不可：

1. 流式输入（stdin 保持打开，不能用字符串 prompt 的一次性形态）；
2. 声明 `perTaskStopAffordance`；
3. 后台任务还活着时**不要拆掉会话**。

因此驱动默认（`waitForBackgroundTasks: true`）会持有本步，直到
`background_tasks_changed` 电平信号显示存活集合为空，然后在本轮追加旁白说明结果。

**旁白的去向按严重度分流（0.9.0）**：全部 completed 的结算清单是记账不是回答，
走 `toolNarrationChannel`（默认进可折叠的思考块；设 `'text'` 回到旧的正文放置）；
**failed / 回合结束仍在运行**意味着产出可能已丢失，**始终写在正文**，
不允许被折叠掉。子代理路径的清单保持单通道不变——那是上级代理要读的数据。

```yaml
# profile 的 cordis.patch.yml 里，claude-driver 行的 config
waitForBackgroundTasks: true      # 默认；false 可逐字回到旧的一次性行为
```

**没有持有上限，这是故意的（0.18.0）**：旧版用 `backgroundTaskTimeoutMs: 300000`
在 5 分钟后结束本轮。定时器到点只能靠 `controller.abort()` 拆掉 CLI 进程才能让步骤
结束，而拆进程就会杀掉模型刚起的后台任务——正是这个功能要避免的事。2026-12-12 的
`session-ab9cce6c` 连续 8 轮各持有 300 秒后杀掉后台 agent，模型下一轮再救、再被杀。
现在等待只在存活集合清空或调用方 abort 时结束；旧 profile 里残留的
`backgroundTaskTimeoutMs` 被忽略，不再生效。

代价与边界：**一个长后台任务会让这一轮聊天一直等到它结束**（没有超时上限）；
调用方 abort（用户点停止、DSH 关闭）仍会立即释放，此时任务确实随进程结束，旁白会
说明「Turn interrupted; background tasks ended with it」。`ambient`（CLI 自己的
维护型任务）不计入等待。

**subagent（委派）路径同享此修复**：`claude-code` subagent provider
（`lib/subagent-provider.js`）复用同一份实现（`lib/background-tasks.js`），默认
同样 `waitForBackgroundTasks: true`，且读的是同一份 `settings`——profile 补丁里
给 claude-driver 行配的 `waitForBackgroundTasks` 对委派任务同样生效，无需单独配置。这修的是「委派任务经常失败」里的一类真实成因：被委派的
Claude Code 自己起的后台工作在旧实现下会被静默杀掉，看起来像是任务没做完。

## 回合首字延迟与预热（prewarm）

每一轮对话驱动都要拉起一个全新的 Claude Code CLI 进程，其**本地** bootstrap 约需
3.5–4s（2026-09-16 实测：API 指到黑洞地址 init 帧照样 3.56s 出现，纯本地零网络；
fresh 与 resume 完全一样；CLI 2.1.234 与 2.1.260 一样——升级救不了）。再叠加 API
首字 4–6s（每轮约 4 万 token 的固定系统开销），用户体感就是「每条消息固定等十秒起」。

`prewarm: true` 后，回合一收尾驱动就用 `resume` + 开放式流式输入把**下一轮**的
CLI 进程先拉起来晾着——4s 初始化全部发生在用户阅读上一条回答的空闲期。下一条消息
到达时若与预热进程完全匹配（同 resume id / 模型 / 思考档 / 桥接工具集）则直接**推入**
其输入流（实测端到端：冷 9.7s → 领养 4.5s）；任何不匹配、进程死亡、TTL 过期都原样
走冷路径，最坏情况等于现状。注意事项：

- 依赖 `waitForBackgroundTasks`（开放输入传输层）；关闭它则预热不生效。
- 每回合结束会挂一个空闲 CLI 进程（全局上限 2 个，跨会话 LRU 淘汰；
  `prewarmTtlMs` 到期自动回收；压缩/`/claude-fresh`/切模型都会废弃它）。
- 只加速「同一会话的下一轮」；新会话第一条消息仍是冷启动。
- 切模型的第一轮除了冷启动还要付一次 prompt cache 重建（缓存按模型隔离，约 20s 级），
  与本功能无关，属 API 侧行为。
- 处置预热进程**必须**走「关输入流 + abort」——对开放输入的 SDK query 调
  `iterator.return()` 会永久挂起（实测），这是实现内注释反复强调的坑。

## 与 dsh-claude-code 配合：prompt 缓存 TTL（ENABLE_PROMPT_CACHING_1H）

> 背景（本机实测踩坑记录，2026-09）：claude-driver 与 dsh-claude-code 两个插件
> 配合使用（主模型切到 claude-code + 用 `claude_code` 工具委派），主模型委派出去
> 的子任务**经常跑超过 5 分钟**。Claude 的 prompt caching 默认 TTL 是 **5 分钟**，
> 对话间隔一旦超过 5 分钟，上一轮写入的缓存全部失效，下一轮要**重新写缓存**
> （`cache_creation` 计费），长对话反复失效会白烧大量 token。
>
> 解法：给 Claude Code 设置环境变量 **`ENABLE_PROMPT_CACHING_1H=1`**，把 prompt
> cache TTL 从默认 5 分钟提到 **1 小时**（Claude Code ≥ 2.1.108 起支持，API key /
> Bedrock / Vertex / Foundry 通用；旧的 `ENABLE_PROMPT_CACHING_1H_BEDROCK` 已弃用
> 但作为别名仍被兼容）。1 小时 TTL 的缓存写入费率高于 5 分钟，但对
> 「委派/后台任务经常跨 5 分钟」的用法整体是省 token 的——这正是本机设成 1h 的原因。

设置方式（任选其一，都会透传给本插件拉起的 Claude Code 子进程）：

```sh
# 1) 写入 shell 配置（推荐，重启 DSH 生效）
echo 'export ENABLE_PROMPT_CACHING_1H=1' >> ~/.profile

# 2) 当前 shell 一次性（仅本次会话）
export ENABLE_PROMPT_CACHING_1H=1

# 3) 或在 ~/.claude/settings.json 的 "env" 块里：
#    { "env": { "ENABLE_PROMPT_CACHING_1H": "1" } }
```

相关的控制变量：

| 变量 | 作用 |
|---|---|
| `ENABLE_PROMPT_CACHING_1H=1` | 请求 1 小时 prompt cache TTL（默认 5 分钟） |
| `FORCE_PROMPT_CACHING_5M=1` | 强制回到默认 5 分钟 TTL |
| `DISABLE_PROMPT_CACHING=1` | 完全禁用 prompt caching（优先于上面的开关） |

## 省 token（最小用量配置）

真正烧钱的往往不是单次 prompt 的大小，而是前缀多久变一次：前缀不变是 cache read，变了就整段重写成 cache write（1.25×）。促使修掉 Artifact 问题的 $36.55 会话很能说明量级：发生工具块形态变化的 65 个请求带来 5.27M cache-write token，占全部 cache write 的 89.7%（按标价约 $21），其中 62 次是 Artifact 的形态切换。

保留 DSH 默认项、只裁剪其余部分的配置：

```yaml
# profile patch 里 claude-driver 的 config
autoDiscoverModels: false
models: [fable, sonnet, opus, haiku]   # 或你自己的模型白名单
disallowedTools:
  - Artifact
  - Bash
  - Read
  - Edit
  - Write
  - Glob
  - Grep
  - NotebookEdit
  - WebSearch
  - WebFetch
  - TodoWrite
  - CronCreate
  - CronDelete
  - CronList
  - EnterPlanMode
  - ExitPlanMode
  - Skill
  - ReportFindings
  - ScheduleWakeup
  - DesignSync
  - EnterWorktree
  - ExitWorktree
  - Monitor
  - PushNotification
  - RemoteTrigger
strictMcpConfig: true
```

- **让工具块保持稳定（`disallowedTools`）。** 每个 DSH 回合都会新起一个 CLI 进程，`claude-artifacts` 连接器是否已经注册在回合之间可能不同；工具块于是在 Claude 内置的 `Artifact`（自身还有长/短两种描述）和 `mcp__claude-artifacts__*` 之间切换。在 Claude CLI 2.1.348 上，禁止 `Artifact` 会摘掉内置工具，`claude-artifacts` 连接也不再出现，这个切换随之消失。上面完整的 25 个名字就是 D3 工具面：剩下的原生工具是 Task/Agent、ListAgents、SendMessage、TaskStop、ToolSearch，再加上桥接的 DSH 工具。`ToolSearch` 是故意保留的——去掉它会让 deferred 工具实体化，反而抬高 prompt token。`disallowedTools` 也会传入 Claude 自己的 `Agent`/`Task` 子代理：探针确认被禁的内置工具在子代理里同样不存在，而显式 MCP 工具仍能到达子代理。
- **固定模型清单就别开发现。** 已经有固定的 `models` 白名单时，`autoDiscoverModels: false` 省掉周期性的发现 CLI 进程；发现本身是纯控制请求（无用户回合、无会话文件）。
- **`strictMcpConfig: true` 是为了确定性，不是省 token。** 它去掉 `claude.ai`/动态 MCP 连接器，同时保留显式传入的 `dsh-tools` 桥，并且同时传给主回合与 `claude-code` 子代理的 SDK；它不能替代对 Artifact 的禁止。实测 token 影响可忽略：探针里为 6,358 → 6,348 和 19,273 → 19,272。
- **提示与桥接保持默认。** `systemPromptMode: 'full'` 保留 DSH 的操作型系统提示，`bridgeTools: true` 保留桥接调用上的 DSH 沙箱与审批；`bridgeTools: 'plugins'`、`'none'`/`'user'` 只是上文介绍过的进一步旋钮，不属于最小配置。

无头探针结果（Haiku、`maxTurns: 1`、关闭 prompt caching、不接 DSH 桥）：Artifact-only 23 个工具 / 19,273 prompt token → D2（不含 `Glob`/`Grep` 的 23 名字集合）7 个工具 / 6,358 → D3（完整 25 个名字，加上 `Glob`/`Grep`）5 个工具 / 4,798。生产环境还会带上桥接的 DSH schema，所以绝对总数不同；应用这套配置后生产环境的实际节省**尚未重新测量**。

## 模型适配（新模型如何处理）

模型目录默认由 Claude 的 `query.supportedModels()` **自动发现**（`autoDiscoverModels: true`）。发现是纯控制请求：输入流不产生任何用户消息，拿到 `supportedModels()` 后立刻关闭输入并中止进程，因此刷新不会跑模型回合，也不会写 Claude 会话文件。
Claude 的模型别名（`fable`/`sonnet`/`opus`/`haiku`）指向各自家族**最新版**，因此：

- **版本升级（如 Fable 5.1）**：`fable` 别名自动跟随，**无需任何改动**。
- **全新模型家族**：升级 SDK 并重启 DSH 即自动出现在选择器——
  ```sh
  dsh plugin --profile desktop up @anthropic-ai/claude-agent-sdk
  # 然后重启 DSH
  ```

可选配置：在插件的 profile 补丁里给 claude-driver 行加 `autoDiscoverModels: false`（只用下面的
`models` 清单或内置别名，并省掉周期性的发现进程），或用 `models` 显式给出精确白名单/标签。`contextWindow` 解析自
`resolvedModel` 的 `[…]` 后缀（如 `claude-opus-5[1m]`），否则回退到内置已知模型表。

## 依赖要求

- DSH（DeepSeek Harness），`web` / `desktop` profile 目录布局（`~/.dsh/profiles/`）
- Node ≥ 22
- Claude 订阅 + `claude` CLI 可用（或 SDK 的平台二进制包）
- **出网 IP 是数据中心 IP 时需要代理**（Anthropic 会 403），（需自行配置 `proxy`，且代理必须真的在运行）

## 安装（手动，Linux）

推荐直接用上面的 `dsh plugin add`。手动安装：

```sh
git clone https://github.com/anthony1x6000/dsh-claude-driver.git
cp -r dsh-claude-driver ~/.dsh/profiles/node_modules/dsh-claude-driver
# 绝不要在 profiles/node_modules/ 根目录跑 npm i（会剪掉 dsh 自管理的链接）
cd ~/.dsh/profiles/node_modules/dsh-claude-driver && npm i --no-save
```

把 `cordis.patch.yml` 合并进 `~/.dsh/profiles/<profile>/cordis.patch.yml`
（`dsh web` 用 `web` profile）。数据中心 IP 需自行设置 `proxy`。

### 3. 启用 subagent 工具 + 唤醒插件（可选但推荐）

按 `deploy/preset/` 里的两样，编辑你使用的 agent preset（`~/.dsh/.agent-presets/<preset>/agent.cordis.yml`）：
- 去掉 `tool-subagent-claude-code` 行的 `disabled`（并在 `plugins/` 放 `dsh-tool-claude-code-wakeup.mjs`）——详见 `deploy/preset/agent.cordis.yml.snippet`。

### 4. 重启 DSH

## 切换主模型

- **界面**：会话模型选择器 → "Claude Code" 分组 → 选模型（默认 fable，重活用 opus）
- **或 settings.yaml**：`agent-default-model` 改为 `provider: claude-code` / `model: fable`

## 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `provider` | `claude-code` | 接管的路由名 |
| `model` | `fable` | 默认模型 |
| `pulseMs` | `10000` | 静默多久后显示「仍在工作」心跳（之后间隔逐步拉长到 60 秒封顶）；`0` 关闭 |
| `builtinToolCards` | `true` | Claude Code 内置工具（Bash/Read/Edit/Write/Grep/Glob/WebFetch/WebSearch…）渲染为 DSH 原生工具卡片，而不是思考块里的文字行；`false` 恢复文字旁白 |
| `autoInstallCli` | `true` | 本机没有可用的 Claude Code CLI 时才自动安装（先检查：配置路径 → SDK 自带 → 私有安装 → `~/.local/bin` → PATH）；`false` 只报告不安装 |
| `preferDshTools` | `false` | 显式设为 `true` 时，若某 DSH 同类工具已桥接（计划模式、定时、待办、网页搜索/抓取），隐藏 Claude Code 的重复内置工具（`EnterPlanMode`/`ExitPlanMode`、`Cron*`、`TodoWrite`、`WebSearch`/`WebFetch`）。默认关闭：原生工具全部保留，由代码映射到 DSH 界面 |
| `nativeCompaction` | _(已忽略)_ | 兼容保留的旧开关：压缩现在**只**走 Claude 自己的 `/compact`（同一 session id），失败时报错（`NATIVE_COMPACTION`）、绝不清链或另开会话；设 `false` 无效果 |
| `usageStopPercent` | `95` | 5 小时套餐窗口用到此百分比时，当前回合在安全边界停下（保留已完成的工具结果），到窗口重置前拒绝所有 Claude 回合（含子代理）；`false` 关闭 |
| `weeklyStopPercent` | `98` | 每周套餐窗口用到此百分比时执行同样的停摆（窗口按天重置，停摆可能持续数天）；`false` 关闭 |
| `usagePollMs` | `20000` | 本回合的查询打开期间，每隔多少毫秒读一次套餐用量控制请求（`rate_limit_event` 与 CLI 的限额文本仍会立即触发）。Claude 自己的子代理和长后台任务可能在分钟级里没有任何顶层消息，只靠消息边界采样会漏掉整个烧配额阶段；`0` 只在消息边界采样 |
| `usageStopCompaction` | `true` | 停摆后是否用 Claude 自己的 `/compact` 压缩一次在线会话；压缩在 agent 进入 idle 时以 `/compact` 命令执行，会话里会出现可见的 `/compact` 卡片与压缩标记 |
| `usageStopEndSession` | _(已忽略)_ | 兼容保留的旧开关：停摆压缩**保留**同一 Claude 会话（套餐窗口按账号计，结束会话无法重置配额，只会多付一次冷启动）；设 `true`/`false` 均无效果 |
| `compactAtTokens` | `0` | 上下文达到该 token 数（上一请求的 input + cache read + cache write）后，在下一回合结束、agent 进入 idle 时用 Claude 自己的 `/compact` 压缩在线会话（走 `/compact` 命令，会话里有可见的压缩标记），并保持同一 Claude 会话；`0` 关闭。压缩失败会重新武装，下一回合再试 |
| `delegateTool` | `true` | 注册 `delegate` 工具：Claude 随时可以把一个完整任务交给全新的 DSH 子会话，并阻塞等待它的最终回答；子会话模型由 `model`（`provider/model` 或裸模型 id）指定 |
| `delegateProvider` | `spawn` | `delegate` 使用的子代理后端；必须支持子会话模型选择（`agentOptions`），进程内 `spawn` 后端满足 |
| `delegateModels` | _(unset)_ | 子会话路由的优先顺序（每项 `provider/model` 或裸模型 id），未设置时用内置的 DeepSeek 优先链（`deepseek-v4.1-flash` → 其他 DeepSeek → 其他可用模型） |
| `delegateTimeoutMs` | `0` | 单次 `delegate` 调用的上限；`0` 一直等待子会话，超时会停止子会话并让调用失败，避免卡死父回合 |
| `subagentModelRoutes` | _(unset)_ | 本驱动写入会话的 subagent 模型选择白名单（DSH 的 `subagent` 显式指定 `provider`/`model`、`list_subagent_models` 都依赖它）。未设置：`delegateModels` 的各项加上 `delegate` 默认的 DeepSeek 优先路由、`opencode-go` 路由实际提供的全部模型，以及 Claude 别名（`sonnet`、`opus`、`haiku`、`fable`）。数组则按字面指定白名单（每项 `provider/model` 或裸模型 id）。`false` 完全不碰会话策略 |
| `mirrorSubagents` | `true` | 把 Claude 自己拉起的子代理（`Agent`/`Task` 工具）镜像成真正的 DSH 子会话：父会话记一条目录，子会话里是委派提示词和完整转录。`false` 只保留启动卡片和 `claude-task` 后台任务 |
| `models` | _(unset)_ | 模型白名单（Settings → Models 的 Claude Code 卡片写的就是它）。未设置或为空 = 全部模型；非空数组则是精确白名单，按数组顺序只提供这些模型。默认由 Claude Code 自己的 `supportedModels()` 提供名称（如 `Sonnet 5.5`）、版本与上下文窗口，新模型发布后自动出现 |
| `autoDiscoverModels` | `true` | 用 Claude Code 自己的 `supportedModels()` 发现模型（纯控制请求：无用户回合、无 Claude 会话文件）。`false` 只用 `models`/内置别名，也不再启动周期性的发现进程 |
| `modelRefreshMs` | `600000` | 成功发现后的缓存时长；到期自动刷新，新模型无需重启即出现 |
| `modelRetryMs` | `30000` | 发现失败后的重试间隔（不会永久缓存失败结果） |
| `discoveryTimeoutMs` | `15000` | 单次发现超时，超时回落到别名列表，不会卡住选择器 |
| `effort` | `medium` | 思考强度 |
| `maxTurns` | _(unset)_ | 单步内部工具循环上限；未设置时不封顶（长目标回合可超过 100 次工具调用），设为数字则封顶 |
| `cwd` | _(unset)_ | Claude 启动的工作目录。未设置时主回合用 DSH 会话的 `session.header.cwd`（旧 `meta.cwd`、`options.cwd` 依次兜底，最后才退回宿主启动目录）；`claude-code` 子代理用 DSH 传入的 `request.cwd`，再退回父会话 `header.cwd` → 旧 `meta.cwd`；子代理拿不到可用目录时直接报错，而不是退回宿主启动目录。显式填绝对路径则两者都以它为准 |
| `nice` | `19` | 每个 Claude CLI 进程（回合、预热、模型发现、原生压缩、子代理、登录、探针）的调度优先级；`19` 为最低优先级，让模型工作主动让出 CPU，`false` 使用宿主默认。受限宿主（无权限降低优先级）会保持默认，属尽力而为 |
| `permissionMode` | _(unset)_ | 未设置时**跟随 DSH 会话权限**：`danger-full-access`→`bypassPermissions`，`workspace-write`→`acceptEdits`，`read-only`→`plan`。显式设置则始终优先 |
| `followDshPermissions` | `true` | 设为 `false` 则固定使用旧默认 `acceptEdits`，不再读取 DSH 权限 |
| `mirrorBackgroundJobs` | `true` | 把 Claude Code 自己的后台任务镜像为 DSH job（`job_list` / `job_output` / `job_kill` 可见） |
| `proxy` | _(none)_ | 代理地址；默认不设置。只在出网 IP 被 Anthropic 403 时配置，且必须真有进程在监听 |
| `startupTimeoutMs` | `120000` | Claude Code 启动后这么久没有任何输出就判定卡死并报错 |
| `apiRetryLimit` | `3` | 连续网络层 API 重试达到此数即判定不可达并报错（不再无限转圈） |
| `resumeChain` | `true` | 复用 Claude 会话 |
| `prewarm` | `false` | 回合一结束就预启动下一轮的 CLI 进程，下一条消息跳过约 4s 本地初始化（见下节） |
| `prewarmTtlMs` | `900000` | 预热进程空闲多久未被领养即回收（15 分钟） |
| `partialStream` | `true` | token 级流式 |
| `thinkingDisplay` | `'summarized'` | 请求 API 侧思考摘要（`'omitted'` 关闭摘要，`null` 用 CLI 默认） |
| `thinkingHeartbeat` | `true` | 加密思考阶段的活体心跳（见下节） |
| `showToolProgress` | `false` | 旧版裸工具名进度旁白（默认关；开启后优先于下一行） |
| `narrateBuiltinTools` | `true` | 内置工具带主语的活动旁白（`⚙ Bash · npm test`，见下节） |
| `toolNarrationChannel` | `'reasoning'` | 工具旁白放思考块（默认）还是正文（`'text'`，0.5.0 行为） |
| `nativeToolCards` | `true` | 桥接工具原生卡片 |
| `bridgeTools` | `true` | DSH 工具桥接：`true` 全桥，`'plugins'` 只桥接 `DSH_CORE_TOOLS` 之外的插件工具（Claude 内置工具就是核心工具集，DSH 同名工具不再重复下发），`false` 全关 |
| `deferBridgedTools` | `true` | 按需加载的桥接工具：默认 `true` 延迟全部桥接工具，`false` 或 `[]` 关闭；也可用名字 / `前缀*` 列表只延迟指定的工具；其 schema 不再随每次请求下发，由 Claude 的 ToolSearch 按需取用 |
| `coreTools` | _(unset)_ | `bridgeTools:'plugins'` 时用于覆盖内置的 DSH 核心工具名集合 |
| `bridgeToolNames` | `[]` | 即使属于 DSH 核心工具也强制桥接的名字。默认不强制：`AskUserQuestion` 与原生 goal 由驱动在代码里映射，不再用同名 DSH 工具替代 |
| `mapNativeAskUserQuestion` | `true` | 拦截 Claude 原生 `AskUserQuestion`，经 DSH 的 `userQuestions` 服务弹出问题卡片，并把选择/自定义文本回填为 `updatedInput.answers`。宿主没有该服务时退回旧行为（需要时桥接 DSH `ask_user_question`，否则不提供原生提问工具） |
| `mapNativeGoals` | `true` | DSH 与 Claude 的双向 goal 映射：DSH `/goal` 的 goal round 正常路径替换成一条 Claude 原生 `/goal <objective>`，`active_goal` 镜像回 DSH goal 行（只显示，不启用 DSH 的 goal-round driver）；`/goal edit`、`clear`、`pause`、`resume` 转成原生控制。仅当 DSH 的 `create_goal`/`update_goal` 未被桥接时生效；一旦桥接自动关闭，由 DSH goal 工具拥有 goal 行。`false` 关闭两个方向 |
| `systemPromptMode` | `'full'` | 系统提示：`'full'` 追加 DSH 组装的完整提示与 system 消息；`'user'` 只追加操作者指令文件（`AGENTS.md` 仍以 user 消息送达，会重复）；`'none'` 不追加，只用 Claude Code 自带预设（`AGENTS.md` 与 skills 仍以 user 消息送达） |
| `userPromptFiles` | _(unset)_ | `systemPromptMode:'user'` 的指令文件（绝对路径）；默认 `~/.dsh/AGENTS.md` + 工作区及其上级目录的 `AGENTS.md`，合计上限 64 KiB |
| `registerCatalog` | `true` | 进模型选择器 |
| `waitForBackgroundTasks` | `true` | 持有本步直到后台任务跑完（否则它们被杀） |
| `harvestOrphanedSubagents` | `true` | 下一轮抢救随进程死掉的子代理产出 |
| `disableBuiltinAskUserQuestion` | `true` | 在没有可用回答路径时屏蔽 Claude 内置 `AskUserQuestion`（映射关闭且桥接了 DSH ask 工具，或宿主没有 `userQuestions` 服务）。映射可用时不会屏蔽 |
| `narrateBuiltinToolErrors` | `true` | 内置工具调用失败时补一行旁白，杜绝静默失败 |
| `disallowedTools` | `undefined` | 额外不提供给 Claude Code 的工具名；主回合与 `claude-code` 子代理都会收到，并会传入 Claude 自己的 `Agent`/`Task` 子代理。`Artifact` 还能阻止 `claude-artifacts` 连接器出现，止住工具块形态切换造成的缓存重写；最小配置的 25 个名字见「省 token」 |
| `strictMcpConfig` | `false` | 设为 `true` 时把 SDK 的 `strictMcpConfig` 传下去：只保留显式传入的 `dsh-tools` 桥，不加载 `claude.ai`/动态 MCP 连接器；主回合与 `claude-code` 子代理都生效。用于确定性，不是省 token（实测约 10 token 差异），也不能替代 `disallowedTools` 对 `Artifact` 的禁止 |
| `approveBuiltinTools` | `false` | 内置工具走 DSH 审批（开启后每个 Bash 弹一次"允许一次"） |
| `builtinAllowlist` | `['Read','Grep','Glob']` | 开启审批后仍直接放行的只读内置工具 |

## 架构边界（重要，先读）

主模型切成 Claude Code 后，**"模型记忆/上下文归 Claude Code，不归 DSH"**。因此：

- **仍生效**：会话持久化、GUI、工具卡片、工作区/附件、沙箱审批（桥接 DSH 工具）、子代理调度。
- **半生效**：会话历史/系统提示只在 **fresh 首次调用**传给 Claude；resume 后续轮不重发（Claude 保留自己的记忆）。
- **基本不生效**：所有靠 `systemPrompt` 注入模型上下文的 DSH 插件（记忆注入、会话级 context、prompt 变量、自动回忆）——DSH 组装的上下文到不了 Claude 眼前。
- **结论**：想要 DSH 的记忆/上下文生态完整生效 → 用「deepseek 主模型 + Claude Code 委派」；主模型用 Claude Code → 把记忆交给 Claude Code 自己（`CLAUDE.md`、项目记忆等原生能力）。

### Claude 自己的子代理现在会出现在界面里（`mirrorSubagents`）

Claude Code 用 `Agent`/`Task` 工具自己拉子代理，这些子代理跑在本驱动为该步拉起的 CLI 进程内部。DSH 的子代理目录只认会话，而框架的进程外 subagent provider 不发布本地 child，所以这类子代理以前只留下启动卡片和一条 `claude-task` 后台任务，既没有转录也点不开。

打开 `mirrorSubagents`（默认开启）后，每次子代理启动都会变成一个真实的 DSH 子会话：

- 委派方会话记一条 `subagent/catalog`，于是子代理出现在会话头部的 agent 树里；
- 子会话带子代理身份（`subagent/descriptor`）、以委派提示词作为第一条 user 消息，并把 SDK 转发的对话（`forwardSubagentText`：文本、思考、工具调用及其结果）写成转录；
- 启动调用自己的结果（后台子代理则是它的 task notification）会收尾该子会话的 turn；子会话是普通的持久化会话（第一条事件写入前就已向 profile 的会话持久化层登记，之后仍可重新打开），存好之后才从活跃 store 里摘下，状态显示为已结束而不是一直在跑；
- 子代理再拉子代理时，会嵌套在它自己下面。

点开那一行就能看到子代理做了什么。委派方会话本身不会多出任何内容；镜像失败只记日志，绝不影响该轮。

### 委派任务为什么不出现在 agent 追踪 UI（顶部标签页 / list_agents）里

`claude-code` subagent provider 是 `@deepseek-ai/dsh-subagent` 定义的**远程 provider**
（拉起一个进程外的 Claude Code CLI，不是 DSH 原生的进程内子会话）。该包 README 原文：

> 本地运行会在 `start()` 兑现前发布普通的子 agent／会话……以 `SubagentRun.localAgent`
> 公开准确的子 agent……**远程提供方则生成 parent 作用域的生命周期 id，并返回
> `localAgent: undefined`；由于没有本地 child 会话，其一次性运行不会进入基于追踪的
> 枚举结果。**

所以：

- 委派任务不会出现在按 `localAgent`/`list_agents`/`listChildren` 枚举的 agent 列表或
  UI 标签页里——这是框架对"远程 provider"的既定约定，不是本插件的疏漏。框架自带的另一个
  远程 provider（ACP）面对的是完全相同的限制（见该包 README「已知限制与暂缓事项」）。
- 委派没有独立的可追踪会话可以承接输出，因此结果只能作为这次委派工具调用本身的返回值，
  出现在发起委派的当前会话里——这也是为什么委派任务的输出内容会"刷"在当前会话，而不是
  单独收纳在一个专属面板里。
- 真要解决，需要在框架层给远程 provider 补一条可追踪的本地会话镜像（持久化远端 session id
  + 逐子 agent 的继续执行能力声明），工作量在 `@deepseek-ai/dsh-subagent`，不在本插件；
  详见该包 README「已知限制」里 ACP 那条的描述，两者需要的机制是同一件事。

注意区分两种「子代理」：以上说的是 **DSH 的 `subagent` 工具把任务委派给 Claude Code**（远程 provider，没有本地 child）。而 **Claude 自己用 `Agent`/`Task` 拉起的子代理** 走的是本驱动的镜像（见上一节 `mirrorSubagents`），它们会作为 DSH 子会话出现在目录里。

委派出去的那次运行同样是一整个 Claude 对话，所以它现在与主路由共享两件事：**套餐窗口守卫**（`usageStopPercent`/`weeklyStopPercent`；它自己读到超线会触发全局停摆，别处触发停摆会立刻中止它，停摆以带提示的优雅失败返回，父会话不会重试）和 **`CLAUDE_CODE_AUTO_COMPACT_WINDOW`**（`compactAtTokens` 生效时，长时间多轮委派也会在运行中由 Claude 自己压缩上下文，而不是一直涨到窗口上限）。

## 合规与风险（如实）

官方 SDK 是 Anthropic 支持的构建方式，但"第三方 harness 驱动 Claude Code"处于官方生态边缘；异常用量可能触发审查。请保持个人用量、不伪装客户端。token 全程由 SDK 管理、不落盘。

## 测试

需代理 + Claude 登录。`npm i --no-save` 后：

```sh
node test-run.mjs                 # 文本 + 工具桥接
node test-subagent-provider.mjs   # subagent provider（真实 SDK）
node test-resume-smoke.mjs        # resume 续接（真实 SDK 两连发）
node test-resume-plan.mjs         # 离线单测
node test-model-catalog.mjs       # 目录适配器
node test-tool-progress.mjs       # 进度旁白
node test-native-tool-cards.mjs   # 原生卡片事件
node test-cross-model-and-fresh.mjs # 跨模型配对 + 清链/命令
node test-background-tasks.mjs             # 主模型路径 waitForBackgroundTasks（离线单测）
node test-subagent-background-tasks.mjs    # subagent 路径 waitForBackgroundTasks（离线单测）
node test-thinking-stream.mjs              # 思考块可见性（真实 SDK；NO_SUMMARY=1 验心跳兜底）
node test-ask-user-question.mjs            # 旧版 AskUserQuestion 屏蔽兜底 + 静默失败旁白（离线单测）
node --test test/native-mapping.test.mjs   # 原生 AskUserQuestion / active_goal 镜像（离线单测）
node --test test/native-goal-routing.test.mjs # DSH goal <-> Claude 原生 /goal 双向路由（离线单测）
```

## 路线图（未做）

- 存量会话（已含孤儿 tool 消息）的跨模型自愈（需 adapter 侧容错）
- 审批的"会话级总是允许"记忆（wire schema 只支持 allow-once，见 `approveBuiltinTools`）
- subagent 的 continuable 续接（上游 dsh-subagent descriptor schema 未开放）
- subagent 路径的内置工具审批（当前只桥了主模型路径）

## 目录

```
lib/index.js              主模型接管 + 桥接 + 卡片 + resume 链 + 命令
lib/model-catalog.js      模型选择器目录适配器 + 模型发现
lib/subagent-provider.js  claude-code subagent provider
lib/background-tasks.js   waitForBackgroundTasks 共享实现（主模型路径 + subagent 路径都用）
lib/claude-executable.js  SDK 原生二进制回退
deploy/                   安装模板（cordis.patch.yml + preset 片段）
```
