/** 在临时根上下文与真实 npm shared@0.2.0 上验证路由兼容，不接触用户 profile。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { registerResidentRoute } from "../lib/resident-route.js";
const { createApi } = await import("../lib/api.js");
const { createTrustFence } = await import("dsh-shared");
function context() {
  const effects = new Set();
  return { effects, effect(run) {
    const cleanup = run(); let live = true;
    const dispose = () => { if (!live) return; live = false; effects.delete(dispose); cleanup?.(); };
    effects.add(dispose); return dispose;
  }, dispose() { for (const cleanup of [...effects]) cleanup(); } };
}
function server() {
  const routes = new Map(); let releases = 0;
  return { routes, get releases() { return releases; }, register(route) {
    const key = route.kind + ":" + route.path;
    if (routes.has(key)) throw new Error("duplicate route");
    routes.set(key, route);
    return () => { releases++; routes.delete(key); };
  } };
}
const route = handler => ({ kind: "prefix", path: "/task-reliability/api", auth: "anonymous", handler });
test("修订后的入口使用真实 shared@0.2.0 可导入但不启动任务", async () => {
  const entry = await import("../lib/index.js");
  assert.equal(entry.name, "dsh-task-reliability"); assert.equal(typeof entry.apply, "function");
});
test("根上下文持有路由，释放幂等", () => {
  const root = context(), web = server(), r = route(() => {});
  const dispose = registerResidentRoute(root, r, "test", web);
  assert.equal(web.routes.get("prefix:" + r.path), r);
  root.dispose(); dispose(); assert.equal(web.routes.size, 0); assert.equal(web.releases, 1);
});
test("替换旧路由和旧 effect，迟到清理不能误删新路由", () => {
  const root = context(), web = server();
  const old = registerResidentRoute(root, route(() => "old"), "old", web);
  const second = route(() => "new");
  registerResidentRoute(root, second, "new", web); old();
  assert.equal(web.routes.get("prefix:" + second.path), second); assert.equal(root.effects.size, 1);
  root.dispose(); assert.equal(web.releases, 2);
});
test("模块重新求值后仍能去重", async () => {
  const root = context(), web = server();
  registerResidentRoute(root, route(() => {}), "first", web);
  const fresh = await import("../lib/resident-route.js?reload=1");
  fresh.registerResidentRoute(root, route(() => {}), "second", web);
  assert.equal(web.routes.size, 1); assert.equal(root.effects.size, 1); root.dispose();
});
test("不同根上下文互不污染", () => {
  const first = context(), second = context(), a = server(), b = server();
  registerResidentRoute(first, route(() => {}), "a", a);
  registerResidentRoute(second, route(() => {}), "b", b); first.dispose();
  assert.equal(b.routes.size, 1); second.dispose();
});
test("同根下的其他路径不被误删", () => {
  const root = context(), web = server();
  registerResidentRoute(root, route(() => {}), "a", web);
  registerResidentRoute(root, { ...route(() => {}), path: "/other" }, "b", web);
  registerResidentRoute(root, route(() => {}), "new", web);
  assert.equal(web.routes.size, 2); root.dispose();
});
test("同根更换服务器会释放旧实例注册", () => {
  const root = context(), a = server(), b = server();
  registerResidentRoute(root, route(() => {}), "a", a);
  registerResidentRoute(root, route(() => {}), "b", b);
  assert.equal(a.routes.size, 0); assert.equal(b.routes.size, 1); root.dispose();
});
test("注册失败可见且下一次可重新注册", () => {
  const root = context(), web = server();
  assert.throws(() => registerResidentRoute(root, route(() => {}), "bad", { register() { throw new Error("registration failed"); } }), /registration failed/);
  registerResidentRoute(root, route(() => {}), "good", web); root.dispose();
});
test("effect 失败会回收已注册路由", () => {
  const web = server();
  const root = { effect(run) { run(); throw new Error("effect failed"); } };
  assert.throws(() => registerResidentRoute(root, route(() => {}), "bad", web), /effect failed/);
  assert.equal(web.routes.size, 0);
});
test("缺少宿主释放接口时显式报错", () => {
  assert.throws(() => registerResidentRoute({}, route(() => {}), "bad", server()), /effect/);
  assert.throws(() => registerResidentRoute(context(), route(() => {}), "bad", {register() {}}), /释放/);
});
function shared() {
  return { store: { mode: {tracking:false,verify:false,autopilot:false,sessionAutopilot:{}}, tasks: [], questions: [] },
    options: {apiToken:""}, fence:createTrustFence({get() {}}), save() {throw new Error("不应写入");} };
}
function response() { return { status:0, data:"", writeHead(status) {this.status=status;}, end(data) {this.data=data;} }; }
test("保留匿名路由声明与本机只读 API", async () => {
  const res=response(), r=route(createApi(shared()));
  assert.equal(r.auth,"anonymous");
  await r.handler({method:"GET",url:"/task-reliability/api/info",headers:{host:"127.0.0.1:22332"}},res);
  assert.equal(res.status,200); assert.equal(JSON.parse(res.data).value.taskCount,0);
});
for (const headers of [{host:"evil.example"},{host:"127.0.0.1:22332",origin:"http://evil.example"},{host:"127.0.0.1:22332","sec-fetch-site":"cross-site"},{}]) {
  test("保留不受信请求拒绝：" + JSON.stringify(headers), async () => {
    const res=response(); await createApi(shared())({method:"GET",url:"/task-reliability/api/info",headers},res); assert.equal(res.status,403);
  });
}
test("相似路径和未知子路径不被当成有效 API", async () => {
  for(const url of ["/task-reliability/apix/info","/task-reliability/api/unknown","/task-reliability/api"]) {
    const res=response(); await createApi(shared())({method:"GET",url,headers:{host:"localhost:22332"}},res); assert.equal(res.status,404);
  }
});
test("完整初始化注册路由和监听，清理定时器且不访问真实状态", async () => {
  const temporary = mkdtempSync(join(tmpdir(), "rel-apply-test-"));
  const before = process.env.DSH_HOME;
  process.env.DSH_HOME = temporary;
  const root = context(), plugin = context(), web = server(), events = new Set();
  Object.assign(plugin, { webServer: web, get() {}, inject() { return () => {}; }, logger: {warn() {}},
    on(name) { events.add(name); return () => {}; }, [Symbol.for("cordis.root")]: root });
  try {
    const { initializePlugin } = await import("../lib/index.js");
    const runtime = initializePlugin(plugin, {watchdogIntervalMs: 0, resumeGraceMs: 600000});
    assert.ok(events.has("plugin:status-query"));
    assert.equal(web.routes.size, 1);
    const res = response();
    await web.routes.get("prefix:/task-reliability/api").handler({method:"GET",url:"/task-reliability/api/info",headers:{host:"localhost"}}, res);
    assert.equal(res.status, 200); assert.equal(runtime.store.tasks.length, 0);
    plugin.dispose(); assert.equal(runtime.resumeTimer, null);
    assert.equal(web.routes.size, 1);
    root.dispose(); assert.equal(web.routes.size, 0);
  } finally {
    plugin.dispose(); root.dispose();
    if (before === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = before;
    rmSync(temporary, {recursive:true,force:true});
  }
});
