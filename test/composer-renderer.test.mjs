import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { buildComposerHostSource } from "../src/composer-host.mjs";

// Small local App stand-in: exercises the real host, including its editor adapter.
// No browser, native App, message sender, or third-party plugin is used.
function fixture(source = buildComposerHostSource(), href = "app://-/index.html") {
  const paragraph = content => {
    const parts = Array.isArray(content) ? content : [content];
    const text = parts.map(p => typeof p === "string" ? p : "\n").join("");
    return { type: { name: "paragraph" }, parts, textContent: text, textBetween: () => text, content: { size: text.length }, nodeSize: text.length + 2 };
  };
  const nodes = [paragraph("User text")];
  const doc = () => ({ content: { size: nodes.reduce((sum, node) => sum + node.nodeSize, 0) }, forEach(fn) { let offset = 0; for (const node of nodes) { fn(node, offset); offset += node.nodeSize; } } });
  const row = { children: [], before: null, appendChild(child) { this.children.push(child); child.isConnected = true; child.parentElement = this; }, insertBefore(child, before) { this.before = before; this.appendChild(child); } };
  const anchor = { parentElement: row };
  const editorListeners = new Map();
  const editor = { isConnected: true, getClientRects: () => [{}], closest: () => ({ querySelector: () => anchor }),
    addEventListener(type, listener) { if (!editorListeners.has(type)) editorListeners.set(type, new Set()); editorListeners.get(type).add(listener); },
    removeEventListener(type, listener) { editorListeners.get(type)?.delete(listener); if (!editorListeners.get(type)?.size) editorListeners.delete(type); } };
  let edits = 0, maps = 0, observations = 0, disconnects = 0, nextId = 0, refresh;
  const view = { dom: editor, composing: false, dispatch(tr) { tr.apply(); edits++; } };
  Object.defineProperty(view, "state", { get() { return {
    doc: doc(), schema: { text: text => text, nodes: { paragraph: { create: (_, text) => paragraph(text) }, hard_break: { create: () => ({ type: { name: "hard_break" } }) } } },
    selection: { map: () => { maps++; return "preserved-selection"; } },
    tr: { mapping: {}, doc: doc(), apply() {},
      replaceWith(from, to, node) { this.apply = () => { let offset = 0, index = nodes.length; for (let i = 0; i < nodes.length; i++) { if (offset === from) { index = i; break; } offset += nodes[i].nodeSize; } nodes.splice(index, to === from ? 0 : 1, node); }; return this; },
      delete(from, to) { this.replaceWith(from, to, null); const apply = this.apply; this.apply = () => { apply(); const index = nodes.indexOf(null); if (index >= 0) nodes.splice(index, 1); }; return this; },
      setSelection(selection) { assert.equal(selection, "preserved-selection"); return this; },
    },
  }; } });
  const taskProps = { conversationId: "task-a", hostId: "local" };
  editor.parentElement = { __reactFiber$test: { memoizedProps: { composerController: { view, getText: () => nodes.map(n => n.textContent.replaceAll('_', '\\_')).join('\n') } }, return: { memoizedProps: taskProps } } };
  const listeners = new Map();
  const context = vm.createContext({ URL, TextEncoder, location: { href },
    document: { documentElement: {}, querySelectorAll: () => [editor], createElement: () => ({ dataset: {}, style: {}, isConnected: false, remove() { this.isConnected = false; const i = row.children.indexOf(this); if (i >= 0) row.children.splice(i, 1); } }) },
    MutationObserver: class { constructor(callback) { refresh = callback; } observe() { observations++; } disconnect() { disconnects++; } },
    setTimeout, clearTimeout, getComputedStyle: element => ({ display: element === row ? "flex" : "contents" }), crypto: { randomUUID: () => `test-receipt-${++nextId}` }, __codexScriptLoader: {},
    addEventListener(type, callback) { listeners.set(type, callback); },
    removeEventListener(type) { listeners.delete(type); },
  });
  vm.runInContext(source, context);
  return { host: context.__codexScriptLoader.composerHost, context, nodes, taskProps, view, row, anchor, listeners, editorListeners, paragraph,
    refresh: async () => { refresh(); await new Promise(resolve => setTimeout(resolve, 5)); },
    counts: () => ({ edits, maps, observations, disconnects }) };
}

