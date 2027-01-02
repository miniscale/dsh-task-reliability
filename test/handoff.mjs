import { test, afterEach, vi } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initializePlugin as apply } from '../lib/index.js'
import { registerTask, loadStore, handoffOf, finishTask } from '../lib/store.js'
import { runVerification, resumeActiveTasks, runWatchdog, wakeStalledTask } from '../lib/verify.js'
import { raceAskAnswer } from '../lib/ask.js'
import { userMessage as automaticMessage } from '../lib/util.js'
import { createApi } from '../lib/api.js'

const cleanups = []
afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

function agent(id = 'source', origin) {
  return { id, session: { id, header: { origin }, events: [] }, steered: [], followed: [],
    steer(message) { this.steered.push(message) },
    followup(message) { this.followed.push(message) },
    whenIdle: async () => {},
  }
}

function boot(services = {}, config = {}, existingDir) {
  const dir = existingDir ?? mkdtempSync(join(tmpdir(), 'reliability-handoff-'))
  const listeners = new Map(), disposers = [], logs = []
  const source = services.source ?? agent()
  const disarmed = []
  const goals = services.goals ?? { get: () => ({ objective: 'finish objective', phase: 'active', activation: 'armed' }), disarm: a => disarmed.push(a.id) }
  const agents = services.agents ?? { get: id => id === source.id ? source : undefined }
  const ctx = {
    on(name, fn) { const list = listeners.get(name) ?? []; list.push(fn); listeners.set(name, list); return () => {} },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
    inject() {}, emit() {},
    logger: { info: m => logs.push(m), warn: m => logs.push(m) },
    webServer: { register: () => () => {} },
    get(name) { return ({ agents, goals, sessionQuery: services.sessionQuery })[name] },
  }
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  let shared
  try { shared = apply(ctx, { saveDebounceMs: 1_000_000, resumeGraceMs: 1_000_000, watchdogIntervalMs: 0,
    steerCooldownMs: 0, retryBaseMs: 0, askTimeoutMs: 0, noProgressRounds: 0, ...config }) }
  finally { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous }
  const emit = (name, ...args) => (listeners.get(name) ?? []).map(fn => fn(...args))
  const event = async (name, ...args) => { await Promise.all(emit(name, ...args)) }
  const success = (a = source, status = 'created', target = 'target') => emit('tools/result', { name: 'session_handoff', agent: a },
    Object.freeze({ isError: false, value: Object.freeze({ status, newSessionId: target }), content: [] }))
  const task = (a = source, mode = 'direct') => {
    const result = registerTask(shared.store, { sessionId: a.id, description: 'unfinished', mode })
    assert.equal(result.ok, true)
    return result.task
  }
  cleanups.push(async () => {
    await shared.drainSaves()
    for (const dispose of disposers.reverse()) dispose()
    if (existingDir === undefined) rmSync(dir, { recursive: true, force: true })
  })
  return { ctx, shared, source, task, emit, event, success, dir, disarmed, logs }
}

for (const status of ['created', 'reused']) test(`${status}: synchronous source fence pauses all owned work, not the target`, async () => {
  const h = boot(); const t = h.task(); const target = agent('target'); const other = h.task(target)
  const checking = { ...t, id: 'checking', status: 'checking' }; h.shared.store.tasks.push(checking)
  h.shared.retryBuckets.set('source', { count: 1 }); h.shared.errorMarks.set('source', 1)
  h.shared.rescueStates.set('source', { count: 1 }); h.shared.repeatStates.set('source', { pendingBreak: 'tool' })
  h.success(h.source, status)
  assert.equal(t.status, 'paused'); assert.equal(checking.status, 'paused'); assert.equal(other.status, 'active')
  assert.deepEqual(h.disarmed, ['source'])
  for (const name of ['retryBuckets', 'errorMarks', 'rescueStates', 'repeatStates']) assert.equal(h.shared[name].has('source'), false)
  // A successful nested handoff remains authoritative even if outer run_code fails.
  h.emit('tools/result', { name: 'run_code', agent: h.source }, { isError: true, error: { message: 'outer code failed' } })
  h.success(h.source, status) // duplicate receipt is idempotent
  assert.deepEqual(h.disarmed, ['source'])
  h.shared.store.mode.tracking = true
  h.source.session.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '```unfinished' }] } } })
  await h.event('agent/turn-stopping', { agent: h.source, signal: {} })
  await h.event('agent/error', { agent: h.source })
  await h.event('agent/status', { agent: h.source, status: 'idle' })
  assert.equal(h.source.steered.length + h.source.followed.length, 0)
  assert.equal(h.shared.store.tasks.length, 3)
  await h.event('agent/turn-stopping', { agent: target, signal: {} })
  assert.equal(target.steered.length, 1)
  assert.equal(registerTask(h.shared.store, { sessionId: 'source', description: 'auto resurrect' }).ok, false)
  const resumed = finishTask(h.shared.store, t.id, 'active')
  assert.equal(resumed.ok, false); assert.match(resumed.error, /target/)
})

