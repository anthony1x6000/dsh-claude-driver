// Real Claude CLI: a background task Claude starts shows up as a DSH job,
// settles with its real output, and a DSH-side kill actually stops the process.
// The Anthropic API is a local double that asks Claude for a background Bash.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { apply } from '../lib/index.js'
import { startMockAnthropic } from './support/mock-anthropic.mjs'

const require = createRequire(import.meta.url)
let hasCli = true
try { require.resolve('@anthropic-ai/claude-agent-sdk-linux-x64/claude') } catch { hasCli = false }
const e2e = { skip: !hasCli && 'no claude binary available', timeout: 120000 }

const work = mkdtempSync(join(tmpdir(), 'e2e-bg-'))
const claudeHome = mkdtempSync(join(tmpdir(), 'e2e-bg-home-'))
const saved = {}
const setEnv = (vars) => { for (const [k, v] of Object.entries(vars)) { if (!(k in saved)) saved[k] = process.env[k]; process.env[k] = v } }
let mock

before(async () => {
  mock = await startMockAnthropic((body) => {
    if (!body.tools?.length) return [{ text: 'title' }]
    const convo = JSON.stringify(body.messages ?? [])
    if (convo.includes('PLAIN QUESTION')) return [{ text: 'plain answer' }]
    if (convo.includes('<task-notification>')) return [{ text: 'follow-up saw the outcome' }]
    if (convo.includes('tool_result')) return [{ text: 'started it' }]
    const command = /RUN<<(.+?)>>/.exec(convo)?.[1]
    return [{ tool_use: { id: 'toolu_bg1', name: 'Bash', input: { command, description: 'background work', run_in_background: true } } }]
  })
  setEnv({ ANTHROPIC_BASE_URL: mock.url, ANTHROPIC_API_KEY: 'sk-ant-e2e', CLAUDE_CONFIG_DIR: claudeHome, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' })
})
after(async () => {
  await mock?.close()
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  rmSync(work, { recursive: true, force: true })
})

function fakeJobs() {
  const records = []
  return {
    records,
    start(spec) {
      const rec = { spec, appended: [], progress: [] }
      const handle = { id: `claude-task-${records.length + 1}`, append: (t) => rec.appended.push(t), updateProgress: (l) => rec.progress.push(l) }
      rec.hooks = spec.run(handle)
      rec.done = rec.hooks.done.then((o) => { rec.outcome = o; return o })
      records.push(rec)
      return handle.id
    },
  }
}

function mount(jobs, config = {}) {
  const session = { id: 'sess-bg', events: [], header: { cwd: work } }
  const services = {
    agents: { currentInitiator: () => ({ id: 'a1', session }) },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    jobs,
  }
  let handler
  apply({ logger: { info() {}, warn() {} }, on: (e, fn) => { if (e === 'llm/stream') handler = fn }, get: (n) => services[n] }, { cwd: work, resumeChain: false, ...config })
  return async (command, options = {}) => {
    const chunks = []
    const messages = [{ role: 'user', content: [{ type: 'text', text: `go RUN<<${command}>>` }] }]
    for await (const c of handler({ provider: 'claude-code', model: 'sonnet', messages, ...options }, () => { throw new Error('not claimed') })) chunks.push(c)
    return chunks
  }
}
const textOf = (chunks) => chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
const waitFor = async (cond, ms, label) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for ${label}`); await new Promise((r) => setTimeout(r, 50)) } }

test('e2e: a Claude background task is mirrored as a DSH job and settles with its output', e2e, async () => {
  const jobs = fakeJobs()
  const seen = []
  const queryImpl = (args) => {
    const live = query(args)
    const recorded = (async function* () { for await (const msg of live) { seen.push(msg); yield msg } })()
    return Object.assign(recorded, { stopTask: (id) => live.stopTask(id) })
  }
  const chunks = await mount(jobs, { queryImpl })('echo bg-output-marker; sleep 1')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(jobs.records.length, 1, 'exactly one DSH job for the one background task')
  const [rec] = jobs.records
  assert.equal(rec.spec.kind, 'claude-task')
  assert.equal(rec.spec.owner, 'sess-bg')
  assert.match(rec.spec.label, /background work|echo bg-output-marker/)
  const outcome = await Promise.race([rec.done, new Promise((_, rej) => setTimeout(() => rej(new Error('job never settled')), 5000))])
  assert.equal(outcome.status, 'completed')
  assert.match(rec.appended.join(''), /bg-output-marker/, 'the task output reached the job ring')
  assert.match(textOf(chunks), /started it\n\nfollow-up saw the outcome/, 'Claude\'s own follow-up turn is part of the answer')
  // The driver waits only briefly for a follow-up, so the CLI must announce it before the model answers.
  const afterNotice = seen.slice(seen.findIndex((msg) => msg.subtype === 'task_notification'))
  const announced = afterNotice.findIndex((msg) => msg.subtype === 'init')
  assert.ok(announced > 0 && announced < afterNotice.findIndex((msg) => msg.type === 'stream_event'), 'init precedes the first token')
})

test('e2e: killing the DSH job stops the real background process', e2e, async () => {
  const jobs = fakeJobs()
  const flag = join(work, 'should-not-exist')
  const turn = mount(jobs)(`sleep 30; touch ${flag}`)
  await waitFor(() => jobs.records.length === 1, 60000, 'the job to be registered')
  const started = Date.now()
  jobs.records[0].hooks.cancel('killed from DSH')
  const outcome = await Promise.race([jobs.records[0].done, new Promise((_, rej) => setTimeout(() => rej(new Error('kill never settled the job')), 20000))])
  assert.equal(outcome.status, 'killed')
  const chunks = await turn
  assert.ok(Date.now() - started < 25000, 'the kill ended the turn promptly instead of waiting out the sleep')
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(existsSync(flag), false, 'the process was really stopped')
})

test('e2e: the turn after an interrupted background task answers the new prompt', e2e, async () => {
  const jobs = fakeJobs()
  const sessionId = 'sess-bg'
  const run = mount(jobs, { resumeChain: true, harvestOrphanedSubagents: false })
  const stop = new AbortController()
  const command = 'sleep 30'
  const first = run(command, { sessionId, signal: stop.signal })
  await waitFor(() => jobs.records.length === 1, 60000, 'the job to be registered')
  stop.abort()
  await first
  const messages = [
    { role: 'user', content: [{ type: 'text', text: `go RUN<<${command}>>` }] },
    { role: 'assistant', content: [{ type: 'text', text: 'started it' }] },
    { role: 'user', content: [{ type: 'text', text: 'PLAIN QUESTION' }] },
  ]
  const chunks = await run(command, { sessionId, messages })
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.match(textOf(chunks), /plain answer/)
})
