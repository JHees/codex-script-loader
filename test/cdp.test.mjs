import { isCodexChatRenderer } from "../src/cdp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { CdpInjector, assertLoopbackEndpoint, buildCdpInjectionCommands, connectCdpSession, pickCodexTargets } from "../src/cdp.mjs";

const targets = [
  { id: "codex-page", type: "page", title: "Codex", url: "app://-/index.html", webSocketDebuggerUrl: "ws://127.0.0.1:9229/devtools/page/codex" },
  { id: "codex-overlay", type: "page", title: "Codex", url: "app://-/index.html?initialRoute=%2Favatar-overlay", webSocketDebuggerUrl: "ws://127.0.0.1:9229/devtools/page/overlay" },
  { id: "codex-web", type: "page", title: "Codex", url: "https://chatgpt.com/codex", webSocketDebuggerUrl: "ws://127.0.0.1:9229/devtools/page/web" },
  { id: "other-page", type: "page", title: "Other", url: "https://example.com", webSocketDebuggerUrl: "ws://127.0.0.1:9229/devtools/page/other" },
  { id: "worker", type: "worker", title: "Codex worker", url: "app://-/index.html", webSocketDebuggerUrl: "ws://127.0.0.1:9229/devtools/page/worker" }
];

test("target selection excludes auxiliary pages, web pages, and workers", () => {
  assert.deepEqual(pickCodexTargets(targets).map(target => target.id), ["codex-page"]);
  assert.doesNotThrow(() => assertLoopbackEndpoint("ws://127.0.0.1:9229/devtools/page/codex"));
  assert.doesNotThrow(() => assertLoopbackEndpoint("ws://[::1]:9229/devtools/page/codex"));
  assert.throws(() => assertLoopbackEndpoint("ws://192.168.1.4:9229/devtools/page/codex"), /loopback/);
  assert.throws(() => assertLoopbackEndpoint("ws://user:pass@127.0.0.1:9229/devtools/page/codex"), /loopback/);
});

test("injection command plan covers current and future documents", () => {
  const commands = buildCdpInjectionCommands("globalThis.__loader = true;");
  assert.deepEqual(commands.map(command => command.method), ["Runtime.enable", "Page.enable", "Page.addScriptToEvaluateOnNewDocument", "Runtime.evaluate"]);
  assert.equal(commands[2].params.source, commands[3].params.expression);
});

test("fake CDP session receives safe injection commands without connecting to Codex", async () => {
  const calls = [];
  const injector = new CdpInjector({
    targetProvider: async () => targets,
    sessionFactory: async () => ({
      sendCommand: async (method, params) => { calls.push({ method, params }); return method === "Page.addScriptToEvaluateOnNewDocument" ? { identifier: "registration-1" } : {}; },
      close: async () => {}
    })
  });
  const result = await injector.inject("globalThis.__test = true;");
  assert.deepEqual(result, [{ targetId: "codex-page", injected: true, registrationId: "registration-1" }]);
  assert.deepEqual(calls.map(call => call.method), ["Runtime.enable", "Page.enable", "Page.addScriptToEvaluateOnNewDocument", "Runtime.evaluate"]);
});

test("injector tolerates a stale future-document registration after renderer reload", async () => {
  const calls = [];
  let registration = 0;
  const injector = new CdpInjector({
    targetProvider: async () => targets,
    sessionFactory: async () => ({
      sendCommand: async method => {
        calls.push(method);
        if (method === "Page.removeScriptToEvaluateOnNewDocument") throw new Error("unknown identifier");
        if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: `registration-${++registration}` };
        return {};
      },
      close: async () => {}
    })
  });
  await injector.inject("globalThis.__first = true;");
  const result = await injector.inject("globalThis.__second = true;", { targets });
  assert.equal(result[0].registrationId, "registration-2");
  assert.deepEqual(calls.slice(4), [
    "Page.removeScriptToEvaluateOnNewDocument",
    "Runtime.enable",
    "Page.enable",
    "Page.addScriptToEvaluateOnNewDocument",
    "Runtime.evaluate"
  ]);
});

test("injector removes a new future registration when current evaluation is rejected", async () => {
  const calls = [];
  let closed = false;
  const injector = new CdpInjector({
    targetProvider: async () => targets,
    sessionFactory: async () => ({
      sendCommand: async (method, params) => {
        calls.push({ method, params });
        if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "bad-registration" };
        if (method === "Runtime.evaluate") return { exceptionDetails: { text: "syntax error" } };
        return {};
      },
      close: async () => { closed = true; }
    })
  });
  await assert.rejects(() => injector.inject("not valid source"), /rejected/);
  assert.equal(calls.at(-1).method, "Page.removeScriptToEvaluateOnNewDocument");
  assert.equal(calls.at(-1).params.identifier, "bad-registration");
  assert.equal(closed, true);
});

test("CDP session correlates WebSocket responses without a real browser", async () => {
  class FakeWebSocket {
    constructor() {
      this.readyState = 0;
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(payload) {
      const request = JSON.parse(payload);
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: request.id, result: { echoed: request.method } }) }));
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  const session = await connectCdpSession("ws://127.0.0.1:43127/devtools/page/codex", { WebSocketImpl: FakeWebSocket, timeoutMs: 100 });
  assert.deepEqual(await session.sendCommand("Runtime.enable"), { echoed: "Runtime.enable" });
  session.close();
});