test('failure, cancellation, missing identity, self-target, outer success and prose never stop work', async () => {
  const h = boot(); const t = h.task()
  for (const [name, result] of [
    ['session_handoff', { isError: true, value: { status: 'created', newSessionId: 'target' } }],
    ['session_handoff', { isError: true, error: { info: { code: 'TOOL_ABORTED' } } }],
    ['session_handoff', { isError: false, value: { status: 'created' } }],
    ['session_handoff', { isError: false, value: { status: 'pending', newSessionId: 'target' } }],
    ['session_handoff', { isError: false, value: { status: 'created', newSessionId: 'source' } }],
    ['session_handoff', { isError: false, concludesTurn: true, content: [{ type: 'text', text: 'Handoff complete.' }] }],
    ['run_code', { isError: false, value: { status: 'created', newSessionId: 'target' } }],
  ]) h.emit('tools/result', { name, agent: h.source }, result)
  h.emit('tools/result', undefined, undefined)
  h.emit('tools/result', { name: 'session_handoff' }, { isError: false })
  assert.equal(handoffOf(h.shared.store, 'source'), undefined)
  assert.equal(t.status, 'active'); assert.equal(h.disarmed.length, 0)
  await h.event('agent/turn-stopping', { agent: h.source, signal: {} })
  assert.equal(h.source.steered.length, 1)
  h.success(agent('child', 'subagent'))
  assert.equal(handoffOf(h.shared.store, 'child'), undefined)
})

test('no-task handoff survives persistence and blocks auto-track, rescue, watchdog and restart', async () => {
  const h = boot(); h.success(); await h.shared.drainSaves()
  const loaded = loadStore(h.dir)
  assert.equal(handoffOf(loaded, 'source').newSessionId, 'target')
  const reloaded = boot({}, {}, h.dir); reloaded.shared.store.mode.tracking = true
  await reloaded.event('agent/created', { agent: reloaded.source })
  await reloaded.event('agent/status', { agent: reloaded.source, status: 'idle' })
  await reloaded.event('agent/turn-stopping', { agent: reloaded.source, signal: {} })
  assert.equal(reloaded.shared.store.tasks.length, 0)
  assert.deepEqual(reloaded.disarmed, ['source'])
  const stale = { id: 'stale', sessionId: 'source', description: 'old', status: 'active', updatedAt: 0, resumeAt: 0 }
  reloaded.shared.store.tasks.push(stale)
  await resumeActiveTasks(reloaded.ctx, reloaded.shared.store, reloaded.shared.save)
  await runWatchdog(reloaded.ctx, reloaded.shared.store, reloaded.shared.save, reloaded.shared.options, Date.now())
  assert.equal(await wakeStalledTask(reloaded.ctx, stale, reloaded.shared.save, undefined, reloaded.shared.store), false)
  assert.equal(reloaded.source.followed.length + reloaded.source.steered.length, 0)
})

test('goal auto-tracking ignores paused or disarmed goals without affecting legacy views', async () => {
  for (const view of [{ objective: 'x', phase: 'paused' }, { objective: 'x', phase: 'active', activation: 'disarmed' }]) {
    const h = boot({ goals: { get: () => view } }); h.shared.store.mode.tracking = true
    await h.event('agent/status', { agent: h.source, status: 'idle' })
    assert.equal(h.shared.store.tasks.length, 0)
  }
})

test('/handoff needs its own observed successful command completion', () => {
  const h = boot(); const text = ['Handoff complete. A fresh Session is running.', '- New Session: target', 'rest'].join(String.fromCharCode(10))
  const send = (type, data) => h.emit('session/event', h.source.session, { type, data })
  send('command/done', { commandId: 'missing', kind: 'success', text })
  send('command/run', { commandId: 'wrong', name: 'other' })
  send('command/done', { commandId: 'wrong', kind: 'success', text })
  send('command/run', { commandId: 'failed', name: 'handoff' })
  send('command/done', { commandId: 'failed', kind: 'error', text })
  send('command/run', { commandId: 'fake', name: 'handoff' })
  send('command/done', { commandId: 'fake', kind: 'success', text: 'user said handoff done' })
  assert.equal(handoffOf(h.shared.store, 'source'), undefined)
  send('command/run', { commandId: 'ok', name: 'handoff' })
  send('command/done', { commandId: 'ok', kind: 'success', text })
  assert.equal(handoffOf(h.shared.store, 'source').newSessionId, 'target')
})

