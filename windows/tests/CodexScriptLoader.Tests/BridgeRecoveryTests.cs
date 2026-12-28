using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Reflection;
using System.Text.Json;
using CodexScriptLoader.Core;
using CodexScriptLoader.Windows;

namespace CodexScriptLoader.Tests;

internal static partial class Program
{
    private const string ProjectId = "0123456789abcdef0123456789ABCDEF";
    private const string ConversationId = "12345678-90ab-4cde-8fab-0123456789ab";
    private const string ProjectRoute = $"/g/g-p-{ProjectId}/c/{ConversationId}";
    private const string LocalRoute = $"/local/{ConversationId}";
    private const string RoutePrefix = "app://-/index.html?initialRoute=";
    private static readonly string ProjectUrl = RoutePrefix + Uri.EscapeDataString(ProjectRoute);
    private static readonly string LocalUrl = RoutePrefix + Uri.EscapeDataString(LocalRoute);

    private static async Task TestBridgeRecoveryAsync()
    {
        await using var server = new RecoveryCdpServer();
        using var client = new CdpClient(server.Port);
        await using var bridge = new LoaderHostBridge(client, (_, _, _) => Task.FromResult<object>(new { }));
        await bridge.SyncAsync([server.Target], server.Token);
        Equal(1, server.Connections, "Bridge initially attaches once");
        await bridge.SyncAsync([server.Target], server.Token);
        Equal(1, server.Connections, "Healthy bridge is retained");
        server.Disconnect();
        // Wait for the actual peer-close event before exercising the next monitor tick.
        await Task.Delay(100, server.Token);
        await bridge.SyncAsync([server.Target], server.Token);
        Equal(2, server.Connections, "Same renderer target reconnects after its bridge socket closes");
        server.ClientMissing = true;
        await bridge.SyncAsync([server.Target], server.Token);
        Equal(3, server.Connections, "Missing renderer bridge client is restored without changing target ID");
    }