function windowsComposerSource() {
  const module = readFileSync(new URL("../src/composer-host.mjs",import.meta.url),"utf8");
  // The shipped native builder starts at this stable function, not the module header.
  const start=module.indexOf("function createSubmissionContext(adapter, pluginId)");
  const end=module.indexOf("\nexport function buildComposerHostSource()");
  assert.ok(start>=0 && end>start);
  return `(() => {${module.slice(start,end)}\ninstallComposerHost();})()`;
}

test("both composer host builds recognize project chats at startup and reject invalid pages after navigation", () => {
  const route = "/g/g-p-0123456789abcdef0123456789ABCDEF/c/12345678-90ab-4cde-8fab-0123456789ab";
  const project = "app://-/index.html?initialRoute=" + encodeURIComponent(route);
  for (const source of [buildComposerHostSource(), windowsComposerSource()]) {
    const f = fixture(source, project);
    assert.equal(f.host.getContext()?.taskId, "task-a");
    assert.equal(f.host.hasMountedTask("local", "task-a"), true);
    for (const href of [
      "app://-/index.html?initialRoute=%2Favatar-overlay",
      "app://-/index.html?initialRoute=%2Fglobal-dictation",
      project + "&initialRoute=%2F", project + "%3Fextra%3D1", project.slice(0, -1)
    ]) {
      const direct = fixture(source, href);
      assert.equal(direct.host.getContext(), null, href);
      assert.equal(direct.host.hasMountedTask("local", "task-a"), false, href);
      f.context.location.href = href;
      assert.equal(f.host.getContext(), null, href);
      assert.equal(f.host.hasMountedTask("local", "task-a"), false, href);
    }
  }
});

const localRoute = "/local/12345678-90AB-4cde-8fab-0123456789ab";
const localUrl = "app://-/index.html?initialRoute=" + encodeURIComponent(localRoute);

test("both composer host builds recognize local chats without crossing windows", () => {
  for (const source of [buildComposerHostSource(), windowsComposerSource()]) {
    const encoded = fixture(source, localUrl);
    const unencoded = fixture(source, "app://-/index.html?initialRoute=" + localRoute);
    encoded.taskProps.conversationId = "encoded-window-task";
    unencoded.taskProps.conversationId = "unencoded-window-task";

    assert.equal(encoded.host.getContext()?.taskId, "encoded-window-task");
    assert.equal(unencoded.host.getContext()?.taskId, "unencoded-window-task");
    assert.equal(encoded.host.hasMountedTask("local", "encoded-window-task"), true);
    assert.equal(unencoded.host.hasMountedTask("local", "unencoded-window-task"), true);
    assert.equal(encoded.host.hasMountedTask("local", "unencoded-window-task"), false);
    assert.equal(unencoded.host.hasMountedTask("local", "encoded-window-task"), false);

    for (const href of [
      "app://-/index.html?initialRoute=%2Favatar-overlay",
      "app://-/index.html?initialRoute=%2Fglobal-dictation",
      localUrl.replace("index.html", "detached-window.html"),
      localUrl.replace("index.html", "other/../index.html"),
      localUrl + "&initialRoute=%2F", localUrl + "&extra=1",
      localUrl + "%3Fextra%3D1", localUrl + "%2Fextra", localUrl.slice(0, -1),
    ]) {
      const direct = fixture(source, href);
      assert.equal(direct.host.getContext(), null, href);
      assert.equal(direct.host.hasMountedTask("local", "task-a"), false, href);
      encoded.context.location.href = href;
      assert.equal(encoded.host.getContext(), null, href);
      assert.equal(encoded.host.hasMountedTask("local", "encoded-window-task"), false, href);
      assert.equal(unencoded.host.getContext()?.taskId, "unencoded-window-task", href);
    }
    encoded.context.location.href = localUrl;
    assert.equal(encoded.host.getContext()?.taskId, "encoded-window-task");
  }
});