for (const stage of ['summary', 'create', 'conclusion', 'dispose']) test(`in-flight verifier cannot revive source after ${stage} await`, async () => {
  const gate = deferred(), entered = deferred(); const verifier = agent('verifier', 'subagent'); let disposed = 0
  const pause = async which => { if (stage === which) { entered.resolve(); await gate.promise } }
  const source = agent()
  const h = boot({ source, sessionQuery: { async readSession() { await pause('summary'); return {} } },
    agents: { get: () => source, async create() { await pause('create'); return { agent: verifier, async dispose() { disposed++; await pause('dispose') } } } } })
  verifier.whenIdle = () => pause('conclusion')
  const t = h.task(source, 'verify'); t.status = 'checking'
  const run = runVerification(h.ctx, h.shared.store, t, source, h.shared.save)
  await entered.promise; h.success(); gate.resolve(); await run
  assert.equal(source.followed.length, 0); assert.equal(t.status, 'paused')
  assert.equal(t.verifyCount, 0)
  assert.equal(disposed, stage === 'summary' ? 0 : 1)
})

for (const kind of ['restart', 'watchdog']) test(`${kind}: resume completing after handoff does not inject a prompt`, async () => {
  const gate = deferred(), entered = deferred(); const source = agent()
  const h = boot({ source, agents: { get: () => undefined, async resume() { entered.resolve(); return gate.promise } } })
  const t = h.task(); t.updatedAt = 0
  const run = kind === 'restart' ? resumeActiveTasks(h.ctx, h.shared.store, h.shared.save)
    : runWatchdog(h.ctx, h.shared.store, h.shared.save, h.shared.options, Date.now())
  await entered.promise; h.success(); gate.resolve({ agent: source }); await run
  assert.equal(source.followed.length, 0); assert.equal(t.status, 'paused')
})

test('retry backoff loses authority on successful handoff', async () => {
  vi.useFakeTimers(); const h = boot({}, { retryBaseMs: 20 }); let delegated = 0
  const [run] = h.emit('agent/request-finish', { agent: h.source, signal: {}, reason: { kind: 'error', failure: { code: 'TIMEOUT' } } }, () => { delegated++; return undefined })
  h.success(); await vi.advanceTimersByTimeAsync(20); assert.equal(await run, undefined); assert.equal(delegated, 1)
})

test('ask timer and late answers retain real answers without waking a handed-off source', async () => {
  vi.useFakeTimers(); const h = boot(); const answer = deferred()
  const exec = { agent: h.source, arguments: { questions: [{ id: 'q', question: 'choose' }] } }
  const result = raceAskAnswer(exec, () => answer.promise, 20, false, h.shared)
  h.success(); await vi.advanceTimersByTimeAsync(20)
  answer.resolve({ value: { answers: [{ id: 'q', selected: ['real'] }] } })
  assert.deepEqual(await result, { value: { answers: [{ id: 'q', selected: ['real'] }] } })
  assert.equal(h.source.followed.length, 0)
  const late = deferred(); const other = boot(); const another = { ...exec, agent: other.source }
  const timed = raceAskAnswer(another, () => late.promise, 20, false, other.shared)
  await vi.advanceTimersByTimeAsync(20); await timed; const before = other.source.followed.length
  other.success(); late.resolve({ value: { answers: [{ id: 'q', selected: ['late'] }] } }); await late.promise; await Promise.resolve()
  assert.equal(other.source.followed.length, before)
  assert.equal(other.shared.store.questions[0].answer, 'late')
})

test('missing or failing goal service does not undo source fencing; failure stays observable', () => {
  const h = boot({ goals: { disarm() { throw new Error('disarm failed') } } }); h.success()
  assert.equal(handoffOf(h.shared.store, 'source').newSessionId, 'target')
  assert.equal(h.logs.some(m => m.includes('disarm failed')), true)
  h.emit('agent/created', { agent: h.source })
  const absent = boot({ goals: {} }); absent.success(); assert.equal(handoffOf(absent.shared.store, 'source').newSessionId, 'target')
})

test('malformed stored handoff entries are rejected, valid tombstones are retained', () => {
  const h = boot()
  writeFileSync(join(h.dir, 'task-reliability.json'), JSON.stringify({ tasks: [], handoffs: {
    good: { newSessionId: 'target', at: 1 }, bad: null, self: { newSessionId: 'self', at: 1 }, empty: { newSessionId: '', at: 1 },
  } }))
  assert.deepEqual(Object.keys(loadStore(h.dir).handoffs), ['good'])
})