    private static async Task TestMonitorTimeoutRecoveryAsync(string testRoot)
    {
        await using var server = new RecoveryCdpServer { TimeoutFirstTargetQuery = true };
        var paths = LoaderPaths.FromRoot(Path.Combine(testRoot, "monitor-recovery"));
        Directory.CreateDirectory(paths.LogsRoot);
        using var logger = new JsonlLogger(paths.LogsRoot);
        await using var supervisor = new LiveSupervisor(paths, logger);
        var client = new CdpClient(server.Port);
        void Attach(string field, object value) => typeof(LiveSupervisor).GetField(field, BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(supervisor, value);
        Attach("client", client);
        Attach("bridge", new LoaderHostBridge(client, (_, _, _) => Task.FromResult<object>(new { })));
        supervisor.CommitHandoff();
        try { await server.Attached.Task.WaitAsync(TimeSpan.FromSeconds(8)); }
        catch (TimeoutException) { throw new InvalidOperationException("Monitor must continue after an HTTP target-query timeout and attach the bridge on the next tick."); }
        True(server.Queries >= 2, "Monitor retries target discovery after timeout");
    }

    private static async Task TestRendererRuntimeRecoveryAsync(string testRoot)
    {
        await using var server = new RecoveryCdpServer();
        var paths = LoaderPaths.FromRoot(Path.Combine(testRoot, "renderer-state-recovery"));
        var registry = new ScriptRegistry(paths, Path.Combine(AppContext.BaseDirectory, "fixtures", "settings-host.mjs"));
        await registry.InitializeAsync();
        await registry.EnsureBundledScriptAsync(Path.Combine(AppContext.BaseDirectory, "fixtures", "example-ui-plugin"));
        var plan = await registry.BuildPlanAsync(false);
        server.RuntimeDescriptors = plan.Scripts;
        using var logger = new JsonlLogger(paths.LogsRoot);
        await using var supervisor = new LiveSupervisor(paths, logger);
        using var client = new CdpClient(server.Port);
        var bridge = new LoaderHostBridge(client, (_, _, _) => Task.FromResult<object>(new { }));
        void Attach(string field, object value) => typeof(LiveSupervisor).GetField(field, BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(supervisor, value);
        Attach("client", client); Attach("bridge", bridge); Attach("registry", registry);
        Attach("injector", new CdpInjector(client)); Attach("injectedDescriptors", plan.Scripts);
        var method = typeof(LiveSupervisor).GetMethod("SyncRendererRuntimeAsync", BindingFlags.Instance | BindingFlags.NonPublic)!;
        async Task Sync(IReadOnlyList<CdpTarget> targets)
        {
            await bridge.SyncAsync(targets, server.Token);
            await (Task)method.Invoke(supervisor, new object[] { targets, server.Token })!;
        }
        await Sync([server.Target]);
        Equal(1, server.Injections, "Missing runtime is injected even when bridge is connected");
        await Sync([server.Target]);
        Equal(1, server.Injections, "Healthy runtime is retained without reinjection");
        server.RuntimePresent.Clear();
        await Sync([server.Target]);
        Equal(2, server.Injections, "Same target with a replaced document restores its plugins");
        var detached = new CdpTarget("detached", "page", "app://-/detached-window.html?initialRoute=%2Fdetached-window", $"ws://127.0.0.1:{server.Port}/detached");
        await Sync([server.Target, detached]);
        Equal(3, server.Injections, "New chat window is injected without replacing the original window");
        Equal(2 * plan.Scripts.Count, supervisor.Snapshot.Scripts.Count, "Snapshot accounts for both runtime instances");
        await Sync([detached]);
        Equal(plan.Scripts.Count, supervisor.Snapshot.Scripts.Count, "Closed window is removed from live status");

        var project = new CdpTarget("project", "page", ProjectUrl, $"ws://127.0.0.1:{server.Port}/project");
        server.Targets = [
            server.Target, project,
            server.Target with { Id = "overlay", Url = RoutePrefix + "%2Favatar-overlay" },
            server.Target with { Id = "dictation", Url = RoutePrefix + "%2Fglobal-dictation" }
        ];
        var chats = await client.GetCodexTargetsAsync(server.Token);
        True(chats.SequenceEqual([server.Target, project]), "Discovery selects only the main and project chats");
        await Sync(chats);
        Equal(4, server.Injections, "Only the new project chat needs injection");
        Equal(1, server.InjectionsByPath["/project"], "Project chat injected once");
        True(server.RuntimePresent.TryRemove("/project", out _), "Project chat received the runtime");
        await Sync(chats);
        Equal(2, server.InjectionsByPath["/project"], "A replaced project document is restored once");
        Equal(2, server.InjectionsByPath["/renderer"], "Project recovery leaves the main runtime intact");
        server.Targets = [project];
        await Sync(await client.GetCodexTargetsAsync(server.Token));
        Equal(5, server.Injections, "Closing the main window retains the healthy project runtime");
        Equal(plan.Scripts.Count, supervisor.Snapshot.Scripts.Count, "Only the project chat remains");

        var reopened = server.Target with { Id = "reopened", WebSocketDebuggerUrl = $"ws://127.0.0.1:{server.Port}/reopened" };
        server.Targets = [reopened, project];
        await Sync(await client.GetCodexTargetsAsync(server.Token));
        Equal(2 * plan.Scripts.Count, supervisor.Snapshot.Scripts.Count, "Reopened main and project are both managed");
        server.Targets = [reopened];
        await Sync(await client.GetCodexTargetsAsync(server.Token));
        Equal(1, server.InjectionsByPath["/reopened"], "Closing the project window leaves the main runtime intact");
        Equal(2, server.InjectionsByPath["/project"], "No extra injection into the project window");
        Equal(plan.Scripts.Count, supervisor.Snapshot.Scripts.Count, "Only the main chat remains");

        var local = new CdpTarget("local", "page", LocalUrl, $"ws://127.0.0.1:{server.Port}/local");
        server.Targets = [reopened, project, local, local with { Id = "voice", Url = RoutePrefix + "%2Fglobal-dictation" }];
        chats = await client.GetCodexTargetsAsync(server.Token);
        True(chats.SequenceEqual([reopened, project, local]), "Discovery includes local and project chats alongside the main window");
        await Sync(chats);
        Equal(3 * plan.Scripts.Count, supervisor.Snapshot.Scripts.Count, "Three independent chat runtimes");
        Equal(1, server.InjectionsByPath["/local"], "Local chat injected once");
        True(server.RuntimePresent.TryRemove("/local", out _), "Local chat received the runtime");
        await Sync(chats);
        Equal(2, server.InjectionsByPath["/local"], "A replaced local document is restored once");
        Equal(2, server.InjectionsByPath["/project"], "Local recovery preserves the project runtime");
        Equal(1, server.InjectionsByPath["/reopened"], "Local recovery preserves the main runtime");
        server.Targets = [local];
        await Sync(await client.GetCodexTargetsAsync(server.Token));
        Equal(plan.Scripts.Count, supervisor.Snapshot.Scripts.Count, "Local chat stays managed on its own");

        await CheckChatDiagnosticsAsync(logger.CurrentPath, supervisor.Snapshot, project, server.Port, "Project", ProjectRoute);
        await CheckChatDiagnosticsAsync(logger.CurrentPath, supervisor.Snapshot, local, server.Port, "Local", LocalRoute);
    }

    private static async Task CheckChatDiagnosticsAsync(string logPath, DiagnosticSnapshot state, CdpTarget chat, int port, string kind, string route)
    {
        using var stream = new FileStream(logPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        using var reader = new StreamReader(stream);
        var log = await reader.ReadToEndAsync();
        AssertNoProjectRoute(log);
        var restores = log.Split('\n', StringSplitOptions.RemoveEmptyEntries)
            .Select(line => JsonSerializer.Deserialize<JsonElement>(line))
            .Where(entry => entry.GetProperty("event").GetString() == "renderer-runtime-restored")
            .Select(entry => entry.GetProperty("detail"))
            .Where(detail => detail.GetProperty("targetId").GetString() == chat.Id).ToArray();
        Equal(2, restores.Length, $"Both {kind} injections are logged");
        True(restores.All(detail => detail.GetProperty("renderer").GetString() == kind && detail.GetProperty("complete").GetBoolean()),
            "Recovery logs retain the renderer kind and outcome");

        var snapshot = state with
        {
            Cdp = new CdpEndpointIdentity("127.0.0.1", port, 42, "fixture", chat.Url),
            LastError = "Unable to load " + RoutePrefix + route
        };
        var diagnostics = DiagnosticsForm.FormatSnapshot(snapshot, logPath);
        AssertNoProjectRoute(diagnostics);
        True(diagnostics.Contains($"target={kind}"), "Diagnostic display and export retain the renderer kind");
        Equal(chat.Url, snapshot.Cdp.TargetUrl, "Formatting preserves the verified endpoint for handoff");
        AssertNoProjectRoute(JsonlLogger.Redact("Renderer failed: " + chat.Url));
    }

    private static void TestRendererUrls()
    {
        const string prefix = RoutePrefix;
        var projectUrl = ProjectUrl;
        Equal(CodexRendererKind.Local, CodexRendererUrl.Classify(LocalUrl), "Native policy accepts an encoded local chat route");
        True(CodexRendererUrl.IsAllowed(prefix + LocalRoute), "Native policy accepts a literal local chat route");
        foreach (var url in new[]
        {
            LocalUrl.Replace("index.html", "detached-window.html"), LocalUrl.Replace("index.html", "other/../index.html"),
            LocalUrl.Replace("initialRoute", "initial%52oute"), LocalUrl.Replace("://-", "://other"),
            LocalUrl.Replace("%2F", "%252F"), LocalUrl.Replace("-90ab-", "-90az-"), LocalUrl[..^1],
            LocalUrl + "&extra=1", LocalUrl + "&initialRoute=/", LocalUrl + "#fragment", LocalUrl + "%2Fextra",
            LocalUrl + "%3Fextra%3D1", LocalUrl + "%0A", LocalUrl + "%23fragment", prefix + "/local/new"
        }) True(!CodexRendererUrl.IsAllowed(url), $"Native policy rejects {url}");
        True(CodexRendererUrl.IsAllowed(prefix + ProjectRoute), "Native policy accepts a literal project route");
        True(CodexRendererUrl.IsAllowed(prefix + "%2F"), "Native policy accepts the root route");
        foreach (var url in new[]
        {
            projectUrl.Replace("app:", "https:"), projectUrl.Replace("://-", "://other"),
            projectUrl.Replace("://-", "://user@-"), projectUrl.Replace("://-", "://-:1234"),
            projectUrl.Replace("index.html", "detached-window.html"), projectUrl.Replace("initialRoute", "initial%52oute"),
            projectUrl.Replace("index.html", "other/../index.html"), projectUrl.Replace("index.html", "%69ndex.html"),
            projectUrl + "#", projectUrl + " ", projectUrl + "\t",
            projectUrl + "&initialRoute=%2F", projectUrl + "&extra=1", projectUrl + "&",
            projectUrl + "#fragment", projectUrl + "%3Fextra%3D1", projectUrl + "%23fragment",
            projectUrl + "%2Fextra", projectUrl + "%0A", projectUrl + "%ZZ",
            projectUrl.Replace("%2F", "%252F"), projectUrl.Replace("g-p-0", "g-p-"),
            projectUrl.Replace("g-p-0", "g-p-z"), projectUrl.Replace("-90ab-", "-90az-"),
            projectUrl[..^1], prefix + "%2Funknown"
        }) True(!CodexRendererUrl.IsAllowed(url), $"Native policy rejects {url}");

        Equal(CodexRendererKind.Detached, CodexRendererUrl.Classify("app://-/detached-window.html?initialRoute=%2Fdetached-window"), "Native target policy accepts detached chat");
        True(!CodexRendererUrl.IsAllowed("app://-/index.html?initialRoute=%2Favatar-overlay"), "Native policy rejects avatar overlay");
        True(!CodexRendererUrl.IsAllowed("app://-/detached-window.html?initialRoute=%2Favatar-overlay"), "Detached page cannot request an overlay route");
        True(!CodexRendererUrl.IsAllowed("https://chatgpt.com/"), "External pages cannot become plugin targets");
    }

    private static void AssertNoProjectRoute(string text)
    {
        True(!text.Contains("initialRoute") && !text.Contains(ProjectId) && !text.Contains(ConversationId),
            "Diagnostics omit the route, project ID and conversation ID");
    }

    private static async Task TestCommandWindowSelectionAsync()
    {
        await using var server = new RecoveryCdpServer();
        var main = server.Target;
        var detached = new CdpTarget("detached", "page", "app://-/detached-window.html", $"ws://127.0.0.1:{server.Port}/detached");
        var method = typeof(LiveSupervisor).GetMethod("SelectCommandTargetAsync", BindingFlags.Static | BindingFlags.NonPublic)!;
        async Task<CdpTarget> Select(string json, bool allowBackground = true, CdpTarget[]? targets = null) => await (Task<CdpTarget>)method.Invoke(null,
            new object[] { targets ?? [main, detached], JsonSerializer.Deserialize<JsonElement>(json), allowBackground, server.Token })!;
        Equal(main, await Select("{}"), "Context-free command uses primary chat");
        Equal(main, await Select("{\"task\":null}"), "Malformed task context does not crash routing");
        var local = new CdpTarget("local", "page", LocalUrl, $"ws://127.0.0.1:{server.Port}/local");
        var project = new CdpTarget("project", "page", ProjectUrl, $"ws://127.0.0.1:{server.Port}/project");
        foreach (var suffix in new[] { "", "?initialRoute=/", "?initialRoute=%2F" })
        {
            var root = main with { Url = main.Url + suffix };
            Equal(root, await Select("{}", targets: [project, root]), "Root window wins over a project chat");
            Equal(root, await Select("{}", targets: [root, detached, project]), "Selection is independent of target order");
        }
        Equal(project, await Select("{}", targets: [project]), "A single project chat is usable on its own");
        Equal(local, await Select("{}", targets: [local]), "A single local chat is usable on its own");
        Equal(main, await Select("{}", targets: [local, main, project]), "Main window retains priority over local and project chats");
        foreach (var windows in new CdpTarget[][]
        {
            [project, detached],
            [project, local],
            [project, project with { Id = "other-project" }],
            [main, main with { Id = "other-root", Url = main.Url + "?initialRoute=%2F" }, project]
        })
        {
            try { await Select("{}", targets: windows); throw new InvalidOperationException("A unique primary is required"); }
            catch (HostCommandException exception) { Equal("RENDERER_UNAVAILABLE", exception.Code, "Ambiguous primary fails closed"); }
        }
        const string payload = "{\"task\":{\"hostId\":\"local\",\"taskId\":\"fixture-task\"}}";
        server.CommandContexts["/renderer"] = new { matches = false, visible = true, focused = true };
        server.CommandContexts["/project"] = new { matches = true, visible = true, focused = false };
        Equal(project, await Select(payload, targets: [main, project]), "A matching task still selects the project chat");
        server.CommandContexts["/local"] = new { matches = true, visible = true, focused = false };
        Equal(local, await Select(payload, targets: [main, local]), "A matching task selects its local chat");
        server.CommandContexts["/detached"] = new { matches = true, visible = true, focused = false };
        Equal(detached, await Select(payload), "Task context routes to detached chat instead of focused unrelated main");
        server.CommandContexts["/renderer"] = new { matches = true, visible = true, focused = true };
        Equal(main, await Select(payload), "Focused visible match wins for a task open in both windows");
        server.CommandContexts["/renderer"] = new { matches = true, visible = true, focused = false };
        try { await Select(payload); throw new InvalidOperationException("Ambiguous context must be rejected"); }
        catch (HostCommandException exception) { Equal("RENDERER_UNAVAILABLE", exception.Code, "Ambiguous windows fail without sending"); }
        server.CommandContexts["/renderer"] = new { matches = false, mounted = true, visible = true, focused = true };
        Equal(detached, await Select(payload), "Visible task takes precedence over a mounted background tab");
        server.CommandContexts["/detached"] = new { matches = false, mounted = false, visible = true, focused = false };
        Equal(main, await Select(payload), "A unique mounted background task owns the command");
        try { await Select(payload, false); throw new InvalidOperationException("Trusted input requires a foreground composer"); }
        catch (HostCommandException exception) { Equal("RENDERER_UNAVAILABLE", exception.Code, "Hidden tasks cannot receive trusted input"); }
        server.CommandContexts["/detached"] = new { matches = false, mounted = true, visible = true, focused = false };
        try { await Select(payload); throw new InvalidOperationException("Duplicate background owners must be rejected"); }
        catch (HostCommandException exception) { Equal("RENDERER_UNAVAILABLE", exception.Code, "Duplicate background owners fail closed"); }
    }

    private sealed class RecoveryCdpServer : IAsyncDisposable
    {
        private readonly HttpListener listener = new();
        private readonly CancellationTokenSource limit = new(TimeSpan.FromSeconds(20));
        private readonly ConcurrentBag<Task> requests = [];
        private readonly Task accepting;
        private WebSocket? latest;
        public int Port { get; }
        public int Connections;
        public int Queries;
        public ConcurrentDictionary<string, int> InjectionsByPath { get; } = new();
        public int Injections => InjectionsByPath.Values.Sum();
        public CdpTarget[]? Targets;
        public IReadOnlyList<ScriptDescriptor>? RuntimeDescriptors;
        public ConcurrentDictionary<string, bool> RuntimePresent { get; } = new();
        public ConcurrentDictionary<string, object> CommandContexts { get; } = new();
        public bool ClientMissing;
        public bool TimeoutFirstTargetQuery;
        public CancellationToken Token => limit.Token;
        public TaskCompletionSource Attached { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public CdpTarget Target => new("fixture", "page", "app://-/index.html", $"ws://127.0.0.1:{Port}/renderer");

        public RecoveryCdpServer()
        {
            using var probe = new TcpListener(IPAddress.Loopback, 0);
            probe.Start();
            Port = ((IPEndPoint)probe.LocalEndpoint).Port;
            probe.Stop();
            listener.Prefixes.Add($"http://127.0.0.1:{Port}/");
            listener.Start();
            accepting = Task.Run(async () =>
            {
                try { while (!Token.IsCancellationRequested) requests.Add(ServeAsync(await listener.GetContextAsync().WaitAsync(Token))); }
                catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
            });
        }

        public void Disconnect() => latest!.Abort();

        private async Task ServeAsync(HttpListenerContext context)
        {
            try
            {
                if (!context.Request.IsWebSocketRequest)
                {
                    if (Interlocked.Increment(ref Queries) == 1 && TimeoutFirstTargetQuery)
                    {
                        await Task.Delay(Timeout.Infinite, Token);
                        return;
                    }
                    context.Response.ContentType = "application/json";
                    await context.Response.OutputStream.WriteAsync(JsonSerializer.SerializeToUtf8Bytes(Targets ?? [Target]), Token);
                    context.Response.Close();
                    return;
                }
                using var socket = (await context.AcceptWebSocketAsync(null)).WebSocket;
                latest = socket;
                Interlocked.Increment(ref Connections);
                var buffer = new byte[65536];
                while (socket.State == WebSocketState.Open)
                {
                    using var message = new MemoryStream();
                    WebSocketReceiveResult frame;
                    do
                    {
                        frame = await socket.ReceiveAsync(buffer, Token);
                        if (frame.MessageType == WebSocketMessageType.Close) return;
                        message.Write(buffer, 0, frame.Count);
                    } while (!frame.EndOfMessage);
                    using var document = JsonDocument.Parse(message.ToArray());
                    var root = document.RootElement;
                    var method = root.GetProperty("method").GetString();
                    object result = method == "Page.addScriptToEvaluateOnNewDocument"
                        ? new { identifier = "registration" }
                        : new { result = new { value = !ClientMissing } };
                    if (method == "Runtime.evaluate" && RuntimeDescriptors is not null)
                    {
                        var expression = root.GetProperty("params").GetProperty("expression").GetString() ?? "";
                        var path = context.Request.Url!.AbsolutePath;
                        if (expression.Contains("return {hosts:", StringComparison.Ordinal))
                        {
                            var present = RuntimePresent.ContainsKey(path);
                            result = new { result = new { value = new { hosts = present, scripts = RuntimeDescriptors.Select(descriptor =>
                                new { id = descriptor.Id, status = present ? "running" : "missing", hash = present ? descriptor.Fingerprint : "" }).ToArray() } } };
                        }
                        else if (expression.Contains("runtime.runtimeVersion =", StringComparison.Ordinal))
                        {
                            RuntimePresent[path] = true;
                            InjectionsByPath.AddOrUpdate(path, 1, (_, count) => count + 1);
                            result = new { result = new { value = RuntimeDescriptors.Select(descriptor => new { id = descriptor.Id, status = "running" }).ToArray() } };
                        }
                    }
                    if (method == "Runtime.evaluate" && CommandContexts.TryGetValue(context.Request.Url!.AbsolutePath, out var commandContext))
                        result = new { result = new { value = commandContext } };
                    if (method == "Runtime.addBinding") ClientMissing = false;
                    await socket.SendAsync(JsonSerializer.SerializeToUtf8Bytes(new { id = root.GetProperty("id").GetInt32(), result }), WebSocketMessageType.Text, true, Token);
                    if (method == "Runtime.evaluate") Attached.TrySetResult();
                }
            }
            catch (WebSocketException) { }
            catch (OperationCanceledException) { }
            catch (HttpListenerException) when (Token.IsCancellationRequested) { }
            finally { context.Response.Close(); }
        }

        public async ValueTask DisposeAsync()
        {
            limit.Cancel();
            await accepting;
            await Task.WhenAll(requests);
            listener.Close();
            limit.Dispose();
        }
    }
}