test("both composer host builds replace the previous revision for local chats", () => {
  for (const source of [buildComposerHostSource(), windowsComposerSource()]) {
    const f = fixture(source, localUrl);
    f.host.stop();
    let stops = 0;
    const previous = { revision: "composer-native-submission-17", stop() { stops++; } };
    f.context.__codexScriptLoader.composerHost = previous;

    vm.runInContext(source, f.context);

    const current = f.context.__codexScriptLoader.composerHost;
    assert.equal(stops, 1);
    assert.notEqual(current, previous);
    assert.equal(current.getContext()?.taskId, "task-a");
  }
});

test("background task ownership does not grant a visible composer", () => {
  const f = fixture(windowsComposerSource());
  f.view.dom.getClientRects = () => [];
  assert.equal(f.host.getContext(), null);
  assert.equal(f.host.hasMountedTask("local", "task-a"), true);
  assert.equal(f.host.hasMountedTask("other", "task-a"), false);
  assert.equal(f.host.hasMountedTask("local", "task-b"), false);
  f.view.dom.isConnected = false;
  assert.equal(f.host.hasMountedTask("local", "task-a"), false);
});

test("the installed Windows extraction contract includes optional presentation helpers", () => {
  const f=fixture(windowsComposerSource());
  const handle=f.host.register("example.context",{id:"control",render(){}});
  handle.prepareSubmission({taskId:"task-a",hostId:"local",revision:"one",text:"An instruction",summary:"A summary"});
  assert.equal(handle.getStatus().context.state,"prepared");
  assert.equal(handle.getStatus().context.display,"unsupported"); // Stand-in has no native view renderer.
  handle.unregister();assert.equal(f.nodes.length,1);
});

test("native host routes managed user changes only to the owning accessory and isolates callbacks", async () => {
  const f = fixture(windowsComposerSource()), events = [], other = [];
  const inputEvent = () => { for (const listener of f.editorListeners.get("input")) listener(); };
  const handle = f.host.register("example.context", { id: "control", render() {}, onChange(event) { events.push(event); throw Error("isolated"); } });
  f.host.register("example.other", { id: "control", render() {}, onChange: event => other.push(event) });
  const input = { taskId: "task-a", hostId: "local", revision: "one", text: "Original instruction" };
  handle.prepareSubmission(input);
  assert.equal(handle.getStatus().notifications, "managed-v1");
  assert.equal(events.length, 0);
  f.nodes[1] = f.paragraph(f.nodes[1].textContent.replace("Original", "Edited"));
  inputEvent();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(events.length, 1); assert.equal(other.length, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(events[0])), { target: "context", action: "edited", revision: "submission-test-receipt-1", identity: { taskId: "task-a", hostId: "local" } });
  f.nodes[0] = f.paragraph("Changed user text");
  inputEvent(); await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(events.length, 1);
  f.taskProps.conversationId = "task-b";
  inputEvent(); await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(events.length, 1);
  f.host.stop(); assert.equal(f.editorListeners.size, 0);
});

test("actual renderer host binds one accessory and edits via a selection-preserving transaction", () => {
  const f = fixture();
  let identity;
  const handle = f.host.register("example.context", { id: "control", render(root, task) { identity = task; assert.equal(root.isConnected, true); } });
  assert.equal(identity.taskId, "task-a");
  assert.equal(f.row.children.length, 1);
  assert.equal(f.row.before, f.anchor);
  const input = { ...identity, revision: "one", text: "A visible instruction" };
  handle.prepareContext(input);
  handle.prepareContext(input);
  assert.equal(f.nodes[0].textContent, "User text");
  assert.equal(f.nodes.length, 2);
  assert.equal(f.counts().edits, 1);
  assert.equal(f.counts().maps, 1);
  handle.unregister();
  assert.equal(f.nodes.length, 1);
  assert.equal(f.row.children.length, 0);
  assert.equal(f.counts().disconnects, 1);
});

