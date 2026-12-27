import net from "node:net";
import process from "node:process";
import { CdpInjector, assertLoopbackEndpoint, connectCdpSession, listTargets, pickCodexTargets } from "./cdp.mjs";
import { buildChromiumDebugArgs } from "./launcher.mjs";
import { ScriptRegistry } from "./registry.mjs";
import { LoaderHostBridge, sanitizedBridgeError } from "./loader-bridge.mjs";
import { LoopbackTransportHost } from "./loopback-transport.mjs";
import { PageCompanionHost } from "./page-companion.mjs";
import { UiController } from "./ui-controller.mjs";
import {
  activateWindowsCodex,
  discoverWindowsCodex,
  listWindowsCodexProcesses,
  listWindowsLoopbackListeners
} from "./windows-platform.mjs";
import { activateMacCodex, discoverMacCodex, listMacCodexProcesses, listMacLoopbackListeners } from "./macos-platform.mjs";

const DEFAULT_READY_TIMEOUT_MS = 20_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;

export class ExistingCodexInstanceError extends Error {
  constructor(processes) {
    super(`Codex is already running (${processes.length} package processes); close it completely before managed launch`);
    this.name = "ExistingCodexInstanceError";
    this.code = "CODEX_ALREADY_RUNNING";
    this.processCount = processes.length;
  }
}

export function delay(ms, { signal } = {}) {
  if (!Number.isFinite(ms) || ms < 0) throw new TypeError("delay must be a non-negative number");
  if (signal?.aborted) return Promise.reject(signal.reason || new Error("operation aborted"));
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error("operation aborted"));
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export async function allocateLoopbackPort({ createServer = net.createServer } = {}) {
  const server = createServer();
  server.unref?.();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string" || address.address !== "127.0.0.1" || !Number.isInteger(address.port)) {
    await new Promise(resolve => server.close(resolve));
    throw new Error("failed to allocate an IPv4 loopback port");
  }
  const port = address.port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

