import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { CdpInjector } from "../src/cdp.mjs";
import { LiveSupervisor } from "../src/live-runtime.mjs";
import { LoaderHostBridge, sanitizedBridgeError } from "../src/loader-bridge.mjs";
import { buildInjectionSource, summarizePlan } from "../src/injection.mjs";

const route = "/g/g-p-0123456789abcdef0123456789abcdef/c/12345678-90ab-4cde-8fab-0123456789ab";
const root = "app://-/index.html";
const projectUrl = root + "?initialRoute=" + encodeURIComponent(route);
const page = (id, url) => ({ id, type: "page", url, webSocketDebuggerUrl: "ws://127.0.0.1:9229/devtools/page/" + id });
const main = page("main", root);
const project = page("project", projectUrl);

// Simulate CDP transport only. Run the real bridge, injection plan and probe
// against independent JS globals, including when a document loses its runtime.
function fixture(t) {
  const windows = [main];
  const contexts = new Map();
  const events = [];
  let nextId = 0;
  const targetProvider = async () => windows;
  const sessionFactory = async endpoint => {
    const id = endpoint.split("/").at(-1);
    if (!contexts.has(id)) {
      const context = vm.createContext({ URL, location: { href: windows.find(w => w.id === id).url } });
      vm.runInContext("globalThis.top = globalThis", context);
      contexts.set(id, context);
    }
    const context = contexts.get(id);
    return {
      onEvent: () => () => {},
      async sendCommand(method, params) {
        if (method === "Runtime.addBinding") context[params.name] = () => {};
        if (method === "Runtime.removeBinding") delete context[params.name];
        if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: String(++nextId) };
        if (method === "Runtime.evaluate") return { result: { value: vm.runInContext(params.expression, context) } };
        return {};
      },
      async close() {}
    };
  };
  const descriptors = [{
    id: "test.project", version: "1.0.0", fingerprint: "abc", permissions: ["dom"],
    source: "globalThis.starts = (globalThis.starts || 0) + 1;"
  }];
  const plan = { descriptors, source: buildInjectionSource(descriptors), summary: summarizePlan(descriptors) };
  const registry = { async reloadConfig() {}, async buildPlan() { return plan; } };
  const hostBridge = new LoaderHostBridge({ targetProvider, sessionFactory, dispatch: async () => ({}) });
  const injector = new CdpInjector({ targetProvider, sessionFactory });
  const supervisor = new LiveSupervisor({ registry, injector, targetProvider, hostBridge, onEvent: e => events.push(e) });
  t.after(() => supervisor.stop());
  return { windows, contexts, supervisor, injector, events, hostBridge };
}

test("only new or incomplete project windows are injected and surviving registrations stay intact", async t => {
  const { windows, contexts, supervisor, injector } = fixture(t);
  const tick = async () => (await supervisor.tick()).results.map(r => r.targetId);
  assert.deepEqual(await tick(), ["main"]);
  const registration = injector.registrationIds.get(main.id);
  windows.push(project);
  assert.deepEqual(await tick(), ["project"]);
  assert.deepEqual(await tick(), []);
  assert.equal(supervisor.snapshot().scriptStatuses.length, 2);
  vm.runInContext("delete globalThis.__codexScriptLoader", contexts.get(project.id));
  assert.deepEqual(await tick(), ["project"]);
  assert.equal(contexts.get(project.id).starts, 2);
  assert.equal(contexts.get(main.id).starts, 1);
  assert.equal(injector.registrationIds.get(main.id), registration);
  windows.reverse();
  assert.deepEqual(await tick(), []);
  windows.shift();
  assert.deepEqual(await tick(), []);
  assert.equal(supervisor.snapshot().scriptStatuses.length, 1);
  assert.equal(supervisor.snapshot().phase, "healthy");
  windows.length = 0;
  await supervisor.tick();
  assert.equal(supervisor.snapshot().scriptStatuses.length, 0);
  windows.push(main);
  assert.deepEqual(await tick(), ["main"]);
});

