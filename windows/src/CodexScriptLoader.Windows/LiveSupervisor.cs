using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using CodexScriptLoader.Core;
using CodexScriptLoader.Interop;

namespace CodexScriptLoader.Windows;

internal enum ManagedCodexExitReason
{
    Closed,
    PackageUpdated,
}

internal sealed class LiveSupervisor : IAsyncDisposable
{
    public const string Version = "0.6.6";
    private const string TrustedInputPermission = "trusted-input";
    private static readonly TimeSpan GracefulRestartShutdownTimeout = TimeSpan.FromSeconds(3);
    private static readonly TimeSpan ForcedRestartShutdownTimeout = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan PackageExitPollInterval = TimeSpan.FromMilliseconds(250);
    private static readonly TimeSpan StablePackageExitWindow = TimeSpan.FromMilliseconds(500);
    private static readonly TimeSpan MonitorInterval = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan CloseGracePollInterval = TimeSpan.FromMilliseconds(500);
    private readonly ManagedCodexLifecycleTracker lifecycle = new();
    private bool packageDiscoveryWarningReported;
    private bool monitorSamplingFailureReported;
    private string? restartRegistrationError;
    private string ManagedPackageFamilyName => package?.PackageFamilyName ?? PackageDiscovery.CodexPackageFamilyName;
    private readonly LoaderPaths paths;
    private readonly ProjectColorStore projectColors;
    private readonly Func<CodexPackageIdentity> discoverPackage;
    private readonly JsonlLogger logger;
    private readonly SemaphoreSlim operation = new(1, 1);
    private readonly SemaphoreSlim hostInvocation = new(1, 1);
    private CancellationTokenSource? activeHostCommand;
    private readonly CancellationTokenSource lifetime = new();
    private readonly DateTimeOffset startedAt = DateTimeOffset.UtcNow;
    private ScriptRegistry? registry;
    private CdpClient? client;
    private CdpInjector? injector;
    private LoaderHostBridge? bridge;
    private LoopbackTransportHost? transport;
    private PageCompanionHost? pageCompanions;
    private PluginUpdateManager? pluginUpdateManager;
    private CodexPackageIdentity? package;
    private CdpEndpointIdentity? endpoint;
    private IReadOnlyList<ScriptLoadResult> scripts = [];
    private IReadOnlyList<ScriptDescriptor>? injectedDescriptors;
    private Task? monitorTask;
    private CancellationTokenSource? monitorLifetime;
    private int? activationProcessId;
    private int lastTargetCount;
    private string? lastError;
    private DateTimeOffset? lastInjectionAt;

    public LiveSupervisor(LoaderPaths paths, JsonlLogger logger)
        : this(paths, logger, PackageDiscovery.DiscoverCodexForCurrentUser) { }

    internal LiveSupervisor(LoaderPaths paths, JsonlLogger logger, Func<CodexPackageIdentity> discoverPackage)
    {
        this.discoverPackage = discoverPackage;
        this.paths = paths;
        this.logger = logger;
        projectColors = new ProjectColorStore(paths, logger);
        State = LoaderState.Starting;
    }

    public LoaderState State { get; private set; }

    public event Action<DiagnosticSnapshot>? StateChanged;

    public event Action<ManagedCodexExitReason>? ManagedCodexExited;

    public Func<bool, CancellationToken, Task<string?>>? PackagePickerAsync { get; set; }

    public OnlineUpdateManager? UpdateManager { get; set; }

    public async Task<JsonElement> InvokeHostCommandAsync(HostCommandRequest request, CancellationToken cancellationToken)
    {
        if (!await hostInvocation.WaitAsync(0, cancellationToken).ConfigureAwait(false))
            throw new HostCommandException("COMMAND_BUSY", "A plugin host command is already in progress.");
        using var lease = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
        CdpSession? commandSession = null;
        try
        {
            ScriptDescriptor descriptor;
            string expression;
            await operation.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                var activeRegistry = registry ?? throw new HostCommandException("COMMAND_UNAVAILABLE", "Managed renderer runtime is not ready.");
                var activeClient = client ?? throw new HostCommandException("COMMAND_UNAVAILABLE", "Managed renderer runtime is not ready.");
                var plan = await activeRegistry.BuildPlanAsync(force: false, cancellationToken).ConfigureAwait(false);
                descriptor = plan.Scripts.SingleOrDefault(candidate => string.Equals(candidate.Id, request.PluginId, StringComparison.Ordinal))
                    ?? throw new HostCommandException("PLUGIN_NOT_FOUND", "The requested plugin is not enabled.");
                if (descriptor.HostCommands is null || !descriptor.HostCommands.Operations.Contains(request.Operation, StringComparer.Ordinal))
                {
                    throw new HostCommandException("OPERATION_NOT_ALLOWED", "The requested plugin operation is not allowed.");
                }

                if (!scripts.Any(script => string.Equals(script.Id, request.PluginId, StringComparison.Ordinal) && script.LifecycleResult == "running"))
                {
                    throw new HostCommandException("PLUGIN_NOT_RUNNING", "The requested plugin is not running.");
                }

                var targets = await activeClient.GetCodexTargetsAsync(cancellationToken).ConfigureAwait(false);
                var target = await SelectCommandTargetAsync(targets, request.Payload,
                    !descriptor.Permissions.Contains(TrustedInputPermission, StringComparer.Ordinal), cancellationToken).ConfigureAwait(false);
                expression = BuildHostCommandExpression(request.PluginId, request.Operation, request.Payload);
                commandSession = await CdpSession.ConnectAsync(new Uri(target.WebSocketDebuggerUrl), cancellationToken).ConfigureAwait(false);
                activeHostCommand = lease;
            }
            finally { operation.Release(); }

            var session = commandSession;
            using var invocationTimeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, lease.Token);
            invocationTimeout.CancelAfter(HostCommandProtocol.InvocationTimeout);
            var invocationToken = invocationTimeout.Token;
            await session.SendAsync("Runtime.enable", cancellationToken: invocationToken).ConfigureAwait(false);

            async Task<JsonElement> EvaluateAsync(CancellationToken token)
            {
                var evaluation = await session.SendAsync(
                    "Runtime.evaluate",
                    new { expression, awaitPromise = true, returnByValue = true },
                    token,
                    HostCommandProtocol.InvocationTimeout).ConfigureAwait(false);
                if (evaluation.TryGetProperty("exceptionDetails", out _))
                {
                    throw new HostCommandException("PLUGIN_COMMAND_FAILED", "The renderer plugin rejected the host command.");
                }
                if (!evaluation.TryGetProperty("result", out var result) || !result.TryGetProperty("value", out var value))
                {
                    throw new HostCommandException("INVALID_PLUGIN_RESULT", "The renderer plugin returned no serializable JSON result.");
                }
                return value.Clone();
            }

            async Task PressEnterAsync(CancellationToken token)
            {
                var key = new
                {
                    key = "Enter",
                    code = "Enter",
                    text = "\r",
                    unmodifiedText = "\r",
                    windowsVirtualKeyCode = 13,
                    nativeVirtualKeyCode = 13,
                };
                await session.SendAsync("Input.dispatchKeyEvent", new { type = "keyDown", key.key, key.code, key.text, key.unmodifiedText, key.windowsVirtualKeyCode, key.nativeVirtualKeyCode }, token).ConfigureAwait(false);
                await session.SendAsync("Input.dispatchKeyEvent", new { type = "keyUp", key.key, key.code, windowsVirtualKeyCode = 13, nativeVirtualKeyCode = 13 }, token).ConfigureAwait(false);
            }

