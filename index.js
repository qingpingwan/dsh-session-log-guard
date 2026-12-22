import z from '@deepseek-ai/schemastery'
import { guardStream, malformedAttempts, MALFORMED_TOOL_CALL } from './lib/stream-guard.js'

export const name = 'session-log-guard'
export const inject = ['llm', 'sessionProjections']

export const Config = z.object({
  maxRetries: z.natural().default(2)
    .description('Retries allowed for malformed tool calls in one model step.'),
}).default({})

export function apply(ctx, config = {}) {
  const maxRetries = config.maxRetries ?? 2
  ctx.on('llm/stream', (_options, next) => guardStream(next(), (detail) => {
    ctx.logger.warn(`Blocked malformed model tool call (${detail}); no tool was executed.`)
  }))
  ctx.on('agent/request-error', async (payload, next) => {
    if (payload.failure.code !== MALFORMED_TOOL_CALL || payload.signal.aborted) return next()
    const attempts = malformedAttempts(payload.agent.session.ownEvents(), payload.turn, payload.step)
    if (attempts > maxRetries) {
      ctx.logger.error(`Malformed tool call persisted after ${maxRetries} retries; stopping this step.`)
      return next()
    }
    ctx.logger.warn(`Retrying malformed tool call (${attempts}/${maxRetries}) in turn ${payload.turn}, step ${payload.step}.`)
    return { kind: 'retry' }
  })
}
