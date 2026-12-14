import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { agentEvents, type Agent, type ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel } from '../src/app/role-models.ts'
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })
/** Minimal Session double backing the selection fold the 0.3.0 AgentModel reads. */
function fakeSession() {
  const events: SessionEvent[] = []
  const append = (type: SessionEvent['type'], data: never) => {
    const event = { type, seq: events.length + 1, time: Date.now(), data } as unknown as SessionEvent
    events.push(event)
    return event
  }
  const session = {
    id: SessionId('role-model'),
    snapshotEvents: () => events,
    readEvents: async () => events,
    append,
    requestHeader: () => [...events].reverse().find(event => event.type === 'request/header')?.data.header,
  } as unknown as Session
  return { session, events }
}
async function fixture() {
  const ctx = new Context(); contexts.push(ctx)
  // 0.3.0's SystemPrompt init registers a host-only session projection; stand in for that unit.
  ctx.reflect.provide('sessionProjections', { register: () => () => {}, stateOf: () => undefined })
  await ctx.plugin(SystemPrompt)
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const { session } = fakeSession()
  const options: ModelSelection = { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') }
  // 0.3.0 AgentModel fold: pending model/selection wins, else last request header, else route options.
  const model = { current: (): ModelSelection | undefined => {
    let pending: ModelSelection | undefined; let lastUsed: ModelSelection | undefined
    for (const event of session.snapshotEvents()) {
      if (event.type === 'model/selection') pending = event.data
      else if (event.type === 'request/header') { lastUsed = event.data.header.config
        if (pending && pending.provider === lastUsed.provider && pending.model === lastUsed.model) pending = undefined }
    }
    return pending ?? lastUsed ?? options
  } }
  const agent = { ctx, session, model } as unknown as Agent
  const request = () => agentEvents(ctx, agent).waterfall('agent/request', { turn: 1, step: 1, signal: new AbortController().signal },
    async () => agent.model.current() ?? { provider: 'seed', model: 'seed' })
  const record = (selection: ModelSelection) => { const event = session.append('request/header', { header: { config: selection }, reason: 'initial' }); ctx.emit('session/event', session, event) }
  return { ctx, agent, resolve, flush, request, record }
}
it('keeps prompt variables and initial routing on the role model without saving the host default', async () => {
  const { ctx, agent, request, record, flush } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  expect((await ctx.systemPrompt.assemble()).variables).toMatchObject({ provider: 'worker-provider', model: 'worker-model' })
  const selected = await request()
  expect(selected).toEqual({ provider: 'worker-provider', model: 'worker-model' })
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(true)
  expect(flush).toHaveBeenCalledOnce()
  record(selected)
  // A retry of the same assembled step keeps the same model even after the header is persisted.
  expect(await request()).toEqual(selected)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(selected)
})
it('lets a later explicit selection win without changing the in-flight assembled step', async () => {
  const { ctx, agent, request } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  const event = agent.session.append('model/selection', manual as never); ctx.emit('session/event', agent.session, event)
  expect(await request()).toEqual({ provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(manual)
})
it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' } as never)
  else agent.session.append('model/selection', existing as never)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, request } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  await ctx.systemPrompt.assemble()
  expect(await request()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})