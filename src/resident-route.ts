/**
 * 发布版 shared@0.2.0 的常驻路由兼容层；只管理注册与释放，不参与 HTTP 鉴权。
 * 根上下文持有生命周期，进程级弱引用表保证模块重载后同一路径仍先撤旧再注册。
 */
import type { DshContext, WebServerService } from './types.js'

type Route = Parameters<WebServerService['register']>[0]
type Entry = { dispose(): void }
type Root = Pick<DshContext, 'effect'>
const registryKey: unique symbol = Symbol.for('miniscale.dsh-task-reliability.resident-routes.v1')
const host = globalThis as typeof globalThis & {
  [registryKey]?: WeakMap<Root, Map<string, Entry>>
}
const registry = host[registryKey] ??= new WeakMap<Root, Map<string, Entry>>()

/**
 * 注册失败直接抛出；返回幂等释放函数。释放旧 effect 不得误删随后注册的新条目。
 * 路由依旧归根上下文所有，插件 fiber 卸载不删除路由；根卸载会回收它。
 */
export function registerResidentRoute(
  root: Root, route: Route, label: string, webServer: WebServerService,
): () => void {
  if (typeof root?.effect !== 'function' || typeof webServer?.register !== 'function') {
    throw new TypeError('常驻路由需要根上下文 effect 与 webServer.register')
  }
  let routes = registry.get(root)
  if (!routes) { routes = new Map(); registry.set(root, routes) }
  const key = route.kind + ':' + route.path
  // 必须先释放旧 effect，宿主不允许重复的 prefix 路由。
  routes.get(key)?.dispose()
  let closed = false
  let release: (() => void) | undefined
  let detach: void | (() => void)
  const cleanup = () => {
    if (closed) return
    closed = true
    if (routes.get(key) === entry) routes.delete(key)
    release?.()
  }
  const entry: Entry = { dispose() { cleanup(); if (typeof detach === 'function') detach() } }
  routes.set(key, entry)
  try {
    detach = root.effect(() => {
      release = webServer.register(route)
      if (typeof release !== 'function') throw new TypeError('路由注册未返回释放函数')
      return cleanup
    }, label)
  } catch (error) {
    cleanup()
    throw error
  }
  return entry.dispose
}
