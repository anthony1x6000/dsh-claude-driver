// Native goal controls wait for the agent's idle phase before running.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { waitForIdle } from '../lib/idle.js'

test('waitForIdle resolves from either side and times out a stuck driver', async () => {
  assert.equal(await waitForIdle({ status: 'idle' }), true)
  assert.equal(await waitForIdle({ status: 'running' }), true, 'no whenIdle: the caller retries')
  assert.equal(await waitForIdle({ status: 'running', whenIdle: async () => {} }), true)
  assert.equal(await waitForIdle({ status: 'running', whenIdle: () => { throw new Error('gone') } }), true)
  let release
  const slow = waitForIdle({ status: 'running', whenIdle: () => new Promise((resolve) => { release = resolve }) }, { timeoutMs: 20 })
  assert.equal(await slow, false, 'a driver that never idles gives up instead of hanging')
  release()
})