test("current composer mounts beside the reasoning control without editing the draft", () => {
  for (const source of [buildComposerHostSource(), windowsComposerSource()]) {
    const f = fixture(source);
    const wrapper = { parentElement: f.row };
    const reasoning = { parentElement: wrapper };
    f.view.dom.closest = () => ({ querySelector: selector => selector === '[data-composer-navigation-target="reasoning"]' ? reasoning : null });
    const handle = f.host.register("example.context", { id: "control", render() {} });
    assert.equal(handle.getStatus().available, true);
    assert.equal(f.row.before, wrapper);
    assert.equal(f.row.children.length, 1);
    assert.equal(f.counts().edits, 0);
    handle.unregister();
    assert.equal(f.row.children.length, 0);
  }
});

test("missing native model controls leave accessories unmounted", () => {
  const f = fixture();
  f.view.dom.closest = () => ({ querySelector: () => null });
  const handle = f.host.register("example.context", { id: "control", render() {} });
  assert.equal(handle.getStatus().available, false);
  assert.equal(f.row.children.length, 0);
  assert.equal(f.counts().edits, 0);
  handle.unregister();
});

test("current native composer binds split conversation and execution-host props", () => {
  const f = fixture(windowsComposerSource());
  delete f.taskProps.hostId;
  f.view.dom.parentElement.__reactFiber$test.return = {
    memoizedProps: { isAeonThread: false, executionTargetHostId: "local", permissionsHostId: "other" },
    return: { memoizedProps: f.taskProps },
  };
  const handle = f.host.register("example.context", { id: "control", render() {} });
  assert.equal(handle.getStatus().taskId, "task-a");
  assert.equal(handle.getStatus().hostId, "local");
  handle.prepareSubmission({ taskId: "task-a", hostId: "local", revision: "one", text: "Visible context" });
  assert.equal(f.counts().edits, 1);
  handle.unregister();
});

test("conflicting native hosts and Work-only execution props do not acquire a task binding", () => {
  for (const aeon of [false, true]) {
    const f = fixture();
    f.view.dom.parentElement.__reactFiber$test.return = {
      memoizedProps: { isAeonThread: aeon, executionTargetHostId: "remote" },
      return: { memoizedProps: f.taskProps },
    };
    if (aeon) delete f.taskProps.hostId;
    const handle = f.host.register("example.context", { id: "control", render() {} });
    assert.equal(handle.getStatus().available, false);
    assert.equal(f.row.children.length, 0);
    handle.unregister();
  }
});

test("changing a draft execution host changes its identity without editing the draft", async () => {
  const f = fixture();
  delete f.taskProps.conversationId;
  delete f.taskProps.hostId;
  Object.assign(f.taskProps, { isAeonThread: false, executionTargetHostId: "local" });
  const handle = f.host.register("example.context", { id: "control", render() {} });
  const first = handle.getStatus();
  assert.equal(first.executionHostId, "local");
  f.taskProps.executionTargetHostId = "remote";
  await f.refresh();
  const next = handle.getStatus();
  assert.notEqual(next.draftId, first.draftId);
  assert.equal(next.executionHostId, "remote");
  assert.equal(f.counts().edits, 0);
  handle.unregister();
});

test("visible context uses native line breaks that survive normal draft editing", () => {
  const f = fixture();
  const handle = f.host.register("example.context", { id: "control", render() {} });
  handle.prepareSubmission({ taskId: "task-a", hostId: "local", revision: "config-1", text: "First line\nSecond line" });
  const block = f.nodes[1];
  assert.equal(block.parts.filter(p => p?.type?.name === "hard_break").length, 3);
  assert.ok(block.parts.filter(p => typeof p === "string").every(p => !p.includes("\n")));
  assert.equal(handle.getStatus().context.state, "prepared");
  handle.clearContext();
  assert.equal(f.nodes.length, 1);
});