test("a changed document is detached without blocking repair of its sibling", async t => {
  const { windows, contexts, supervisor, hostBridge } = fixture(t);
  windows.push(project);
  await supervisor.tick();
  contexts.get(main.id).location.href = root + "?initialRoute=%2Favatar-overlay";
  vm.runInContext("delete globalThis.__codexScriptLoader", contexts.get(project.id));
  await assert.rejects(supervisor.tick(), /document changed/);
  assert.equal(hostBridge.sessions.has(main.id), false);
  assert.equal(contexts.get(main.id).starts, 1);
  assert.equal(contexts.get(project.id).starts, 2);
  assert.equal(supervisor.snapshot().phase, "degraded");
  windows.shift();
  assert.equal((await supervisor.tick()).changed, false);
  assert.equal(supervisor.snapshot().phase, "healthy");
});

test("a failed plugin stays degraded across polls without automatic retries", async t => {
  const { contexts, supervisor } = fixture(t);
  await supervisor.tick();
  contexts.get(main.id).__codexScriptLoader.scripts["test.project"].status = "failed";
  assert.equal((await supervisor.tick()).changed, false);
  assert.equal(supervisor.snapshot().phase, "degraded");
  assert.equal(contexts.get(main.id).starts, 1);
});

test("Node errors omit literal and encoded project URLs from status and events", async t => {
  const { windows, supervisor, injector, events } = fixture(t);
  windows.push(project);
  const error = new Error("Cannot inject " + projectUrl + " or APP://-/index.html?initialRoute=" + route);
  injector.inject = async () => { throw error; };
  await assert.rejects(supervisor.tick(), error);
  assert.equal(sanitizedBridgeError(error), "Cannot inject [local endpoint] or [local endpoint]");
  assert.equal(supervisor.snapshot().lastError, sanitizedBridgeError(error));
  assert.equal(events.at(-1).error, sanitizedBridgeError(error));
});

test("attachment failure skips only the unavailable target and retries it on the next tick", async t => {
  const { windows, supervisor, hostBridge, contexts } = fixture(t);
  windows.push(project);
  const connect = hostBridge.sessionFactory;
  hostBridge.sessionFactory = async endpoint => {
    if (endpoint === main.webSocketDebuggerUrl) throw new Error("Window closed");
    return connect(endpoint);
  };
  await assert.rejects(supervisor.tick(), /Window closed/);
  assert.equal(supervisor.snapshot().phase, "degraded");
  assert.equal(contexts.has(main.id), false);
  assert.equal(contexts.get(project.id).starts, 1);
  hostBridge.sessionFactory = connect;
  const retry = await supervisor.tick();
  assert.deepEqual(retry.results.map(r => r.targetId), [main.id]);
  assert.equal(supervisor.snapshot().phase, "healthy");
});

test("a concurrent poll and explicit reload keep a single registration per live window", async t => {
  const { windows, supervisor, injector } = fixture(t);
  windows.push(project);
  const [initial, reload, poll] = await Promise.all([
    supervisor.tick(), supervisor.tick({ force: true }), supervisor.tick()
  ]);
  assert.equal(initial.results.length, 2);
  assert.equal(reload.results.length, 2);
  assert.equal(poll.changed, false);
  assert.equal(injector.registrationIds.size, 2);
  windows.pop();
  await supervisor.tick();
  assert.deepEqual([...injector.registrationIds.keys()], [main.id]);
});

test("a lost bridge is reattached before the next repair", async t => {
  const { supervisor, contexts, hostBridge } = fixture(t);
  await supervisor.tick();
  const context = contexts.get(main.id);
  vm.runInContext("delete globalThis.__codexScriptLoaderHostBridge; delete globalThis.__codexScriptLoader", context);
  await assert.rejects(supervisor.tick(), /bridge is unavailable/);
  assert.equal(hostBridge.sessions.size, 0);
  assert.equal(context.starts, 1);
  assert.equal((await supervisor.tick()).changed, true);
  assert.equal(context.starts, 2);
  assert.equal(supervisor.snapshot().phase, "healthy");
});
