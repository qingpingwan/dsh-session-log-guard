/** Error code recognized by this plugin's request-error listener. */
export const MALFORMED_TOOL_CALL = 'MALFORMED_TOOL_CALL'

const toolBlock = (chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call'

function invalidBlock(chunk) {
  return toolBlock(chunk)
    && (typeof chunk.block.id !== 'string' || chunk.block.id.length === 0
      || typeof chunk.block.name !== 'string' || chunk.block.name.length === 0)
}

/**
 * Buffer tool-call blocks until their identity is known. Text and reasoning
 * continue immediately, preserving their position relative to valid tool calls.
 * An invalid tool call becomes a terminal error without replay state.
 */
export async function* guardStream(source, onReject = () => {}) {
  const pending = new Map()
  const invalid = new Set()
  let detail
  const reject = (index, reason) => {
    invalid.add(index)
    detail ??= `tool call at stream index ${index}: ${reason}`
  }
  function* release(index) {
    const chunks = pending.get(index)
    if (chunks === undefined) return
    pending.delete(index)
    if (!invalid.has(index)) yield* chunks
  }
  function* releaseAll(discardInvalid = false) {
    for (const index of [...pending.keys()]) {
      if (discardInvalid && invalid.has(index)) pending.delete(index)
      yield* release(index)
    }
  }

  try {
    for await (const chunk of source) {
      const index = chunk.index
      const isToolDelta = chunk.type === 'tool-call-delta'
      const isToolStart = chunk.type === 'block-start' && chunk.blockType === 'tool-call'
      if (isToolStart || isToolDelta || toolBlock(chunk)) {
        const chunks = pending.get(index) ?? []
        pending.set(index, chunks)
        chunks.push(chunk)
        if (isToolDelta && (chunk.id.length === 0 || chunk.name === '')) {
          reject(index, chunk.id.length === 0 ? 'empty id' : 'empty name')
        }
        if (invalidBlock(chunk)) {
          reject(index, typeof chunk.block.id !== 'string' || chunk.block.id.length === 0
            ? 'empty or non-string final id' : 'empty or non-string final name')
        }
        if (invalid.has(index)) continue
        if (toolBlock(chunk)) yield* release(index)
        continue
      }
      if (invalid.has(index)) continue
      if (chunk.type === 'finish') {
        for (const [toolIndex, chunks] of pending) {
          const closed = chunks.some(toolBlock)
          const id = chunks.findLast((item) => item.type === 'tool-call-delta')?.id
          const name = chunks.findLast((item) => item.type === 'tool-call-delta' && item.name)?.name
          if (!closed && (typeof id !== 'string' || id.length === 0 || typeof name !== 'string')) {
            reject(toolIndex, 'incomplete tool-call identity')
          }
        }
        if (detail !== undefined) {
          yield* releaseAll(true)
          onReject(detail)
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: MALFORMED_TOOL_CALL,
                message: `The model returned an invalid tool call (${detail}); no tool was executed.`,
              },
            },
          }
          return
        }
        yield* releaseAll()
        yield chunk
        continue
      }
      yield chunk
    }
    if (detail !== undefined) {
      onReject(detail)
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: MALFORMED_TOOL_CALL,
            message: `The model returned an invalid tool call (${detail}); no tool was executed.`,
          },
        },
      }
      return
    }
    yield* releaseAll()
  } catch (error) {
    // A failed adapter can omit block-end. Never release a known-invalid block.
    yield* releaseAll(true)
    throw error
  }
}

/** Count this plugin's failed attempts already committed in the current step. */
export function malformedAttempts(events, turn, step) {
  let count = 0
  let inTargetStep = true
  for (const event of events) {
    if (event.type === 'step/start') {
      inTargetStep = event.data.turn === turn && event.data.step === step
      if (inTargetStep) count = 0
    }
    if (!inTargetStep || event.type !== 'assistant/attempt'
      || event.data.turn !== turn || event.data.step !== step) continue
    if (event.data.stream.some((record) => record.type === 'chunk'
      && record.chunk.type === 'finish'
      && record.chunk.reason.kind === 'error'
      && record.chunk.reason.failure.code === MALFORMED_TOOL_CALL)) count++
  }
  return count
}