test("a plugin can read its accepted native submission after the draft disappears", async () => {
  const f = fixture();
  const changes = [];
  const handle = f.host.register("example.context", { id: "control", render() {}, onChange: event => changes.push(event) });
  const prepared = handle.prepareSubmission({ taskId: "task-a", hostId: "local", revision: "config-1", text: "Use example_workflow" });
  assert.equal(prepared.state, "prepared");
  const serialized = f.nodes.map(n => n.textContent.replaceAll('_', '\\_')).join('\n');
  const event = { type: "mcp-request", hostId: "local", request: { id: "request-1", method: "turn/start", params: { threadId: "task-a", input: [{ type: "text", text: serialized }] } } };
  f.listeners.get("codex-message-from-view")({ detail: event, __codexForwardedViaBridge: true });
  f.nodes.length = 0;
  f.listeners.get("message")({ source: null, data: { type: "mcp-response", hostId: "local", message: { id: "request-1", result: { turn: { id: "turn-1" } } } } });
  assert.equal(handle.getSubmission(prepared.bindingId).state, "accepted");
  assert.equal(handle.getSubmission(prepared.bindingId).turnId, "turn-1");
  for (const listener of f.editorListeners.get("input")) listener();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(changes.length, 0, "accepted native submission is not a user removal");
  handle.unregister();
  assert.equal(f.listeners.size, 0);
});

test("composition, task changes, duplicate registrations and reload are safe", () => {
  const f = fixture();
  const handle = f.host.register("example.context", { id: "control", render() {} });
  assert.throws(() => f.host.register("example.context", { id: "control", render() {} }), { code: "ACCESSORY_EXISTS" });
  const input = { taskId: "task-a", hostId: "local", revision: "one", text: "Example" };
  f.view.composing = true;
  assert.throws(() => handle.prepareContext(input), { code: "COMPOSER_COMPOSING" });
  assert.equal(f.counts().edits, 0);
  f.view.composing = false;
  vm.runInContext(buildComposerHostSource(), f.context);
  assert.equal(f.row.children.length, 1);
  f.taskProps.conversationId = "task-b";
  assert.equal(handle.getStatus().available, false);
  assert.throws(() => handle.prepareContext(input), { code: "COMPOSER_UNAVAILABLE" });
  handle.unregister();
});

test("render failure is isolated and does not leave a mounted node", () => {
  const f = fixture();
  const handle = f.host.register("example.context", { id: "control", render() { throw Error("example failure"); } });
  assert.equal(handle.getStatus().reason, "ACCESSORY_RENDER_FAILED");
  assert.equal(f.row.children.length, 0);
  f.host.stop();
  assert.equal(handle.getStatus().reason, "COMPOSER_STOPPED");
});

test("a new draft can prepare visible context but remains unbound until native acceptance", () => {
  const f = fixture();
  delete f.taskProps.conversationId;
  let rendered = false;
  const handle = f.host.register("example.context", { id: "control", render() { rendered = true; } });
  assert.equal(handle.getStatus().available, true);
  assert.equal(rendered, true);
  const status = handle.getStatus();
  assert.equal(status.taskId, undefined);
  assert.match(status.draftId, /^draft-/);
  const prepared = handle.prepareSubmission({ draftId: status.draftId, revision: "config-1", text: "Visible example" });
  assert.equal(handle.getSubmission(prepared.bindingId).state, "prepared");
  assert.equal(handle.getSubmission(prepared.bindingId).taskId, undefined);
  handle.unregister();
});