export async function waitForCdpReady(port, {
  targetProvider = () => listTargets(port),
  timeoutMs = DEFAULT_READY_TIMEOUT_MS,
  intervalMs = 250,
  delayFn = delay,
  now = Date.now,
  signal
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid CDP port");
  const deadline = now() + timeoutMs;
  let lastError = null;
  do {
    if (signal?.aborted) throw signal.reason || new Error("CDP readiness wait aborted");
    try {
      const targets = pickCodexTargets(await targetProvider());
      if (targets.length > 0) return targets;
      lastError = new Error("CDP is reachable but no Codex renderer target exists");
    } catch (error) {
      lastError = error;
    }
    if (now() >= deadline) break;
    await delayFn(intervalMs, { signal });
  } while (now() <= deadline);
  throw new Error(`Codex CDP did not become ready within ${timeoutMs} ms`, { cause: lastError });
}

function planSignature(plan) {
  return JSON.stringify({
    safeMode: Boolean(plan.safeMode),
    scripts: plan.summary.map(script => [script.id, script.fingerprint])
  });
}

export class LiveSupervisor {
  constructor({ registry, injector, targetProvider, hostBridge = null, localTransportHost = null, pageCompanionHost = null, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, onEvent = () => {} }) {
    if (!registry || !injector || typeof targetProvider !== "function") throw new TypeError("registry, injector and targetProvider are required");
    this.registry = registry;
    this.injector = injector;
    this.targetProvider = targetProvider;
    this.hostBridge = hostBridge;
    this.localTransportHost = localTransportHost;
    this.pageCompanionHost = pageCompanionHost;
    this.pollIntervalMs = pollIntervalMs;
    this.onEvent = onEvent;
    this.renderers = new Map();
    this.pendingTick = Promise.resolve();
    this.stopped = false;
    this.state = {
      phase: "starting",
      managedProcess: true,
      targetCount: 0,
      enabledScripts: 0,
      safeMode: false,
      lastInjectionAt: null,
      lastError: null,
      reloadCount: 0,
      scriptStatuses: []
    };
  }

  snapshot() {
    return Object.freeze({
      ...this.state,
      scriptStatuses: Object.freeze(this.state.scriptStatuses.map(item => Object.freeze({ ...item })))
    });
  }

  emit(type, detail = {}) {
    this.onEvent(Object.freeze({ type, at: new Date().toISOString(), ...detail }));
  }

  tick(options) {
    // A manual reload and the periodic poll must never repair the same window concurrently.
    const next = this.pendingTick.then(() => this.tickOnce(options)).catch(error => {
      this.state.phase = "degraded";
      this.state.lastError = sanitizedBridgeError(error);
      this.emit("injection-failed", { error: this.state.lastError });
      throw error;
    });
    this.pendingTick = next.catch(() => {});
    return next;
  }

  async tickOnce({ force = false, restartIds = [], targets: suppliedTargets } = {}) {
    await this.registry.reloadConfig();
    const plan = await this.registry.buildPlan({ forceIds: restartIds });
    const targets = pickCodexTargets(suppliedTargets ?? await this.targetProvider());
    if (this.localTransportHost?.setAuthorizedPlugins) await this.localTransportHost.setAuthorizedPlugins(plan.descriptors);
    if (this.pageCompanionHost?.setAuthorizedPlugins) await this.pageCompanionHost.setAuthorizedPlugins(plan.descriptors);
    if (this.pageCompanionHost?.sync) await this.pageCompanionHost.sync();
    const activeIds = new Set(targets.map(target => target.id));
    for (const id of this.renderers.keys()) {
      if (!activeIds.has(id)) this.renderers.delete(id);
    }
    this.injector.retainTargets?.(activeIds);
    const failures = new Map();
    if (this.hostBridge) {
      await this.hostBridge.sync({ targets, onAttachError: (target, error) => failures.set(target.id, error) });
    }
    this.state.safeMode = Boolean(plan.safeMode);
    this.state.enabledScripts = plan.summary.length;
    this.state.targetCount = targets.length;
    if (targets.length === 0) {
      this.state.phase = "degraded";
      this.state.lastError = "no Codex renderer target is available";
      this.state.scriptStatuses = [];
      this.emit("cdp-targets-missing");
      return { changed: false, targets: [], plan };
    }

    const signature = planSignature(plan);
    const results = [];
    const statuses = [];
    for (const target of targets) {
      if (failures.has(target.id)) continue;
      try {
        const previous = this.renderers.get(target.id);
        const endpoint = target.webSocketDebuggerUrl;
        let current = null;
        if (!force && previous?.signature === signature && previous.endpoint === endpoint) {
          current = this.hostBridge?.readRuntime
            ? await this.hostBridge.readRuntime(target, plan.summary)
            : previous.statuses;
        }
        if (current === null) {
          const [result] = await this.injector.inject(plan.source, { targets: [target], partial: true });
          results.push(result);
          current = result.scriptStatuses || [];
        }
        this.renderers.set(target.id, { signature, endpoint, statuses: current });
        statuses.push(...current);
      } catch (error) {
        // A closing or unresponsive project window must not starve other windows.
        failures.set(target.id, error);
      }
    }
    this.state.scriptStatuses = statuses.map(item => ({ ...item }));
    const failedCount = statuses.filter(item => item.status === "failed").length;
    if (results.length) {
      this.state.lastInjectionAt = new Date().toISOString();
      this.state.reloadCount += 1;
      this.emit("scripts-injected", { targetCount: results.length, scriptCount: plan.summary.length, failedCount, safeMode: plan.safeMode });
    }
    if (failures.size) throw failures.values().next().value;
    this.state.phase = failedCount ? "degraded" : "healthy";
    this.state.lastError = failedCount ? `${failedCount} renderer scripts reported a failed state` : null;
    return { changed: results.length > 0, targets, plan, results };
  }

  async run({ signal } = {}) {
    this.stopped = false;
    while (!this.stopped && !signal?.aborted) {
      try { await this.tick(); }
      catch { /* State and a sanitized event were already recorded. */ }
      if (!this.stopped && !signal?.aborted) {
        try { await delay(this.pollIntervalMs, { signal }); }
        catch { break; }
      }
    }
    this.state.phase = "stopped";
    this.emit("supervisor-stopped");
  }

  async stop() {
    this.stopped = true;
    await this.pendingTick;
    try {
      await this.hostBridge?.close?.();
    } finally {
      try { await this.pageCompanionHost?.close?.(); }
      finally { await this.localTransportHost?.close?.(); }
    }
  }
}

function createLoaderHostBridge({ registry, injector, supervisor, targetProvider, sessionFactory, transportHost = null, pageCompanionHost = null }) {
  const controller = new UiController({ registry, injector, supervisor });
  const bridge = new LoaderHostBridge({
    targetProvider,
    sessionFactory,
    transportHost,
    dispatch: (command, payload) => {
      if (command === "page_companion_probe") return pageCompanionHost.probe(payload.pluginId);
      if (command === "page_companion_bind") return pageCompanionHost.bind(payload.pluginId);
      if (command === "page_companion_invoke") return pageCompanionHost.invoke(payload.pluginId, payload.operation, payload.payload || {});
      if (command === "page_companion_unbind") return pageCompanionHost.unbind(payload.pluginId);
      return controller.dispatch(command, payload);
    },
  });
  supervisor.hostBridge = bridge;
  return { controller, bridge };
}

export async function startWindowsLiveRuntime({
  dataRoot,
  debugPort,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
  onEvent,
  signal,
  dependencies = {}
} = {}) {
  if (process.platform !== "win32" && dependencies.allowNonWindows !== true) {
    throw new Error("live managed launch is currently supported on Windows only");
  }
  if (typeof dataRoot !== "string" || !dataRoot) throw new TypeError("dataRoot is required");

  const discover = dependencies.discoverWindowsCodex || discoverWindowsCodex;
  const listProcesses = dependencies.listWindowsCodexProcesses || listWindowsCodexProcesses;
  const allocatePort = dependencies.allocateLoopbackPort || allocateLoopbackPort;
  const activate = dependencies.activateWindowsCodex || activateWindowsCodex;
  const getTargets = dependencies.listTargets || listTargets;
  const listListeners = dependencies.listWindowsLoopbackListeners || listWindowsLoopbackListeners;
  const createSession = dependencies.connectCdpSession || connectCdpSession;
  const Registry = dependencies.ScriptRegistry || ScriptRegistry;

  const packageInfo = await discover();
  const existingProcesses = await listProcesses(packageInfo);
  if (existingProcesses.length > 0) throw new ExistingCodexInstanceError(existingProcesses);
  const registry = await new Registry(dataRoot).init();

  const port = debugPort ?? await allocatePort();
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("debug port must be between 1 and 65535");
  const targetProvider = () => getTargets(port);
  const activation = await activate(packageInfo, buildChromiumDebugArgs(port));
  const readyTargets = await waitForCdpReady(port, { targetProvider, timeoutMs: readyTimeoutMs, signal });

  const managedProcesses = await listProcesses(packageInfo);
  const listeners = await listListeners(port);
  const managedIds = new Set(managedProcesses.map(item => item.processId));
  if (listeners.length === 0 || listeners.some(listener => !managedIds.has(listener.processId))) {
    throw new Error("CDP listener ownership could not be verified as the managed Codex package");
  }

  const verifiedSessionFactory = endpoint => {
    const url = assertLoopbackEndpoint(endpoint);
    const endpointPort = Number(url.port || (url.protocol === "wss:" ? 443 : 80));
    if (endpointPort !== port) throw new Error("CDP target endpoint port does not match the managed listener");
    return createSession(endpoint);
  };
  const injector = new CdpInjector({ targetProvider, sessionFactory: verifiedSessionFactory });
  const localTransportHost = new LoopbackTransportHost({
    targetProvider,
    sessionFactory: verifiedSessionFactory,
    forbiddenPorts: [port],
  });
  const pageCompanionHost = new PageCompanionHost({ targetProvider, sessionFactory: verifiedSessionFactory });
  const supervisor = new LiveSupervisor({ registry, injector, targetProvider, localTransportHost, pageCompanionHost, pollIntervalMs, onEvent });
  const { controller, bridge } = createLoaderHostBridge({
    registry,
    injector,
    supervisor,
    targetProvider,
    sessionFactory: verifiedSessionFactory,
    transportHost: localTransportHost,
    pageCompanionHost,
  });
  try {
    await supervisor.tick({ force: true, targets: readyTargets });
  } catch (error) {
    try { await supervisor.stop(); } catch { /* Preserve the startup failure while releasing local bindings. */ }
    throw error;
  }
  return Object.freeze({
    port,
    packageInfo,
    activation,
    registry,
    injector,
    supervisor,
    controller,
    bridge,
    localTransportHost,
    pageCompanionHost,
    run: options => supervisor.run(options),
    close: async () => supervisor.stop()
  });
}

export async function startMacLiveRuntime({ dataRoot, debugPort, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS, onEvent, signal, dependencies = {} } = {}) {
  if (process.platform !== "darwin" && dependencies.allowNonMac !== true) throw new Error("macOS live launch requires darwin");
  if (typeof dataRoot !== "string" || !dataRoot) throw new TypeError("dataRoot is required");
  const discover = dependencies.discoverMacCodex || discoverMacCodex;
  const listProcesses = dependencies.listMacCodexProcesses || listMacCodexProcesses;
  const allocatePort = dependencies.allocateLoopbackPort || allocateLoopbackPort;
  const activate = dependencies.activateMacCodex || activateMacCodex;
  const getTargets = dependencies.listTargets || listTargets;
  const listListeners = dependencies.listMacLoopbackListeners || listMacLoopbackListeners;
  const createSession = dependencies.connectCdpSession || connectCdpSession;
  const Registry = dependencies.ScriptRegistry || ScriptRegistry;
  const packageInfo = await discover();
  const existingProcesses = await listProcesses(packageInfo);
  if (existingProcesses.length > 0) throw new ExistingCodexInstanceError(existingProcesses);
  const registry = await new Registry(dataRoot).init();
  const port = debugPort ?? await allocatePort();
  const targetProvider = () => getTargets(port);
  const activation = await activate(packageInfo, buildChromiumDebugArgs(port));
  const readyTargets = await waitForCdpReady(port, { targetProvider, timeoutMs: readyTimeoutMs, signal });
  const managedProcesses = await listProcesses(packageInfo);
  const listeners = await listListeners(port);
  const managedIds = new Set(managedProcesses.map(item => item.processId));
  managedIds.add(activation.processId);
  if (listeners.length === 0 || listeners.some(listener => !managedIds.has(listener.processId))) throw new Error("CDP listener ownership could not be verified as the managed Codex process family");
  const verifiedSessionFactory = endpoint => {
    const url = assertLoopbackEndpoint(endpoint);
    const endpointPort = Number(url.port || (url.protocol === "wss:" ? 443 : 80));
    if (endpointPort !== port) throw new Error("CDP target endpoint port does not match the managed listener");
    return createSession(endpoint);
  };
  const injector = new CdpInjector({ targetProvider, sessionFactory: verifiedSessionFactory });
  const localTransportHost = new LoopbackTransportHost({
    targetProvider,
    sessionFactory: verifiedSessionFactory,
    forbiddenPorts: [port],
  });
  const pageCompanionHost = new PageCompanionHost({ targetProvider, sessionFactory: verifiedSessionFactory });
  const supervisor = new LiveSupervisor({ registry, injector, targetProvider, localTransportHost, pageCompanionHost, pollIntervalMs, onEvent });
  const { controller, bridge } = createLoaderHostBridge({
    registry,
    injector,
    supervisor,
    targetProvider,
    sessionFactory: verifiedSessionFactory,
    transportHost: localTransportHost,
    pageCompanionHost,
  });
  try {
    await supervisor.tick({ force: true, targets: readyTargets });
  } catch (error) {
    try { await supervisor.stop(); } catch { /* Preserve the startup failure while releasing local bindings. */ }
    throw error;
  }
  return Object.freeze({
    port, packageInfo, activation, registry, injector, supervisor, controller, bridge, localTransportHost, pageCompanionHost,
    run: options => supervisor.run(options),
    close: async () => supervisor.stop()
  });
}

export function startLiveRuntime(options = {}) {
  const platform = options.platform || process.platform;
  if (platform === "win32") return startWindowsLiveRuntime(options);
  if (platform === "darwin") return startMacLiveRuntime(options);
  throw new Error(`live managed launch is unsupported on ${platform}`);
}