            var result = await ResolveHostCommandResultAsync(
                EvaluateAsync,
                PressEnterAsync,
                descriptor.Permissions.Contains(TrustedInputPermission, StringComparer.Ordinal),
                invocationToken).ConfigureAwait(false);
            lease.Token.ThrowIfCancellationRequested();
            return result;
        }
        catch (OperationCanceledException) when (lease.IsCancellationRequested && !cancellationToken.IsCancellationRequested)
        {
            throw new HostCommandException("SESSION_LOST", "The renderer runtime changed during the plugin command.");
        }
        finally
        {
            await operation.WaitAsync(CancellationToken.None).ConfigureAwait(false);
            try { if (ReferenceEquals(activeHostCommand, lease)) activeHostCommand = null; }
            finally { operation.Release(); }
            try { if (commandSession is not null) await commandSession.DisposeAsync().ConfigureAwait(false); }
            finally { hostInvocation.Release(); }
        }
    }

    internal static async Task<JsonElement> ResolveHostCommandResultAsync(
        Func<CancellationToken, Task<JsonElement>> evaluateAsync,
        Func<CancellationToken, Task> pressEnterAsync,
        bool allowTrustedInput,
        CancellationToken cancellationToken)
    {
        var hostActions = 0;
        while (true)
        {
            var pluginResult = ReadPluginResult(await evaluateAsync(cancellationToken).ConfigureAwait(false));
            if (!IsTrustedEnterRequest(pluginResult)) return pluginResult;
            if (!allowTrustedInput)
            {
                throw new HostCommandException("HOST_ACTION_DENIED", "The plugin did not declare the trusted-input permission.");
            }
            if (hostActions >= 1)
            {
                throw new HostCommandException("HOST_ACTION_LIMIT", "A plugin command may request trusted Enter only once.");
            }
            hostActions += 1;
            await pressEnterAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    private static JsonElement ReadPluginResult(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Object || !value.TryGetProperty("ok", out var pluginOk) || pluginOk.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            throw new HostCommandException("INVALID_PLUGIN_RESULT", "The renderer plugin returned an invalid command envelope.");
        }
        if (!pluginOk.GetBoolean())
        {
            var error = value.TryGetProperty("error", out var pluginError) && pluginError.ValueKind == JsonValueKind.Object ? pluginError : default;
            var code = error.ValueKind == JsonValueKind.Object && error.TryGetProperty("code", out var codeElement) ? codeElement.GetString() : null;
            var message = error.ValueKind == JsonValueKind.Object && error.TryGetProperty("message", out var messageElement) ? messageElement.GetString() : null;
            throw new HostCommandException(
                !string.IsNullOrWhiteSpace(code) && code.Length <= 64 && code.All(character => char.IsAsciiLetterUpper(character) || char.IsAsciiDigit(character) || character == '_') ? code : "PLUGIN_COMMAND_FAILED",
                !string.IsNullOrWhiteSpace(message) && message.Length <= 512 && message.All(character => !char.IsControl(character)) ? message : "The renderer plugin rejected the host command.");
        }
        if (!value.TryGetProperty("result", out var pluginResult))
        {
            throw new HostCommandException("INVALID_PLUGIN_RESULT", "The renderer plugin command envelope has no result.");
        }
        var clone = pluginResult.Clone();
        if (System.Text.Encoding.UTF8.GetByteCount(clone.GetRawText()) > HostCommandProtocol.MaximumMessageBytes)
        {
            throw new HostCommandException("RESULT_TOO_LARGE", "The renderer plugin result exceeds 64 KiB.");
        }
        return clone;
    }

    private static async Task<CdpTarget> SelectCommandTargetAsync(IReadOnlyList<CdpTarget> targets, JsonElement payload, bool allowBackgroundTask, CancellationToken token)
    {
        if (!payload.TryGetProperty("task", out var task) || task.ValueKind != JsonValueKind.Object ||
            !task.TryGetProperty("hostId", out var host) || host.ValueKind != JsonValueKind.String ||
            !task.TryGetProperty("taskId", out var id) || id.ValueKind != JsonValueKind.String)
        {
            if (targets.Count == 1) return targets[0];
            var main = targets.Where(target => CodexRendererUrl.Classify(target.Url) == CodexRendererKind.Main).ToArray();
            if (main.Length == 1) return main[0];
            throw new HostCommandException("RENDERER_UNAVAILABLE", "No unique primary renderer is available.");
        }
        var candidates = new List<(CdpTarget Target, bool Visible, bool Focused)>();
        var background = new List<CdpTarget>();
        foreach (var target in targets)
        {
            await using var session = await CdpSession.ConnectAsync(new Uri(target.WebSocketDebuggerUrl), token).ConfigureAwait(false);
            var query = "(() => {const h=globalThis.__codexScriptLoader?.composerHost,c=h?.getContext?.(),host=" +
                host.GetRawText() + ",id=" + id.GetRawText() + ";return {matches:c?.hostId===host&&c?.taskId===id," +
                "mounted:h?.hasMountedTask?.(host,id)===true,visible:document.visibilityState==='visible',focused:document.hasFocus()}})()";
            var reply = await session.SendAsync("Runtime.evaluate", new { expression = query, returnByValue = true }, token).ConfigureAwait(false);
            if (!reply.TryGetProperty("result", out var result) || !result.TryGetProperty("value", out var value)) continue;
            if (value.GetProperty("matches").GetBoolean())
                candidates.Add((target, value.GetProperty("visible").GetBoolean(), value.GetProperty("focused").GetBoolean()));
            else if (allowBackgroundTask && value.TryGetProperty("mounted", out var mounted) && mounted.ValueKind == JsonValueKind.True)
                background.Add(target);
        }
        var focused = candidates.Where(candidate => candidate.Visible && candidate.Focused).ToArray();
        if (focused.Length == 1) return focused[0].Target;
        var visible = candidates.Where(candidate => candidate.Visible).ToArray();
        if (visible.Length == 1) return visible[0].Target;
        if (candidates.Count == 1) return candidates[0].Target;
        if (candidates.Count == 0 && background.Count == 1) return background[0];
        throw new HostCommandException("RENDERER_UNAVAILABLE", "The task does not identify a unique managed chat window.");
    }

    private static bool IsTrustedEnterRequest(JsonElement pluginResult)
    {
        if (pluginResult.ValueKind != JsonValueKind.Object || !pluginResult.TryGetProperty("$loaderHostAction", out var action)) return false;
        if (pluginResult.EnumerateObject().Count() != 1
            || action.ValueKind != JsonValueKind.Object
            || action.EnumerateObject().Count() != 2
            || !action.TryGetProperty("version", out var version)
            || version.ValueKind != JsonValueKind.Number
            || !version.TryGetInt32(out var versionNumber)
            || versionNumber != 1
            || !action.TryGetProperty("type", out var type)
            || type.ValueKind != JsonValueKind.String
            || !string.Equals(type.GetString(), "press-enter", StringComparison.Ordinal))
        {
            throw new HostCommandException("INVALID_PLUGIN_RESULT", "The renderer plugin returned an invalid host action request.");
        }
        return true;
    }

    internal static string BuildHostCommandExpression(string pluginId, string hostOperation, JsonElement payload) => $$"""
        (async () => {
          const record = globalThis.__codexScriptLoader?.scripts?.[{{JsonSerializer.Serialize(pluginId)}}];
          if (!record || record.status !== "running" || typeof record.invokeHostCommand !== "function") {
            throw new Error("PLUGIN_NOT_RUNNING");
          }
          try {
            const result = await record.invokeHostCommand({{JsonSerializer.Serialize(hostOperation)}}, {{payload.GetRawText()}});
            return { version: 1, ok: true, result };
          } catch (error) {
            const code = typeof error?.code === "string" ? error.code : "PLUGIN_COMMAND_FAILED";
            const message = typeof error?.message === "string" ? error.message : "The renderer plugin rejected the host command.";
            return { version: 1, ok: false, error: { code, message } };
          }
        })()
        """;

    public DiagnosticSnapshot Snapshot => new(
        Version,
        State,
        package?.PackageFullName,
        package?.PackageFamilyName,
        package?.AppUserModelId,
        activationProcessId,
        endpoint,
        scripts,
        GetSignatureStatus(),
        lastError,
        startedAt,
        lastInjectionAt);

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        using var startup = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, lifetime.Token);
        await StartManagedAsync(null, startup.Token).ConfigureAwait(false);
    }

    private async Task<bool> StartManagedAsync(CdpEndpointIdentity? adopted, CancellationToken cancellationToken, bool onlyIfClosed = false)
    {
        await operation.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            SetState(LoaderState.Starting, null);
            package = discoverPackage();
            if (adopted is null)
            {
                var existing = ProcessIdentity.FindApplicationProcesses(package);
                if (existing.BlockingCount > 0)
                {
                    if (onlyIfClosed)
                    {
                        // The updater won the launch race. Resume watching its existing endpoint.
                        SetState(LoaderState.WaitingForCodexExit, ManagedCodexUpdateRecoveryPolicy.CloseCodexMessage);
                        return false;
                    }
                    logger.Info("codex-unmanaged-detected", new { packageProcessCount = existing.FamilyCount, applicationProcessCount = existing.ProcessIds.Count, existing.UnresolvedCount, installedVersion = package.Version.ToString() });
                    RequestUnmanagedClose(existing);
                    await ManagedCodexUpdateRecoveryPolicy.WaitForStartupExitAsync(
                        token => WaitForApplicationExitAsync(package, ManagedCodexUpdateRecoveryPolicy.UnmanagedCloseTimeout, token),
                        () => SetState(LoaderState.WaitingForCodexExit, ManagedCodexUpdateRecoveryPolicy.CloseCodexMessage),
                        cancellationToken).ConfigureAwait(false);
                    cancellationToken.ThrowIfCancellationRequested();
                    package = discoverPackage();
                    SetState(LoaderState.Starting, null);
                    logger.Info("codex-unmanaged-closed");
                }
                else if (existing.FamilyCount > 0)
                    logger.Info("codex-background-processes-ignored", new { packageProcessCount = existing.FamilyCount });
            }

            var settingsHost = Path.Combine(AppContext.BaseDirectory, "bundled", "settings-host.mjs");
            var bundledExample = Path.Combine(AppContext.BaseDirectory, "bundled", "example-ui-plugin");
            registry = new ScriptRegistry(paths, settingsHost, UserSkillRoot(), DirectoryJunction.Create);
            await registry.InitializeAsync(cancellationToken).ConfigureAwait(false);
            await registry.EnsureBundledScriptAsync(bundledExample, cancellationToken).ConfigureAwait(false);
            await InitializePluginUpdateManagerAsync(cancellationToken).ConfigureAwait(false);

            var port = adopted?.Port ?? AllocateLoopbackPort();
            client = new CdpClient(port);
            activationProcessId = adopted?.OwnerPid ?? ApplicationActivator.Activate(package,
            [
                "--remote-debugging-address=127.0.0.1",
                $"--remote-debugging-port={port}",
                $"--remote-allow-origins=http://127.0.0.1:{port}",
            ]);
            logger.Info("codex-activated", new { package.PackageFullName, package.AppUserModelId, activationProcessId, port });

            var targets = await WaitForTargetsAsync(client, TimeSpan.FromSeconds(120), cancellationToken).ConfigureAwait(false);
            var listeners = TcpOwnerLookup.GetIPv4LoopbackListeners(port);
            if (listeners.Count != 1)
            {
                throw new InvalidOperationException("Managed CDP port does not have exactly one loopback listener.");
            }

            var owner = listeners[0];
            if (adopted is not null && owner.ProcessId != adopted.OwnerPid)
                throw new InvalidOperationException("Relaunched Codex listener identity changed before injection.");
            var ownerFamily = ProcessIdentity.TryGetPackageFamilyName(owner.ProcessId);
            if (!string.Equals(ownerFamily, package.PackageFamilyName, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("CDP listener owner does not belong to the managed Codex package.");
            }

            endpoint = new CdpEndpointIdentity(owner.Address, owner.Port, owner.ProcessId, ownerFamily!, targets[0].Url);
            await EnsureRestartRegistrationAsync(cancellationToken).ConfigureAwait(false);
            injector = new CdpInjector(client, projectColors);
            transport = new LoopbackTransportHost([port]);
            pageCompanions = new PageCompanionHost(client);
            var initialPlan = await registry.BuildPlanAsync(force: false, cancellationToken).ConfigureAwait(false);
            await transport.SetAuthorizedPluginsAsync(initialPlan.Scripts, cancellationToken).ConfigureAwait(false);
            await pageCompanions.SetAuthorizedPluginsAsync(initialPlan.Scripts, cancellationToken).ConfigureAwait(false);
            bridge = new LoaderHostBridge(client, DispatchBridgeAsync, transport);
            await bridge.SyncAsync(targets, cancellationToken).ConfigureAwait(false);
            await InjectAsync(targets, forceIds: null, cancellationToken).ConfigureAwait(false);
            StartMonitor();
            var startupPluginUpdateManager = pluginUpdateManager;
            if (State == LoaderState.Healthy && startupPluginUpdateManager is not null)
            {
                _ = Task.Run(async () =>
                {
                    try { await startupPluginUpdateManager.StartAfterHealthyAsync(lifetime.Token).ConfigureAwait(false); }
                    catch (Exception exception) { HandlePluginUpdateFailure("plugin-update-startup-scan-failed", null, exception); }
                });
            }
            return true;
        }
        catch (Exception exception)
        {
            try { await DisposeBridgeAndTransportAsync().ConfigureAwait(false); } catch (Exception cleanup) { logger.Error("startup-transport-cleanup-failed", cleanup); }
            logger.Error("startup-failed", exception);
            SetState(LoaderState.Faulted, exception.Message);
            throw;
        }
        finally
        {
            operation.Release();
        }
    }

    public async Task AdoptAsync(UpdateTransaction transaction, CancellationToken cancellationToken)
    {
        await operation.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            SetState(LoaderState.Starting, null);
            package = discoverPackage();
            if (!string.Equals(package.PackageFamilyName, transaction.Endpoint.OwnerPackageFamilyName, StringComparison.OrdinalIgnoreCase) ||
                !CodexRendererUrl.IsAllowed(transaction.Endpoint.TargetUrl) || !IPAddress.TryParse(transaction.Endpoint.Address, out var endpointAddress) || !IPAddress.IsLoopback(endpointAddress))
            {
                throw new InvalidOperationException("Handoff endpoint identity does not match the installed Codex package.");
            }

            var settingsHost = Path.Combine(AppContext.BaseDirectory, "bundled", "settings-host.mjs");
            var bundledExample = Path.Combine(AppContext.BaseDirectory, "bundled", "example-ui-plugin");
            registry = new ScriptRegistry(paths, settingsHost, UserSkillRoot(), DirectoryJunction.Create);
            await registry.InitializeAsync(cancellationToken).ConfigureAwait(false);
            await registry.EnsureBundledScriptAsync(bundledExample, cancellationToken).ConfigureAwait(false);
            await InitializePluginUpdateManagerAsync(cancellationToken).ConfigureAwait(false);

            client = new CdpClient(transaction.Endpoint.Port);
            var targets = await WaitForTargetsAsync(client, TimeSpan.FromSeconds(10), cancellationToken).ConfigureAwait(false);
            var listeners = TcpOwnerLookup.GetIPv4LoopbackListeners(transaction.Endpoint.Port);
            if (listeners.Count != 1 || listeners[0].ProcessId != transaction.Endpoint.OwnerPid ||
                !string.Equals(ProcessIdentity.TryGetPackageFamilyName(listeners[0].ProcessId), package.PackageFamilyName, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("Handoff CDP listener ownership changed before adoption.");
            }

            endpoint = transaction.Endpoint;
            activationProcessId = transaction.ActivationProcessId;
            await EnsureRestartRegistrationAsync(cancellationToken).ConfigureAwait(false);
            injector = new CdpInjector(client, projectColors);
            transport = new LoopbackTransportHost([transaction.Endpoint.Port]);
            pageCompanions = new PageCompanionHost(client);
            var initialPlan = await registry.BuildPlanAsync(force: false, cancellationToken).ConfigureAwait(false);
            await transport.SetAuthorizedPluginsAsync(initialPlan.Scripts, cancellationToken).ConfigureAwait(false);
            await pageCompanions.SetAuthorizedPluginsAsync(initialPlan.Scripts, cancellationToken).ConfigureAwait(false);
            bridge = new LoaderHostBridge(client, DispatchBridgeAsync, transport);
            await bridge.SyncAsync(targets, cancellationToken).ConfigureAwait(false);
            var forceIds = (await registry.BuildPlanAsync(force: true, cancellationToken).ConfigureAwait(false)).Scripts
                .Select(script => script.Id).ToHashSet(StringComparer.Ordinal);
            await InjectAsync(targets, forceIds, cancellationToken).ConfigureAwait(false);
            logger.Info("managed-codex-adopted", new { transaction.Id, endpoint.Port, endpoint.OwnerPid, targetCount = targets.Count });
            var adoptedPluginUpdateManager = pluginUpdateManager;
            if (State == LoaderState.Healthy && adoptedPluginUpdateManager is not null)
            {
                _ = Task.Run(async () =>
                {
                    try { await adoptedPluginUpdateManager.StartAfterHealthyAsync(lifetime.Token).ConfigureAwait(false); }
                    catch (Exception exception) { HandlePluginUpdateFailure("plugin-update-startup-scan-failed", null, exception); }
                });
            }
        }
        catch (Exception exception)
        {
            try { await DisposeBridgeAndTransportAsync().ConfigureAwait(false); } catch (Exception cleanup) { logger.Error("handoff-transport-cleanup-failed", cleanup); }
            logger.Error("handoff-adoption-failed", exception);
            SetState(LoaderState.Faulted, exception.Message);
            throw;
        }
        finally
        {
            operation.Release();
        }
    }

    public async Task SuspendForHandoffAsync()
    {
        await StopMonitorAsync().ConfigureAwait(false);
        await operation.WaitAsync().ConfigureAwait(false);
        try
        {
            if (client is null || injector is null) throw new InvalidOperationException("Managed runtime is not ready for handoff suspension.");
            var targets = await client.GetCodexTargetsAsync(CancellationToken.None).ConfigureAwait(false);
            if (transport is not null)
            {
                // The candidate must own the only active transport registration
                // after adoption; disable the old host before releasing the
                // single-instance lock so no stale future renderer executes it.
                await transport.SetAuthorizedPluginsAsync(Array.Empty<ScriptDescriptor>(), CancellationToken.None).ConfigureAwait(false);
            }
            if (pageCompanions is not null) await pageCompanions.SetAuthorizedPluginsAsync(Array.Empty<ScriptDescriptor>(), CancellationToken.None).ConfigureAwait(false);
            await injector.RemoveFutureRegistrationsAsync(targets, CancellationToken.None).ConfigureAwait(false);
        }
        finally
        {
            operation.Release();
        }
    }

    public void CommitHandoff() => StartMonitor();

    public async Task RestoreAfterHandoffFailureAsync(CancellationToken cancellationToken)
    {
        await operation.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (client is null || registry is null || injector is null || bridge is null)
            {
                throw new InvalidOperationException("Managed runtime is not ready for handoff recovery.");
            }

            var targets = await client.GetCodexTargetsAsync(cancellationToken).ConfigureAwait(false);
            if (targets.Count == 0) throw new InvalidOperationException("No renderer target is available for handoff recovery.");
            var plan = await registry.BuildPlanAsync(force: true, cancellationToken).ConfigureAwait(false);
            if (transport is not null) await transport.SetAuthorizedPluginsAsync(plan.Scripts, cancellationToken).ConfigureAwait(false);
            if (pageCompanions is not null) await pageCompanions.SetAuthorizedPluginsAsync(plan.Scripts, cancellationToken).ConfigureAwait(false);
            await bridge.ReconnectAsync(targets, cancellationToken).ConfigureAwait(false);
            scripts = await injector.InjectAsync(plan.Source, plan.Scripts, targets, cancellationToken).ConfigureAwait(false);
            injectedDescriptors = plan.Scripts;
            lastTargetCount = targets.Count;
            lastInjectionAt = DateTimeOffset.UtcNow;
            var failed = scripts.Count(script => script.LifecycleResult != "running");
            SetState(failed == 0 ? LoaderState.Healthy : LoaderState.Degraded, failed == 0 ? null : $"{failed} renderer scripts failed to recover.");
            StartMonitor();
            logger.Info("handoff-recovered", new { targetCount = targets.Count, failed });
        }
        finally
        {
            operation.Release();
        }
    }

    public async Task ReloadAsync(CancellationToken cancellationToken)
    {
        await ReloadAsync(null, cancellationToken).ConfigureAwait(false);
    }

    public async Task ReloadAsync(IReadOnlySet<string>? forceIds, CancellationToken cancellationToken)
    {
        if (registry is not null) await registry.ReconcileSkillEntriesAsync(cancellationToken).ConfigureAwait(false);
        await operation.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            activeHostCommand?.Cancel();
            if (client is null || registry is null || injector is null || bridge is null)
            {
                throw new InvalidOperationException("Managed runtime is not ready.");
            }

            SetState(LoaderState.Reloading, null);
            var targets = await client.GetCodexTargetsAsync(cancellationToken).ConfigureAwait(false);
            if (targets.Count == 0)
            {
                throw new InvalidOperationException("No exact Codex renderer target is available.");
            }

            var authorizationPlan = await registry.BuildPlanAsync(force: false, cancellationToken).ConfigureAwait(false);
            if (transport is not null) await transport.SetAuthorizedPluginsAsync(authorizationPlan.Scripts, cancellationToken).ConfigureAwait(false);
            if (pageCompanions is not null) await pageCompanions.SetAuthorizedPluginsAsync(authorizationPlan.Scripts, cancellationToken).ConfigureAwait(false);
            await bridge.SyncAsync(targets, cancellationToken).ConfigureAwait(false);
            await InjectAsync(targets, forceIds, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception exception)
        {
            logger.Error("reload-failed", exception);
            SetState(LoaderState.Degraded, exception.Message);
            throw;
        }
        finally
        {
            operation.Release();
        }
    }

    public async Task RestartAsync(CancellationToken cancellationToken)
    {
        await StopMonitorAsync().ConfigureAwait(false);
        var closed = await CloseManagedCodexAsync(cancellationToken).ConfigureAwait(false);
        if (!closed)
        {
            StartMonitor();
            throw new InvalidOperationException("Codex could not be closed for restart.");
        }

        await ResetManagedRuntimeAsync(cancellationToken).ConfigureAwait(false);
        await StartAsync(cancellationToken).ConfigureAwait(false);
        logger.Info("codex-restarted", new { activationProcessId, targetCount = lastTargetCount });
    }

    public async Task<bool> RecoverAfterUpdateAsync(CancellationToken cancellationToken)
    {
        using var recovery = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, lifetime.Token);
        cancellationToken = recovery.Token;
        await StopMonitorAsync().ConfigureAwait(false);
        var managedEndpoint = endpoint;
        var previousPackage = package;
        var startedAt = DateTimeOffset.UtcNow;
        var deadline = startedAt + ManagedCodexLifecyclePolicy.PackageUnregisteredGracePeriod;
        var delayedReported = false;
        DateTimeOffset? closeRequestedAt = null;
        UpdatedDesktopExit? trayExit = null;
        var closeBlockedReported = false;
        while (!cancellationToken.IsCancellationRequested)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var now = DateTimeOffset.UtcNow;
            if (!delayedReported && now >= deadline)
            {
                delayedReported = true;
                logger.Warn("codex-update-reconnect-delayed");
            }

            CodexPackageIdentity installed;
            try { installed = discoverPackage(); }
            catch (Exception exception) when (exception is InvalidOperationException or System.ComponentModel.Win32Exception)
            {
                await Task.Delay(MonitorInterval, cancellationToken).ConfigureAwait(false);
                continue;
            }
            var processes = ProcessIdentity.FindApplicationProcesses(installed);
            // Fast path: the updated app kept the endpoint inherited from this managed launch.
            var inheritedEndpointAlive = false;
            if (managedEndpoint is not null)
            {
                var owners = TcpOwnerLookup.GetIPv4LoopbackListeners(managedEndpoint.Port);
                inheritedEndpointAlive = owners.Count == 1 && processes.ProcessIds.Contains(owners[0].ProcessId) &&
                    string.Equals(ProcessIdentity.TryGetPackageFamilyName(owners[0].ProcessId), installed.PackageFamilyName, StringComparison.OrdinalIgnoreCase);
                if (inheritedEndpointAlive && owners[0].ProcessId != managedEndpoint.OwnerPid)
                {
                    using var probe = new CdpClient(managedEndpoint.Port);
                    IReadOnlyList<CdpTarget> targets;
                    try { targets = await probe.GetCodexTargetsAsync(cancellationToken).ConfigureAwait(false); }
                    catch (Exception exception) when (IsTransientConnectionFailure(exception) && !cancellationToken.IsCancellationRequested)
                    {
                        await Task.Delay(MonitorInterval, cancellationToken).ConfigureAwait(false);
                        continue;
                    }
                    if (targets.Count > 0)
                    {
                        var adopted = new CdpEndpointIdentity(owners[0].Address, managedEndpoint.Port, owners[0].ProcessId, installed.PackageFamilyName, targets[0].Url);
                        await ResetManagedRuntimeAsync(cancellationToken).ConfigureAwait(false);
                        await StartManagedAsync(adopted, cancellationToken).ConfigureAwait(false);
                        logger.Info("codex-update-reconnected", new { adopted.Port, adopted.OwnerPid });
                        return true;
                    }
                }
            }

            var elapsed = DateTimeOffset.UtcNow - startedAt;
            var upgraded = previousPackage is not null && IsPackageUpgrade(previousPackage, installed);
            if (!inheritedEndpointAlive && ManagedCodexUpdateRecoveryPolicy.ShouldTakeOver(elapsed, processes.BlockingCount, closeRequestedAt.HasValue))
            {
                closeRequestedAt = now;
                logger.Info("codex-update-takeover-started", new
                {
                    installedVersion = installed.Version.ToString(),
                    packageProcessCount = processes.FamilyCount,
                    applicationProcessCount = processes.ProcessIds.Count,
                    processes.UnresolvedCount,
                    elapsedSeconds = elapsed.TotalSeconds,
                });
                SetState(LoaderState.Degraded, ManagedCodexUpdateRecoveryPolicy.RestartingMessage);
                if (upgraded) trayExit = new UpdatedDesktopExit(processes);
                RequestUnmanagedClose(processes);
            }
            else if (!inheritedEndpointAlive && ManagedCodexUpdateRecoveryPolicy.ShouldRelaunch(elapsed, processes.BlockingCount,
                closeRequestedAt.HasValue, upgraded))
            {
                if (await WaitForApplicationExitAsync(installed, TimeSpan.FromSeconds(2), cancellationToken).ConfigureAwait(false))
                {
                    await ResetManagedRuntimeAsync(cancellationToken).ConfigureAwait(false);
                    if (await StartManagedAsync(null, cancellationToken, onlyIfClosed: true).ConfigureAwait(false))
                    {
                        logger.Info("codex-update-relaunched", new { package = package?.PackageFullName, activationProcessId });
                        return true;
                    }
                }
            }
            else if (!inheritedEndpointAlive && upgraded && closeRequestedAt is { } closedAt &&
                trayExit?.TryRequest(now - closedAt, processes) is int result)
            {
                logger.Info("codex-update-desktop-exit-requested", new { result });
            }
            else if (!closeBlockedReported && closeRequestedAt is { } requested && processes.BlockingCount > 0 &&
                now - requested >= ManagedCodexUpdateRecoveryPolicy.UnmanagedCloseTimeout)
            {
                closeBlockedReported = true;
                logger.Warn("codex-update-takeover-blocked", new { packageProcessCount = processes.FamilyCount, applicationProcessCount = processes.ProcessIds.Count, processes.UnresolvedCount });
                SetState(LoaderState.WaitingForCodexExit, ManagedCodexUpdateRecoveryPolicy.CloseCodexMessage);
            }
            else if (closeRequestedAt is null && processes.BlockingCount == 0 && elapsed >= ManagedCodexLifecyclePolicy.PackageUnregisteredGracePeriod)
            {
                // Without a confirmed upgrade or takeover this can be an ordinary close.
                logger.Info("codex-update-recovery-abandoned", new { installedVersion = installed.Version.ToString() });
                ManagedCodexExited?.Invoke(ManagedCodexExitReason.Closed);
                return false;
            }

            await Task.Delay(MonitorInterval, cancellationToken).ConfigureAwait(false);
        }
        return false;
    }

    /// <summary>
    /// Asks the updated, unmanaged app to close through its normal window close
    /// path. The app receives WM_CLOSE and is never terminated.
    /// </summary>
    private void RequestUnmanagedClose(PackageApplicationProcesses processes)
    {
        var windowCount = ProcessWindowCloser.RequestClose(processes.ProcessIds);
        logger.Info(windowCount == 0 ? "codex-unmanaged-no-window" : "codex-unmanaged-close-requested",
            new { packageProcessCount = processes.FamilyCount, applicationProcessCount = processes.ProcessIds.Count, processes.UnresolvedCount, windowCount });
    }

    private async Task EnsureRestartRegistrationAsync(CancellationToken cancellationToken)
    {
        try
        {
            var managed = endpoint ?? throw new InvalidOperationException("Managed endpoint is unavailable.");
            void VerifyOwner()
            {
                var owners = TcpOwnerLookup.GetIPv4LoopbackListeners(managed.Port);
                if (!CodexRendererUrl.IsAllowed(managed.TargetUrl) || owners.Count != 1 || owners[0].ProcessId != managed.OwnerPid ||
                    !string.Equals(ProcessIdentity.TryGetPackageFamilyName(managed.OwnerPid), managed.OwnerPackageFamilyName, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("Managed Codex listener ownership changed.");
            }
            VerifyOwner();
            var settings = await Task.Run(() => RestartRegistration.Ensure(managed.OwnerPid, managed.Port,
                Path.Combine(AppContext.BaseDirectory, RestartRegistration.LibraryName)), cancellationToken).ConfigureAwait(false);
            VerifyOwner();
            restartRegistrationError = null;
            logger.Info("codex-restart-registration-verified", new { managed.OwnerPid, managed.Port, settings.Flags });
        }
        catch (Exception exception) when (!cancellationToken.IsCancellationRequested)
        {
            restartRegistrationError = "Codex restart parameters could not be verified: " + JsonlLogger.Redact(exception.Message);
            logger.Warn("codex-restart-registration-failed", new { message = restartRegistrationError });

        }
    }

    private async Task ResetManagedRuntimeAsync(CancellationToken cancellationToken)
    {
        await operation.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await DisposeBridgeAndTransportAsync().ConfigureAwait(false);
            if (pluginUpdateManager is not null)
            {
                await pluginUpdateManager.DisposeAsync().ConfigureAwait(false);
            }

            client?.Dispose();
            bridge = null;
            pluginUpdateManager = null;
            injector = null;
            client = null;
            registry = null;
            package = null;
            endpoint = null;
            scripts = [];
            injectedDescriptors = null;
            activationProcessId = null;
            lastTargetCount = 0;
            lastInjectionAt = null;
        }
        finally
        {
            operation.Release();
        }

    }

    public void FocusCodex()
    {
        if (package is null)
        {
            return;
        }

        _ = ApplicationActivator.Activate(package, []);
    }

    public async Task CloseForInstallerAsync(CancellationToken cancellationToken)
    {
        await StopMonitorAsync().ConfigureAwait(false);
        var closed = false;
        try
        {
            closed = await CloseManagedCodexAsync(cancellationToken, force: false).ConfigureAwait(false);
            if (!closed) throw new InvalidOperationException("Codex is still running. Close it before installing the update.");
        }
        finally
        {
            if (!closed)
            {
                try { await ReloadAsync(CancellationToken.None).ConfigureAwait(false); }
                finally { StartMonitor(); }
            }
        }
    }

    public async Task<bool> CloseManagedCodexAsync(CancellationToken cancellationToken, bool force = true)
    {
        await operation.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            activeHostCommand?.Cancel();
            if (client is null || injector is null || package is null)
            {
                return true;
            }

            SetState(LoaderState.Stopping, null);
            IReadOnlyList<CdpTarget> targets = [];
            try
            {
                targets = await client.GetCodexTargetsAsync(cancellationToken).ConfigureAwait(false);
                await injector.StopAllAsync(targets, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception exception) when (exception is HttpRequestException or WebSocketException or InvalidOperationException)
            {
                logger.Warn("renderer-cleanup-incomplete", new { message = JsonlLogger.Redact(exception.Message) });
            }

            try
            {
                var browserEndpoint = await client.GetBrowserEndpointAsync(cancellationToken).ConfigureAwait(false);
                await using var browser = await CdpSession.ConnectAsync(browserEndpoint, cancellationToken).ConfigureAwait(false);
                try
                {
                    await browser.SendAsync("Browser.close", cancellationToken: cancellationToken).ConfigureAwait(false);
                }
                catch (Exception exception) when (exception is IOException or WebSocketException or OperationCanceledException)
                {
                }
            }
            catch (Exception exception) when (exception is HttpRequestException or WebSocketException or InvalidOperationException)
            {
                logger.Warn("browser-close-failed", new { message = JsonlLogger.Redact(exception.Message) });
            }

            var packageFamilyName = package.PackageFamilyName;
            if (await WaitForApplicationExitAsync(package, force ? GracefulRestartShutdownTimeout : TimeSpan.FromSeconds(20), cancellationToken).ConfigureAwait(false))
            {
                return true;
            }

            if (!force) return false;

            var gracefulRemaining = ProcessIdentity.FindProcessesByPackageFamily(packageFamilyName);
            logger.Warn("codex-graceful-close-incomplete", new { remainingProcessCount = gracefulRemaining.Count });
            var terminated = new HashSet<int>();
            var failureCodes = new Dictionary<int, int>();
            var deadline = DateTimeOffset.UtcNow + ForcedRestartShutdownTimeout;
            DateTimeOffset? emptySince = null;
            while (DateTimeOffset.UtcNow < deadline)
            {
                var remaining = ProcessIdentity.FindProcessesByPackageFamily(packageFamilyName);
                if (remaining.Count == 0)
                {
                    emptySince ??= DateTimeOffset.UtcNow;
                    if (DateTimeOffset.UtcNow - emptySince >= StablePackageExitWindow)
                    {
                        logger.Info("codex-force-closed", new { terminatedProcessCount = terminated.Count, failureCount = failureCodes.Count });
                        return true;
                    }
                }
                else
                {
                    emptySince = null;
                    var result = ProcessIdentity.TerminateProcessesByPackageFamily(packageFamilyName);
                    terminated.UnionWith(result.TerminatedProcessIds);
                    foreach (var failure in result.FailureCodes)
                    {
                        failureCodes[failure.Key] = failure.Value;
                    }
                }

                await Task.Delay(PackageExitPollInterval, cancellationToken).ConfigureAwait(false);
            }

            var finalRemaining = ProcessIdentity.FindProcessesByPackageFamily(packageFamilyName);
            logger.Warn("codex-force-close-incomplete", new
            {
                terminatedProcessCount = terminated.Count,
                remainingProcessCount = finalRemaining.Count,
                failureCodes = failureCodes.Values.Distinct().Order().ToArray(),
            });
            SetState(LoaderState.Degraded, "Codex package processes could not be stopped for a managed restart.");
            return false;
        }
        finally
        {
            operation.Release();
        }
    }

    private static async Task<bool> WaitForApplicationExitAsync(
        CodexPackageIdentity package,
        TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        var deadline = DateTimeOffset.UtcNow + timeout;
        DateTimeOffset? emptySince = null;
        while (DateTimeOffset.UtcNow < deadline)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (ProcessIdentity.FindApplicationProcesses(package).BlockingCount == 0)
            {
                emptySince ??= DateTimeOffset.UtcNow;
                if (DateTimeOffset.UtcNow - emptySince >= StablePackageExitWindow)
                {
                    return true;
                }
            }
            else
            {
                emptySince = null;
            }

            await Task.Delay(PackageExitPollInterval, cancellationToken).ConfigureAwait(false);
        }

        return false;
    }

    private async Task InjectAsync(IReadOnlyList<CdpTarget> targets, IReadOnlySet<string>? forceIds, CancellationToken cancellationToken)
    {
        var plan = await registry!.BuildPlanAsync(forceIds, cancellationToken).ConfigureAwait(false);
        scripts = await injector!.InjectAsync(plan.Source, plan.Scripts, targets, cancellationToken).ConfigureAwait(false);
        injectedDescriptors = plan.Scripts;
        lastTargetCount = targets.Count;
        lastInjectionAt = DateTimeOffset.UtcNow;
        var failed = scripts.Count(script => script.LifecycleResult != "running");
        SetState(failed == 0 ? LoaderState.Healthy : LoaderState.Degraded, failed == 0 ? null : $"{failed} renderer scripts failed to start.");
        logger.Info("scripts-injected", new { targetCount = targets.Count, scriptCount = plan.Scripts.Count, failed, plan.SafeMode });
    }

    private async Task SyncRendererRuntimeAsync(IReadOnlyList<CdpTarget> targets, CancellationToken cancellationToken)
    {
        if (bridge is null || injector is null || registry is null || injectedDescriptors is null) return;
        var actual = new List<ScriptLoadResult>();
        foreach (var target in targets)
        {
            var state = await bridge.ReadRuntimeAsync(target, injectedDescriptors, cancellationToken).ConfigureAwait(false);
            if (!state.Complete)
            {
                var missing = state.Scripts.Where(script => script.LifecycleResult == "missing")
                    .Select(script => script.Id).ToHashSet(StringComparer.Ordinal);
                var plan = await registry.BuildPlanAsync(missing, cancellationToken).ConfigureAwait(false);
                await injector.InjectAsync(plan.Source, plan.Scripts, [target], cancellationToken).ConfigureAwait(false);
                injectedDescriptors = plan.Scripts;
                lastInjectionAt = DateTimeOffset.UtcNow;
                state = await bridge.ReadRuntimeAsync(target, injectedDescriptors, cancellationToken).ConfigureAwait(false);
                logger.Info("renderer-runtime-restored", new
                {
                    targetId = target.Id,
                    renderer = CodexRendererUrl.Classify(target.Url).ToString(),
                    complete = state.Complete,
                });
                if (!state.Complete) throw new InvalidOperationException("Renderer runtime did not initialize after repair.");
            }
            actual.AddRange(state.Scripts);
        }
        var changed = lastTargetCount != targets.Count || !scripts.SequenceEqual(actual);
        lastTargetCount = targets.Count;
        scripts = actual;
        if (changed)
        {
            var failed = scripts.Count(script => script.LifecycleResult != "running");
            SetState(failed == 0 ? LoaderState.Healthy : LoaderState.Degraded, failed == 0 ? null : $"{failed} plugin instances are not running.");
        }
    }

    private async Task<object> DispatchBridgeAsync(string command, JsonElement payload, CancellationToken cancellationToken)
    {
        if (registry is null)
        {
            throw new InvalidOperationException("Managed runtime is not ready.");
        }

        if (command == "save_project_colors")
        {
            await projectColors.SaveAsync(payload, cancellationToken).ConfigureAwait(false);
            return new { saved = true };
        }

        if (command is "reload_scripts" or "reload_plugins")
        {
            var ids = command == "reload_plugins" ? ReadIds(payload) : null;
            return await ReloadPluginsAsync(ids, cancellationToken).ConfigureAwait(false);
        }

        if (command == "page_companion_probe")
        {
            var pluginId = RequiredPayloadText(payload, "pluginId", 128);
            return await (pageCompanions ?? throw new InvalidOperationException("Page companion host is unavailable.")).ProbeAsync(pluginId, cancellationToken).ConfigureAwait(false);
        }

        if (command == "page_companion_bind")
        {
            var pluginId = RequiredPayloadText(payload, "pluginId", 128);
            return await (pageCompanions ?? throw new InvalidOperationException("Page companion host is unavailable.")).BindAsync(pluginId, cancellationToken).ConfigureAwait(false);
        }

        if (command == "page_companion_invoke")
        {
            var pluginId = RequiredPayloadText(payload, "pluginId", 128);
            var companionOperation = RequiredPayloadText(payload, "operation", 64);
            var companionPayload = payload.TryGetProperty("payload", out var supplied) && supplied.ValueKind == JsonValueKind.Object
                ? supplied.Clone()
                : JsonSerializer.SerializeToElement(new { });
            return await (pageCompanions ?? throw new InvalidOperationException("Page companion host is unavailable.")).InvokeAsync(pluginId, companionOperation, companionPayload, cancellationToken).ConfigureAwait(false);
        }

        if (command == "page_companion_unbind")
        {
            var pluginId = RequiredPayloadText(payload, "pluginId", 128);
            return await (pageCompanions ?? throw new InvalidOperationException("Page companion host is unavailable.")).UnbindAsync(pluginId, cancellationToken).ConfigureAwait(false);
        }

        if (command == "list_plugins")
        {
            var plugins = await registry.ListPluginsAsync(RuntimeById(), cancellationToken).ConfigureAwait(false);
            return plugins.Select(plugin => plugin with { Update = pluginUpdateManager?.SnapshotFor(plugin.Id) }).ToArray();
        }

        if (command == "set_plugin_enabled")
        {
            var id = RequiredPayloadText(payload, "id", 128);
            var enabled = RequiredPayloadBoolean(payload, "enabled");
            await registry.SetEnabledAsync(id, enabled, cancellationToken).ConfigureAwait(false);
            await ReloadAsync(new HashSet<string>(StringComparer.Ordinal), cancellationToken).ConfigureAwait(false);
            return (await registry.ListPluginsAsync(RuntimeById(), cancellationToken).ConfigureAwait(false)).Single(plugin => plugin.Id == id);
        }

        if (command is "pick_plugin_folder" or "pick_plugin_archive")
        {
            var picker = PackagePickerAsync ?? throw new InvalidOperationException("Plugin package picker is unavailable.");
            var archive = command == "pick_plugin_archive";
            var source = await picker(archive, cancellationToken).ConfigureAwait(false);
            return source is null
                ? new { cancelled = true }
                : await registry.StagePackageAsync(source, archive, cancellationToken).ConfigureAwait(false);
        }

        if (command == "preview_plugin_github")
        {
            var url = RequiredPayloadText(payload, "url", 2048);
            var asset = payload.TryGetProperty("asset", out _) ? RequiredPayloadText(payload, "asset", 164) : null;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, lifetime.Token);
            return await new GitHubPluginInstaller(paths, registry, new CurlUpdateTransport()).PreviewAsync(url, asset, timeout.Token).ConfigureAwait(false);
        }

        if (command == "install_plugin")
        {
            var token = RequiredPayloadText(payload, "token", 64);
            var enabled = RequiredPayloadBoolean(payload, "enabled");
            var plugin = await registry.InstallPendingAsync(token, enabled, cancellationToken, ReloadAndVerifyPluginAsync).ConfigureAwait(false);
            if (pluginUpdateManager is not null)
            {
                try { await pluginUpdateManager.RecordInstallationAsync(plugin.Id, CancellationToken.None).ConfigureAwait(false); }
                catch (Exception exception) { logger.Warn("plugin-install-update-state-failed", new { pluginId = plugin.Id, message = JsonlLogger.Redact(exception.Message) }); }
            }
            return plugin;
        }

        if (command == "cancel_plugin_install")
        {
            await registry.CancelPendingPackageAsync(RequiredPayloadText(payload, "token", 64), cancellationToken).ConfigureAwait(false);
            return new { cancelled = true };
        }

        if (command == "remove_plugin")
        {
            var record = await registry.QuarantineAsync(RequiredPayloadText(payload, "id", 128), cancellationToken).ConfigureAwait(false);
            await ReloadAsync(new HashSet<string>(StringComparer.Ordinal), cancellationToken).ConfigureAwait(false);
            return record;
        }

        if (command == "list_quarantined")
        {
            return await registry.ListQuarantinedAsync(cancellationToken).ConfigureAwait(false);
        }

        if (command == "restore_plugin")
        {
            var record = await registry.RestoreQuarantinedAsync(RequiredPayloadText(payload, "key", 128), cancellationToken).ConfigureAwait(false);
            await ReloadAsync(new HashSet<string>(StringComparer.Ordinal), cancellationToken).ConfigureAwait(false);
            return record;
        }

        if (command == "restart_codex")
        {
            _ = Task.Run(async () =>
            {
                await Task.Delay(250).ConfigureAwait(false);
                try { await RestartAsync(CancellationToken.None).ConfigureAwait(false); }
                catch (Exception exception) { logger.Error("restart-failed", exception); }
            });
            return new { accepted = true };
        }

        if (command == "get_update_status")
        {
            return UpdateManager?.Snapshot ?? throw new InvalidOperationException("Update manager is unavailable.");
        }

        if (command == "set_auto_update")
        {
            return await (UpdateManager ?? throw new InvalidOperationException("Update manager is unavailable."))
                .SetAutoUpdateAsync(RequiredPayloadBoolean(payload, "enabled"), cancellationToken).ConfigureAwait(false);
        }

        if (command == "check_for_updates")
        {
            return await (UpdateManager ?? throw new InvalidOperationException("Update manager is unavailable."))
                .CheckForUpdatesAsync(cancellationToken).ConfigureAwait(false);
        }

        if (command == "start_update")
        {
            var manager = UpdateManager ?? throw new InvalidOperationException("Update manager is unavailable.");
            _ = Task.Run(async () =>
            {
                try { await manager.StartUpdateAsync(CancellationToken.None).ConfigureAwait(false); }
                catch (Exception exception) { logger.Error("background-update-failed", exception); }
            });
            return new { accepted = true };
        }

        if (command is "prepare_installer_update" or "install_prepared_update")
        {
            var manager = UpdateManager ?? throw new InvalidOperationException("Update manager is unavailable.");
            var version = RequiredPayloadText(payload, "version", 32);
            if (command == "install_prepared_update" && !RequiredPayloadBoolean(payload, "confirmed"))
                throw new InvalidDataException("Closing Codex requires explicit confirmation.");
            _ = Task.Run(async () =>
            {
                try
                {
                    if (command == "prepare_installer_update") await manager.PrepareInstallerAsync(version, CancellationToken.None).ConfigureAwait(false);
                    else
                    {
                        await Task.Delay(250).ConfigureAwait(false);
                        await manager.InstallPreparedAsync(version, true, CancellationToken.None).ConfigureAwait(false);
                    }
                }
                catch (Exception exception) { logger.Error("installer-update-failed", exception); }
            });
            return new { accepted = true };
        }

        if (command == "cancel_update")
        {
            return (UpdateManager ?? throw new InvalidOperationException("Update manager is unavailable.")).CancelDownload();
        }

        if (command == "check_plugin_updates")
        {
            return await (pluginUpdateManager ?? throw new InvalidOperationException("Plugin update manager is unavailable."))
                .CheckAsync(ReadIds(payload), cancellationToken).ConfigureAwait(false);
        }

        if (command == "set_plugin_auto_update")
        {
            return await (pluginUpdateManager ?? throw new InvalidOperationException("Plugin update manager is unavailable."))
                .SetAutomaticAsync(RequiredPayloadText(payload, "id", 128), RequiredPayloadBoolean(payload, "enabled"), cancellationToken).ConfigureAwait(false);
        }

        if (command == "start_plugin_update")
        {
            var manager = pluginUpdateManager ?? throw new InvalidOperationException("Plugin update manager is unavailable.");
            var id = RequiredPayloadText(payload, "id", 128);
            _ = Task.Run(async () =>
            {
                try { await manager.StartUpdateAsync(id, CancellationToken.None).ConfigureAwait(false); }
                catch (Exception exception) { HandlePluginUpdateFailure("background-plugin-update-failed", id, exception); }
            });
            return new { accepted = true };
        }

        if (command == "confirm_plugin_update")
        {
            var manager = pluginUpdateManager ?? throw new InvalidOperationException("Plugin update manager is unavailable.");
            var id = RequiredPayloadText(payload, "id", 128);
            var token = RequiredPayloadText(payload, "token", 64);
            _ = Task.Run(async () =>
            {
                try { await manager.ConfirmAsync(id, token, CancellationToken.None).ConfigureAwait(false); }
                catch (Exception exception) { HandlePluginUpdateFailure("confirmed-plugin-update-failed", id, exception); }
            });
            return new { accepted = true };
        }

        if (command == "cancel_plugin_update")
        {
            return (pluginUpdateManager ?? throw new InvalidOperationException("Plugin update manager is unavailable."))
                .Cancel(RequiredPayloadText(payload, "id", 128));
        }

        var snapshot = Snapshot;
        return new
        {
            loader = snapshot.State is LoaderState.Healthy or LoaderState.Degraded ? "healthy" : snapshot.State.ToString().ToLowerInvariant(),
            codex = snapshot.Cdp is null ? "stopped" : "healthy",
            cdp = snapshot.State.ToString().ToLowerInvariant(),
            safeMode = registry?.SafeMode ?? false,
            managedProcess = snapshot.ActivationProcessId.HasValue,
            targetCount = lastTargetCount,
            enabledScripts = snapshot.Scripts.Select(script => script.Id).Distinct().Count(),
            failedScripts = snapshot.Scripts.Where(script => script.LifecycleResult != "running").Select(script => script.Id).Distinct().Count(),
            configHealthy = !(registry?.SafeMode ?? false),
            startedAt = snapshot.StartedAt,
            lastInjectionAt = snapshot.LastInjectionAt,
            lastError = snapshot.LastError,
            scope = "renderer-plugins-only",
        };
    }

    private async Task<PluginOperationResult> ReloadPluginsAsync(IReadOnlySet<string>? requestedIds, CancellationToken cancellationToken)
    {
        var installed = await registry!.ListPluginsAsync(RuntimeById(), cancellationToken).ConfigureAwait(false);
        var requested = requestedIds is null || requestedIds.Count == 0
            ? installed.Where(plugin => plugin.Enabled && plugin.Status != "invalid").Select(plugin => plugin.Id).ToArray()
            : requestedIds.ToArray();
        var installedById = installed.ToDictionary(plugin => plugin.Id, StringComparer.Ordinal);
        foreach (var id in requested)
        {
            if (!installedById.TryGetValue(id, out var plugin)) throw new InvalidOperationException($"Unknown plugin: {id}.");
            if (!plugin.Enabled) throw new InvalidOperationException($"Plugin is disabled: {id}.");
            if (plugin.Status == "invalid") throw new InvalidOperationException($"Plugin package is invalid: {id}.");
        }

        await ReloadAsync(requested.ToHashSet(StringComparer.Ordinal), cancellationToken).ConfigureAwait(false);
        var resultById = RuntimeById();
        var succeeded = requested.Where(id => resultById.TryGetValue(id, out var item) && item.LifecycleResult == "running").ToArray();
        var failed = requested.Except(succeeded, StringComparer.Ordinal).ToArray();
        return new PluginOperationResult(
            "live",
            requested,
            requested.Length,
            lastTargetCount,
            succeeded,
            failed,
            lastInjectionAt);
    }

    private IReadOnlyDictionary<string, ScriptLoadResult> RuntimeById() => scripts
        .GroupBy(script => script.Id, StringComparer.Ordinal)
        .ToDictionary(group => group.Key, group => group.FirstOrDefault(item => item.LifecycleResult != "running") ?? group.Last(), StringComparer.Ordinal);

    private async Task ReloadAndVerifyPluginAsync(string id, CancellationToken cancellationToken)
    {
        var result = await ReloadPluginsAsync(new HashSet<string>(StringComparer.Ordinal) { id }, cancellationToken).ConfigureAwait(false);
        var lifecycle = scripts.Where(script => string.Equals(script.Id, id, StringComparison.Ordinal)).ToArray();
        if (result.Failed.Count > 0 || lifecycle.Length < Math.Max(1, lastTargetCount) || lifecycle.Any(script => script.LifecycleResult != "running" || script.ErrorCode is not null))
        {
            throw new InvalidOperationException($"Plugin lifecycle verification failed: {id}.");
        }
    }

    private async Task InitializePluginUpdateManagerAsync(CancellationToken cancellationToken)
    {
        if (registry is null) throw new InvalidOperationException("Plugin registry is unavailable.");
        if (pluginUpdateManager is not null) await pluginUpdateManager.DisposeAsync().ConfigureAwait(false);
        pluginUpdateManager = new PluginUpdateManager(paths, registry, logger, ReloadAndVerifyPluginAsync, () => endpoint is not null && lastTargetCount > 0);
        await pluginUpdateManager.InitializeAsync(cancellationToken).ConfigureAwait(false);
    }

    private void HandlePluginUpdateFailure(string eventName, string? pluginId, Exception exception)
    {
        if (exception is PluginUpdateRollbackException)
        {
            logger.Error(eventName, exception);
            SetState(LoaderState.Degraded, exception.Message);
            return;
        }
        logger.Warn(eventName, new { pluginId, message = JsonlLogger.Redact(exception.Message) });
    }

    private static IReadOnlySet<string>? ReadIds(JsonElement payload)
    {
        if (!payload.TryGetProperty("ids", out var ids) || ids.ValueKind == JsonValueKind.Null) return null;
        if (ids.ValueKind != JsonValueKind.Array || ids.GetArrayLength() > 64) throw new InvalidDataException("Plugin ids must be an array of at most 64 entries.");
        var result = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in ids.EnumerateArray())
        {
            var id = item.GetString();
            if (string.IsNullOrWhiteSpace(id) || id.Length > 128) throw new InvalidDataException("Plugin id is invalid.");
            result.Add(id);
        }

        return result;
    }

    private static string RequiredPayloadText(JsonElement payload, string name, int maxLength)
    {
        var value = payload.TryGetProperty(name, out var element) ? element.GetString() : null;
        if (string.IsNullOrWhiteSpace(value) || value.Length > maxLength || value.Any(char.IsControl)) throw new InvalidDataException($"Bridge payload {name} is invalid.");
        return value;
    }

    private static bool RequiredPayloadBoolean(JsonElement payload, string name)
    {
        if (!payload.TryGetProperty(name, out var element) || element.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) throw new InvalidDataException($"Bridge payload {name} is invalid.");
        return element.GetBoolean();
    }

    private void StartMonitor()
    {
        lifecycle.Reset();
        monitorLifetime?.Cancel();
        monitorLifetime?.Dispose();
        monitorLifetime = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
        monitorTask = Task.Run(() => MonitorAsync(monitorLifetime.Token));
    }

    private async Task StopMonitorAsync()
    {
        var cancellation = monitorLifetime;
        var task = monitorTask;
        monitorLifetime = null;
        monitorTask = null;
        cancellation?.Cancel();
        if (task is not null)
        {
            try { await task.ConfigureAwait(false); }
            catch (OperationCanceledException) { }
        }

        cancellation?.Dispose();
    }

    private async Task MonitorAsync(CancellationToken cancellationToken)
    {
        var connectionDegraded = false;
        var detachedReported = false;
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(MonitorInterval, cancellationToken).ConfigureAwait(false);
                var sample = await SampleLifecycleAsync(cancellationToken).ConfigureAwait(false);
                if (ManagedCodexLifecyclePolicy.IsGrace(sample.Decision))
                {
                    string? loggedGraceReason = null;
                    while (!cancellationToken.IsCancellationRequested && ManagedCodexLifecyclePolicy.IsGrace(sample.Decision))
                    {
                        if (!string.Equals(loggedGraceReason, sample.Decision.Reason, StringComparison.Ordinal))
                        {
                            loggedGraceReason = sample.Decision.Reason;
                            LogManagedCodexGrace(sample);
                        }

                        await Task.Delay(CloseGracePollInterval, cancellationToken).ConfigureAwait(false);
                        sample = await SampleLifecycleAsync(cancellationToken).ConfigureAwait(false);
                    }
                }
                monitorSamplingFailureReported = false;

                switch (sample.Decision.Action)
                {
                    case ManagedCodexLifecycleAction.ReportUpdate:
                        logger.Info("codex-package-update-detected", new
                        {
                            previousPackage = package?.PackageFullName,
                            previousVersion = package?.Version.ToString(),
                            installedVersion = sample.InstalledVersion?.ToString(),
                        });
                        ManagedCodexExited?.Invoke(ManagedCodexExitReason.PackageUpdated);
                        return;
                    case ManagedCodexLifecycleAction.Exit:
                        logger.Info("managed-codex-exited", new
                        {
                            reason = sample.Decision.Reason,
                            packageProcessCount = sample.PackageProcessCount,
                        });
                        ManagedCodexExited?.Invoke(ManagedCodexExitReason.Closed);
                        return;
                }

                if (sample.Targets.Count == 0)
                {
                    if (!detachedReported)
                    {
                        detachedReported = true;
                        logger.Warn("managed-codex-detached", new
                        {
                            reason = sample.Decision.Reason,
                            packageProcessCount = sample.PackageProcessCount,
                            graceSeconds = ManagedCodexLifecyclePolicy.GracePeriodFor(sample.PackageRegistered).TotalSeconds,
                            activationProcessId,
                            message = sample.ConnectionError is null ? null : JsonlLogger.Redact(sample.ConnectionError.Message),
                        });
                        SetState(LoaderState.Degraded, "Codex renderer is not reachable; waiting for the managed package process.");
                    }

                    continue;
                }

                var wasDetached = detachedReported;
                detachedReported = false;
                // A bridge failure is not evidence that the Codex process
                // exited: target discovery above has just succeeded.
                await operation.WaitAsync(cancellationToken).ConfigureAwait(false);
                try
                {
                    if (bridge is not null)
                    {
                        var recovered = await bridge.SyncAsync(sample.Targets, cancellationToken).ConfigureAwait(false);
                        if (recovered > 0) logger.Info("managed-bridge-reconnected", new { targetCount = recovered });
                    }
                    await SyncRendererRuntimeAsync(sample.Targets, cancellationToken).ConfigureAwait(false);
                    if (pageCompanions is not null) await pageCompanions.SyncAsync(cancellationToken).ConfigureAwait(false);
                    if (connectionDegraded || wasDetached)
                    {
                        var failed = scripts.Count(script => script.LifecycleResult != "running");
                        SetState(failed == 0 ? LoaderState.Healthy : LoaderState.Degraded, failed == 0 ? null : $"{failed} renderer scripts failed to start.");
                        logger.Info("managed-connection-recovered", new { targetCount = sample.Targets.Count, wasDetached });
                        connectionDegraded = false;
                    }
                }
                catch (Exception exception) when (IsTransientConnectionFailure(exception) && !cancellationToken.IsCancellationRequested)
                {
                    if (!connectionDegraded) logger.Warn("managed-bridge-retry", new { message = JsonlLogger.Redact(exception.Message) });
                    connectionDegraded = true;
                    SetState(LoaderState.Degraded, exception.Message);
                }
                finally { operation.Release(); }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception exception) when (!cancellationToken.IsCancellationRequested)
            {
                if (!monitorSamplingFailureReported)
                {
                    monitorSamplingFailureReported = true;
                    logger.Warn("managed-codex-monitor-failed", new { message = JsonlLogger.Redact(exception.Message) });
                }

                connectionDegraded = true;
                SetState(LoaderState.Degraded, exception.Message);
            }
        }
    }

    private void LogManagedCodexGrace(ManagedCodexLifecycleSample sample)
    {
        if (sample.Decision.Reason == "awaiting-package-deployment")
        {
            logger.Info("managed-codex-awaiting-package-deployment", new { package = package?.PackageFullName });
            return;
        }
        if (sample.Decision.Reason == "awaiting-package-registration")
        {
            logger.Info("managed-codex-awaiting-package-registration", new
            {
                graceSeconds = ManagedCodexLifecyclePolicy.PackageUnregisteredGracePeriod.TotalSeconds,
                packageProcessCount = sample.PackageProcessCount,
                installedVersion = sample.InstalledVersion?.ToString(),
            });
            return;
        }

        logger.Info("managed-codex-close-grace", new
        {
            graceSeconds = ManagedCodexLifecyclePolicy.CloseExitGracePeriod.TotalSeconds,
            packageProcessCount = sample.PackageProcessCount,
        });
    }

    private async Task<ManagedCodexLifecycleSample> SampleLifecycleAsync(CancellationToken cancellationToken)
    {
        IReadOnlyList<CdpTarget> targets = [];
        Exception? connectionError = null;
        try
        {
            targets = client is null ? [] : await client.GetCodexTargetsAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (Exception exception) when (IsTransientConnectionFailure(exception) && !cancellationToken.IsCancellationRequested)
        {
            connectionError = exception;
        }

        var packageFamilyName = ManagedPackageFamilyName;
        if (targets.Count > 0 && endpoint is not null)
        {
            var owners = TcpOwnerLookup.GetIPv4LoopbackListeners(endpoint.Port);
            if (owners.Count != 1 || !string.Equals(ProcessIdentity.TryGetPackageFamilyName(owners[0].ProcessId), packageFamilyName, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Managed CDP listener no longer belongs to Codex.");
            if (owners[0].ProcessId != endpoint.OwnerPid)
                return new ManagedCodexLifecycleSample(
                    new(ManagedCodexLifecycleAction.ReportUpdate, null, "managed-process-replaced"), targets, null, null, 1, true);
        }
        Version? installedVersion = null;
        var packageProcessCount = 0;
        // A live renderer implies a registered package; while detached the
        // registration is sampled directly so an update window is distinguishable
        // from an ordinary close.
        var packageRegistered = targets.Count > 0;
        if (targets.Count == 0)
        {
            try
            {
                var installed = discoverPackage();
                packageDiscoveryWarningReported = false;
                if (string.Equals(installed.PackageFamilyName, packageFamilyName, StringComparison.OrdinalIgnoreCase))
                {
                    packageRegistered = true;
                    installedVersion = installed.Version;
                }
            }
            catch (Exception exception) when (exception is InvalidOperationException or System.ComponentModel.Win32Exception)
            {
                // The package is unregistered for a moment while Store updates it.
                // An unknown version means "keep waiting", never "exit".
                if (!packageDiscoveryWarningReported)
                {
                    packageDiscoveryWarningReported = true;
                    logger.Warn("codex-package-discovery-failed", new { message = JsonlLogger.Redact(exception.Message) });
                }
            }

            packageProcessCount = CountPackageProcesses(packageFamilyName);
        }

        var decision = lifecycle.Observe(
            DateTimeOffset.UtcNow,
            targetPresent: targets.Count > 0,
            packageProcessCount,
            package?.Version,
            installedVersion,
            packageRegistered,
            pendingRegistration: HasPendingRegistration);
        return new ManagedCodexLifecycleSample(decision, targets, connectionError, installedVersion, packageProcessCount, packageRegistered);
    }

    private bool HasPendingRegistration(DateTimeOffset now)
    {
        if (package is null) return false;
        try { return PackageDeploymentEvidence.IsPending(package, now); }
        catch (Exception exception) when (exception is System.Diagnostics.Eventing.Reader.EventLogException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            logger.Warn("codex-deployment-log-unavailable", new { message = JsonlLogger.Redact(exception.Message) });
            return false;
        }
    }

    private int CountPackageProcesses(string packageFamilyName)
    {
        try
        {
            return package is null ? ProcessIdentity.FindProcessesByPackageFamily(packageFamilyName).Count
                : ProcessIdentity.FindApplicationProcesses(package).BlockingCount;
        }
        catch (Exception exception) when (exception is System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            logger.Warn("codex-package-process-scan-failed", new { message = JsonlLogger.Redact(exception.Message) });
            // An unknown process count must never be treated as "all processes exited".
            return 1;
        }
    }

    private static bool IsTransientConnectionFailure(Exception exception) =>
        exception is HttpRequestException or WebSocketException or InvalidOperationException or IOException or OperationCanceledException;

    private sealed record ManagedCodexLifecycleSample(
        ManagedCodexLifecycleDecision Decision,
        IReadOnlyList<CdpTarget> Targets,
        Exception? ConnectionError,
        Version? InstalledVersion,
        int PackageProcessCount,
        bool PackageRegistered);

    internal static bool IsPackageUpgrade(CodexPackageIdentity current, CodexPackageIdentity installed) =>
        string.Equals(current.PackageFamilyName, installed.PackageFamilyName, StringComparison.OrdinalIgnoreCase) &&
        ManagedCodexLifecyclePolicy.IsVersionUpgrade(current.Version, installed.Version);

    internal void ReportRecoveryFailure(string message) => SetState(LoaderState.Degraded, message);

    private void SetState(LoaderState state, string? error)
    {
        if (state == LoaderState.Healthy && restartRegistrationError is { } registrationError)
        {
            state = LoaderState.Degraded;
            error = registrationError;
        }
        State = state;
        lastError = error is null ? null : JsonlLogger.Redact(error);
        StateChanged?.Invoke(Snapshot);
    }

    private static int AllocateLoopbackPort()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        try
        {
            return ((IPEndPoint)listener.LocalEndpoint).Port;
        }
        finally
        {
            listener.Stop();
        }
    }

    private static async Task<IReadOnlyList<CdpTarget>> WaitForTargetsAsync(CdpClient client, TimeSpan timeout, CancellationToken cancellationToken)
    {
        var deadline = DateTimeOffset.UtcNow + timeout;
        Exception? lastError = null;
        while (DateTimeOffset.UtcNow < deadline)
        {
            try
            {
                var targets = await client.GetCodexTargetsAsync(cancellationToken).ConfigureAwait(false);
                if (targets.Count > 0)
                {
                    return targets;
                }
            }
            catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException or InvalidDataException)
            {
                lastError = exception;
            }

            await Task.Delay(250, cancellationToken).ConfigureAwait(false);
        }

        throw new TimeoutException("Codex CDP did not become ready within 120 seconds.", lastError);
    }

    private static string GetSignatureStatus()
    {
        try
        {
#pragma warning disable SYSLIB0057
            _ = X509Certificate.CreateFromSignedFile(Environment.ProcessPath!);
#pragma warning restore SYSLIB0057
            return "valid-present";
        }
        catch (System.Security.Cryptography.CryptographicException)
        {
            return "unsigned-development-build";
        }
    }

    public async ValueTask DisposeAsync()
    {
        lifetime.Cancel();
        await hostInvocation.WaitAsync().ConfigureAwait(false);
        await StopMonitorAsync().ConfigureAwait(false);

        if (bridge is not null)
        {
            await DisposeBridgeAndTransportAsync().ConfigureAwait(false);
        }
        else if (transport is not null)
        {
            await DisposeBridgeAndTransportAsync().ConfigureAwait(false);
        }
        if (pluginUpdateManager is not null)
        {
            await pluginUpdateManager.DisposeAsync().ConfigureAwait(false);
        }

        await projectColors.DrainAsync().ConfigureAwait(false);
        client?.Dispose();
        operation.Dispose();
        hostInvocation.Dispose();
        lifetime.Dispose();
    }

    private static string UserSkillRoot() => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".agents", "skills");

    private async Task DisposeBridgeAndTransportAsync()
    {
        var currentPageCompanions = pageCompanions;
        pageCompanions = null;
        if (currentPageCompanions is not null) await currentPageCompanions.DisposeAsync().ConfigureAwait(false);
        var currentBridge = bridge;
        bridge = null;
        try
        {
            if (currentBridge is not null) await currentBridge.DisposeAsync().ConfigureAwait(false);
        }
        finally
        {
            var currentTransport = transport;
            transport = null;
            if (currentTransport is not null) await currentTransport.DisposeAsync().ConfigureAwait(false);
        }
    }
}