test("CDP session times out commands and rejects non-loopback endpoints", async () => {
  class SilentWebSocket {
    constructor() {
      this.readyState = 0;
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send() {}
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  await assert.rejects(() => connectCdpSession("ws://example.com/devtools/page/codex", { WebSocketImpl: SilentWebSocket }), /loopback/);
  const session = await connectCdpSession("ws://127.0.0.1:43127/devtools/page/codex", { WebSocketImpl: SilentWebSocket, timeoutMs: 10 });
  await assert.rejects(() => session.sendCommand("Runtime.enable"), /timed out/);
  session.close();
});


test("managed chat URLs exclude overlays and external pages", () => {
  for (const url of ["app://-/index.html", "app://-/detached-window.html", "app://-/detached-window.html?initialRoute=%2Fdetached-window%3Fthread%3Dexample"]) assert.equal(isCodexChatRenderer(url), true, url);
  for (const url of ["app://-/index.html?initialRoute=%2Favatar-overlay", "app://-/detached-window.html?initialRoute=https%3A%2F%2Fevil.test", "app://-/detached-window.html?initialRoute=%2Favatar-overlay", "https://example.com/index.html", "app://other/index.html", "app://-/index.html?initialRoute=%2F&extra=1"]) assert.equal(isCodexChatRenderer(url), false, url);
});

const projectRoute = "/g/g-p-0123456789abcdef0123456789ABCDEF/c/12345678-90ab-4cde-8fab-0123456789ab";
const projectUrl = "app://-/index.html?initialRoute=" + encodeURIComponent(projectRoute);
const localRoute = "/local/12345678-90AB-4cde-8fab-0123456789ab";
const localUrl = "app://-/index.html?initialRoute=" + encodeURIComponent(localRoute);

test("CDP selects main, detached, project and local chat pages alongside auxiliary targets", () => {
  const project = { ...targets[0], id: "project", url: projectUrl };
  const local = { ...targets[0], id: "local", url: localUrl };
  const detached = { ...targets[0], id: "detached", url: "app://-/detached-window.html" };
  const dictation = { ...targets[0], id: "dictation", url: "app://-/index.html?initialRoute=%2Fglobal-dictation" };
  assert.deepEqual(pickCodexTargets([...targets, project, local, detached, dictation]), [targets[0], project, local, detached]);
  assert.equal(isCodexChatRenderer("app://-/index.html?initialRoute=" + projectRoute), true);
  assert.equal(isCodexChatRenderer("app://-/index.html?initialRoute=%2F"), true);
});

test("local chat accepts encoded and unencoded UUID routes", () => {
  for (const url of [localUrl, "app://-/index.html?initialRoute=" + localRoute]) {
    assert.equal(isCodexChatRenderer(url), true, url);
  }
});

test("local chat requires a single complete route on the main page", () => {
  for (const url of [
    localUrl.replace("app:", "https:"),
    localUrl.replace("://-", "://other"),
    localUrl.replace("://-", "://-:9229"),
    localUrl.replace("://-", "://user:pass@-"),
    localUrl.replace("index.html", "detached-window.html"),
    localUrl.replace("index.html", "other/../index.html"),
    localUrl.replace("index.html", "%69ndex.html"),
    localUrl.replace("initialRoute", "initial%52oute"),
    localUrl.replaceAll("%2F", "%252F"),
    localUrl.replace("%2Flocal", "%2FLocal"),
    localUrl.replace("%2Flocal", "%2Flocal%2F."),
    localUrl.replace("-90AB-", "-90AZ-"),
    localUrl.slice(0, -1),
    localUrl + "%2F", localUrl + "%2Fextra", localUrl + "%0A", localUrl + "%ZZ",
    localUrl + "?", localUrl + "%3Fextra%3D1", localUrl + "%23fragment",
    localUrl + "#", localUrl + "#fragment", localUrl + " ", localUrl + "\t",
    localUrl + "&initialRoute=%2F", localUrl + "&extra=1", localUrl + "&",
  ]) assert.equal(isCodexChatRenderer(url), false, url);
});

test("project chat requires a single complete route on the main page", () => {
  for (const url of [
    projectUrl.replace("app:", "https:"),
    projectUrl.replace("://-", "://other"),
    projectUrl.replace("://-", "://-:9229"),
    projectUrl.replace("://-", "://user:pass@-"),
    projectUrl.replace("index.html", "detached-window.html"),
    projectUrl.replace("index.html", "other/../index.html"),
    projectUrl.replace("index.html", "%69ndex.html"),
    projectUrl.replace("initialRoute", "initial%52oute"),
    projectUrl + "#", projectUrl + " ", projectUrl + "\t",
    projectUrl + "&initialRoute=%2F", projectUrl + "&extra=1", projectUrl + "&",
    projectUrl + "#fragment", projectUrl + "%3Fextra%3D1", projectUrl + "%23fragment",
    projectUrl + "%2Fextra", projectUrl + "%0A", projectUrl + "%ZZ",
    projectUrl.replaceAll("%2F", "%252F"),
    projectUrl.replace("g-p-0", "g-p-"), projectUrl.replace("g-p-0", "g-p-z"),
    projectUrl.replace("-90ab-", "-90az-"), projectUrl.slice(0, -1),
    "app://-/index.html?initialRoute=%2Funknown"
  ]) assert.equal(isCodexChatRenderer(url), false, url);
});
