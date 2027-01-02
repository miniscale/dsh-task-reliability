import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

test('host apply returns no effect, serves API, and cleans up timers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reliability-activation-'))
  const oldHome = process.env.DSH_HOME
  const disposers = []
  const routes = new Map()
  const listeners = new Map()
  vi.useFakeTimers()
  process.env.DSH_HOME = dir
  const ctx = {
    get() { return undefined },
    logger: { info() {}, warn() {} },
    inject() { return { dispose() {} } },
    on(name, handler) {
      listeners.set(name, handler)
      const dispose = () => listeners.delete(name)
      disposers.push(dispose)
      return dispose
    },
    effect(run) {
      const dispose = run()
      assert.equal(typeof dispose, 'function')
      disposers.push(dispose)
      return dispose
    },
    webServer: { register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    } },
  }
  try {
    // Cordis consumes any non-void result as an effect. A plain shared object is invalid.
    assert.equal(apply(ctx, { resumeGraceMs: 60000, watchdogIntervalMs: 60000 }), undefined)
    assert.equal(vi.getTimerCount(), 2)
    const route = routes.get('/task-reliability/api')
    assert.ok(route)
    const res = { status: 0, data: '', writeHead(status) { this.status = status }, end(data) { this.data = data } }
    await route.handler({ method: 'GET', url: '/task-reliability/api/info', headers: { host: '127.0.0.1:3080' } }, res)
    assert.equal(res.status, 200)
    assert.equal(JSON.parse(res.data).value.taskCount, 0)
  } finally {
    for (const dispose of disposers.splice(0).reverse()) dispose()
    assert.equal(vi.getTimerCount(), 0)
    assert.equal(routes.size, 0)
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})