test("switching tasks releases the editable preparation without discarding an in-flight receipt", async () => {
  const f = fixture();
  const handle = f.host.register("example.context", { id: "control", render() {} });
  const first = handle.prepareSubmission({ hostId: "local", taskId: "task-a", revision: "one", text: "First task" });
  const serialized = f.nodes.map(n => n.textContent.replaceAll('_', '\\_')).join('\n');
  f.listeners.get("codex-message-from-view")({ __codexForwardedViaBridge: true, detail: { type: "mcp-request", hostId: "local", request: { id: "request-a", method: "turn/start", params: { threadId: "task-a", input: [{ type: "text", text: serialized }] } } } });
  f.taskProps.conversationId = "task-b";
  f.nodes.splice(1);
  await f.refresh();
  handle.prepareSubmission({ hostId: "local", taskId: "task-b", revision: "two", text: "Second task" });
  f.listeners.get("message")({ source: null, data: { type: "mcp-response", hostId: "local", message: { id: "request-a", result: { turn: { id: "turn-a" } } } } });
  assert.equal(handle.getSubmission(first.bindingId).state, "accepted");
  handle.unregister();
});

test("an unsent preparation in another task does not block the new task", async () => {
  const f = fixture();
  const handle = f.host.register("example.context", { id: "control", render() {} });
  handle.prepareSubmission({ hostId: "local", taskId: "task-a", revision: "one", text: "First task" });
  f.taskProps.conversationId = "task-b";
  f.nodes.splice(1);
  await f.refresh();
  assert.doesNotThrow(() => handle.prepareSubmission({ hostId: "local", taskId: "task-b", revision: "two", text: "Second task" }));
  handle.unregister();
});

test("returning to a saved draft restores presentation without editing text or registering a submission", async () => {
  const f = fixture(windowsComposerSource());
  f.view.props = { nodeViews: {} }; f.view.nodeViews = {};
  f.view.dom.ownerDocument = { documentElement: { lang: "en" } };
  f.view.setProps = function(next) { this.props = { ...this.props, ...next }; this.nodeViews = this.props.nodeViews; };
  const handle = f.host.register("example.context", { id: "control", render() {} });
  const receipt = handle.prepareSubmission({ hostId: "local", taskId: "task-a", revision: "one", text: "Saved instructions", summary: "Example" });
  const saved = [...f.nodes];
  f.taskProps.conversationId = "task-b"; f.nodes.splice(1);
  await f.refresh();
  assert.equal(f.view.props.nodeViews.paragraph, undefined);
  f.taskProps.conversationId = "task-a";
  await f.refresh(); // Native draft contents can arrive after the editor mounts.
  f.nodes.splice(0, f.nodes.length, ...saved);
  const edits = f.counts().edits;
  await f.refresh();
  assert.equal(typeof f.view.props.nodeViews.paragraph, "function");
  assert.deepEqual(f.nodes, saved);
  assert.equal(f.counts().edits, edits);
  assert.equal(handle.getStatus().context.state, "idle");
  assert.equal(handle.getSubmission(receipt.bindingId).state, "prepared");
  assert.throws(() => handle.prepareSubmission({ hostId: "local", taskId: "task-a", revision: "two", text: "New instructions" }), { code: "CONTEXT_EXISTS" });
  assert.equal(typeof f.view.props.nodeViews.paragraph, "function", "a rejected preparation must not remove restored presentation");
  handle.unregister();
  assert.equal(f.view.props.nodeViews.paragraph, undefined);
  assert.deepEqual(f.nodes, saved, "unregister does not adopt and erase a restored draft");
  const reloaded = f.host.register("example.context", { id: "control", render() {} });
  assert.equal(typeof f.view.props.nodeViews.paragraph, "function", "a fresh registration also restores existing draft presentation");
  assert.equal(reloaded.getSubmission(receipt.bindingId).state, "unknown");
  assert.equal(f.counts().edits, edits);
  reloaded.unregister();
  assert.deepEqual(f.nodes, saved);
  const events = [];
  const clearer = f.host.register("example.context", { id: "control", render() {}, onChange: event => events.push(event) });
  clearer.clearContext();
  assert.deepEqual(f.nodes, [saved[0]], "explicit clear removes only the exact restored instructions");
  assert.equal(events.length, 0); clearer.unregister();
});