test('tombstone write failure is visible and does not remove the live fence', async () => {
  const h = boot(); const t = h.task()
  // The fixture owns this random temp path; turn it into a file to make the
  // existing atomic mkdir/write path fail without touching any real profile.
  rmSync(h.dir, { recursive: true, force: true }); writeFileSync(h.dir, 'not a directory')
  h.success(); await h.shared.drainSaves()
  assert.equal(h.logs.some(m => m.includes('save failed')), true)
  assert.equal(handoffOf(h.shared.store, 'source').newSessionId, 'target')
  assert.equal(t.status, 'paused')
  await h.event('agent/turn-stopping', { agent: h.source, signal: {} })
  assert.equal(h.source.steered.length, 0)
})

test('successful handoff removes only owned queued prompts; claimed mixed input keeps real users', async () => {
  const h = boot(); const own = automaticMessage('continue task'), second = automaticMessage('retry')
  const human = { id: 'real-user', role: 'user', content: [], source: { kind: 'user', rpcId: 'rpc-1' } }
  const other = { ...human, id: 'another-plugin' }, context = { ...human, id: 'runtime-context', source: { kind: 'runtime-context' } }
  const nextStep = [own, human], nextTurn = [second, other]; const removed = []
  h.source.inbox = { nextStep, nextTurn, remove(id) {
    removed.push(id)
    for (const queue of [nextStep, nextTurn]) { const at = queue.findIndex(m => m.id === id); if (at >= 0) { queue.splice(at, 1); return true } }
    return false
  } }
  const delayed = deferred()
  const [proposal] = h.emit('agent/pre-step', { agent: h.source, messages: [own, human] }, () => delayed.promise)
  h.success(); assert.deepEqual(removed, [own.id, second.id])
  assert.deepEqual(nextStep, [human]); assert.deepEqual(nextTurn, [other])
  delayed.resolve({ kind: 'enter', messages: [own, human, context] })
  assert.deepEqual((await proposal).messages, [human, context])
  const [onlyOwn] = h.emit('agent/pre-step', { agent: h.source, messages: [own] }, async () => ({ kind: 'enter', messages: [own, context] }))
  assert.deepEqual((await onlyOwn).messages, [])
  const [replaced] = h.emit('agent/pre-step', { agent: h.source, messages: [own] }, async () => ({ kind: 'enter', messages: [human, context] }))
  assert.deepEqual((await replaced).messages, [human, context])
  const [reject] = h.emit('agent/pre-step', { agent: h.source, messages: [own] }, async () => ({ kind: 'reject' }))
  assert.deepEqual(await reject, { kind: 'reject' })
  const [fresh] = h.emit('agent/pre-step', { agent: agent('unrelated'), messages: [human] }, async () => ({ kind: 'enter', messages: [human] }))
  assert.deepEqual((await fresh).messages, [human])
  const lateOwn = automaticMessage('persisted input'); nextStep.push(lateOwn)
  h.emit('agent/created', { agent: h.source }); assert.deepEqual(nextStep, [human])
})

test('pending-message removal failure is visible; pre-step still fences claimed work', () => {
  const h = boot(); h.source.inbox = { nextStep: [automaticMessage('continue')], nextTurn: [], remove() { throw new Error('remove failed') } }
  h.success(); assert.equal(h.logs.some(m => m.includes('remove failed')), true)
  assert.equal(handoffOf(h.shared.store, 'source').newSessionId, 'target')
})

test('HTTP task resume propagates handoff conflict and target instead of reporting success', async () => {
  const h = boot(); const sourceTask = h.task(); const targetTask = h.task(agent('target'))
  targetTask.status = 'paused'
  h.success(); const pausedAt = sourceTask.updatedAt; let saves = 0
  const save = h.shared.save; h.shared.save = () => { saves++; save() }
  const api = createApi(h.shared)
  const post = async (id, action) => {
    const response = { status: 0, text: '', writeHead(status) { this.status = status }, end(text) { this.text = text } }
    await api({ url: `/task-reliability/api/tasks/${id}/${action}`, method: 'POST', headers: { host: '127.0.0.1' } }, response)
    return { status: response.status, body: JSON.parse(response.text) }
  }
  const refused = await post(sourceTask.id, 'resume')
  assert.equal(refused.status, 409); assert.equal(refused.body.ok, false)
  assert.match(refused.body.error.message, /target/)
  assert.equal(sourceTask.status, 'paused'); assert.equal(sourceTask.updatedAt, pausedAt)
  assert.equal(saves, 0, 'rejected state change must not be persisted as a success')
  const resumed = await post(targetTask.id, 'resume')
  assert.deepEqual(resumed, { status: 200, body: { ok: true } })
  assert.equal(targetTask.status, 'active'); assert.equal(saves, 1)
})
