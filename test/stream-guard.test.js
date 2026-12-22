import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { guardStream, malformedAttempts, MALFORMED_TOOL_CALL } from '../lib/stream-guard.js'
import { apply, Config } from '../index.js'

const text = (index, value) => ({ type: 'text-delta', index, text: value })
const start = (index) => ({ type: 'block-start', index, blockType: 'tool-call' })
const delta = (index, id, name, argumentsDelta = '{}') => ({
  type: 'tool-call-delta', index, id, ...name === undefined ? {} : { name }, argumentsDelta,
})
const end = (index, id, name) => ({
  type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: '{}' },
})
const stop = { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: { id: 'valid' } } }
const collect = async (chunks) => {
  const output = []
  for await (const chunk of guardStream(chunks)) output.push(chunk)
  return output
}
const malformed = (chunks) => chunks.at(-1).reason?.failure?.code === MALFORMED_TOOL_CALL

function assertSafe(chunks) {
  for (const chunk of chunks) {
    if (chunk.type === 'tool-call-delta') {
      assert.notEqual(chunk.id, '')
      assert.notEqual(chunk.name, '')
    }
    if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
      assert.notEqual(chunk.block.id, '')
      assert.notEqual(chunk.block.name, '')
    }
  }
}

test('normal text, usage and a valid tool call retain their exact order', async () => {
  const chunks = [text(0, 'Before '), start(1), delta(1, 'call-1', 'read'), end(1, 'call-1', 'read'), text(2, 'after'), stop]
  assert.deepEqual(await collect(chunks), chunks)
})

test('an empty initial delta discards the whole tool block and replay state', async () => {
  const output = await collect([
    text(0, 'safe'), start(1), delta(1, '', 'read'), delta(1, 'call-1', 'read'),
    end(1, 'call-1', 'read'), text(2, 'still safe'), stop,
  ])
  assert(malformed(output))
  assert.deepEqual(output.slice(0, 2), [text(0, 'safe'), text(2, 'still safe')])
  assert.equal(output.length, 3)
  assert.equal('replayState' in output.at(-1), false)
  assertSafe(output)
})

test('an empty identity in the authoritative block-end is also rejected', async () => {
  for (const block of [end(1, '', 'read'), end(1, 'call-1', '')]) {
    const output = await collect([text(0, 'safe'), start(1), delta(1, 'call-1', 'read'), block, stop])
    assert(malformed(output))
    assert.deepEqual(output[0], text(0, 'safe'))
    assert.equal(output.length, 2)
    assertSafe(output)
  }
})

test('valid delta-only calls are released at finish, incomplete ones are rejected', async () => {
  const chunks = [delta(0, 'call-0'), delta(0, 'call-0', 'read'), stop]
  assert.deepEqual(await collect(chunks), chunks)
  const output = await collect([delta(0, 'call-0'), stop])
  assert(malformed(output))
  assert.equal(output.length, 1)
  assertSafe(output)
})

test('adapter errors still release valid pending deltas, but never invalid ones', async () => {
  const expected = new Error('connection reset')
  const failing = async function* () {
    yield delta(0, 'call-0', 'read')
    yield delta(1, '', 'bad')
    throw expected
  }
  const output = []
  await assert.rejects(async () => {
    for await (const chunk of guardStream(failing())) output.push(chunk)
  }, expected)
  assert.deepEqual(output, [delta(0, 'call-0', 'read')])
  assertSafe(output)
})

test('retry accounting uses durable events and resets at step boundaries', () => {
  const failed = (turn, step) => ({
    type: 'assistant/attempt', data: { turn, step, stream: [{
      type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error', failure: { code: MALFORMED_TOOL_CALL, message: 'blocked' } } },
    }] },
  })
  const events = [
    { type: 'step/start', data: { turn: 1, step: 1 } }, failed(1, 1), failed(1, 1),
    { type: 'step/start', data: { turn: 2, step: 1 } }, failed(2, 1), failed(1, 1),
  ]
  assert.equal(malformedAttempts(events, 1, 1), 2)
  assert.equal(malformedAttempts(events, 2, 1), 1)
  assert.equal(malformedAttempts([], 1, 1), 0)
})

test('plugin listeners pass normal streams, retry twice, then delegate', async () => {
  const listeners = new Map()
  const ctx = {
    on: (name, listener) => { listeners.set(name, listener); return () => {} },
    logger: { warn() {}, error() {} },
  }
  apply(ctx, { maxRetries: 2 })
  const chunks = await (async () => {
    const output = []
    const source = async function* () { yield* await collect([delta(0, '', 'bad'), stop]) }
    for await (const chunk of listeners.get('llm/stream')({}, source)) output.push(chunk)
    return output
  })()
  assert(malformed(chunks))
  const event = (attempt) => ({
    type: 'assistant/attempt', data: { turn: 1, step: 1, stream: [{ type: 'chunk', chunk: chunks[0] }] },
  })
  for (const [attempt, expected] of [[1, true], [2, true], [3, false]]) {
    let delegated = false
    const result = await listeners.get('agent/request-error')({
      agent: { session: { ownEvents: () => Array.from({ length: attempt }, (_, index) => event(index)) } },
      turn: 1, step: 1, signal: new AbortController().signal,
      failure: { code: MALFORMED_TOOL_CALL, message: 'blocked' },
    }, async () => { delegated = true })
    assert.equal(result?.kind === 'retry', expected)
    assert.equal(delegated, !expected)
  }
})

test('other request errors and aborted turns are delegated without recovery', async () => {
  const listeners = new Map()
  apply({ on: (name, listener) => listeners.set(name, listener), logger: {} }, {})
  const listener = listeners.get('agent/request-error')
  for (const [code, signal] of [['RATE_LIMIT', new AbortController().signal], [MALFORMED_TOOL_CALL, AbortSignal.abort()]]) {
    let called = false
    await listener({ failure: { code }, signal }, async () => { called = true })
    assert(called)
  }
})

test('config validates retry counts and preserves forward-compatible fields', () => {
  assert.deepEqual(Config({}), { maxRetries: 2 })
  assert.deepEqual(Config({ maxRetries: 0 }), { maxRetries: 0 })
  assert.throws(() => Config({ maxRetries: -1 }))
  assert.deepEqual(Config({ unknown: true }), { maxRetries: 2, unknown: true })
})

test('generated failure attempts pass the installed DSH durable-stream reader', async (t) => {
  if (!process.env.DSH_INSTALL_DIR) return t.skip('DSH_INSTALL_DIR is unavailable')
  const require = createRequire(import.meta.url)
  const resolved = require.resolve('@deepseek-ai/dsh-llm/assistant-stream', { paths: [process.env.DSH_INSTALL_DIR] })
  const { AssistantStreamAccumulator, expandAssistantStream } = await import(pathToFileURL(resolved))
  const output = await collect([start(0), delta(0, '', 'bad'), end(0, '', ''), stop])
  const accumulator = new AssistantStreamAccumulator()
  for (const chunk of output) accumulator.push({ time: Date.now(), chunk })
  assert.equal(expandAssistantStream(accumulator.snapshot()).at(-1).chunk.reason.failure.code, MALFORMED_TOOL_CALL)
  assertSafe(output)
})
