using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;
using CodexScriptLoader.Core;
using CodexScriptLoader.Interop;
using CodexScriptLoader.Windows;

namespace CodexScriptLoader.Tests;

internal static partial class Program
{
    private static async Task TestCodexLaunchOptionsAsync(string testRoot)
    {
        var paths = LoaderPaths.FromRoot(Path.Combine(testRoot, "launch-options"));
        paths.EnsureDirectories();
        const int port = 53171;
        string[] defaults = ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=53171",
            "--remote-allow-origins=http://127.0.0.1:53171"];
        IReadOnlyList<string> Arguments() => CodexLaunchOptions.Read(paths).BuildArguments(port);
        void Write(string json) => File.WriteAllText(paths.LaunchOptionsPath, json);
        void SetDirectory(string directory) => Write(JsonSerializer.Serialize(new { userDataDir = directory }));

        True(defaults.SequenceEqual(Arguments()), "No launch options preserves all original arguments");
        True(!File.Exists(paths.LaunchOptionsPath), "Reading defaults does not create launch-options.json");
        foreach (var json in new[] { "{}", """{"userDataDir":null}""", """{"userDataDir":""}""", """{"userDataDir":"  "}""" })
        {
            Write(json);
            True(defaults.SequenceEqual(Arguments()), "An unset directory leaves the launch unchanged");
        }

        var profile = Directory.CreateDirectory(Path.Combine(testRoot, "配置 = test --remote-debugging-port=1")).FullName;
        foreach (var directory in new[] { profile, profile + "\\", profile.Replace('\\', '/') })
        {
            SetDirectory(directory);
            var arguments = Arguments();
            True(defaults.Append($"--user-data-dir={directory}").SequenceEqual(arguments), "User data directory adds exactly one argument");
            TestArgumentRoundTrip(arguments);
        }
        TestArgumentRoundTrip(["", @"--user-data-dir=D:\Codex", "a\\\"b", @"C:\test folder\\", @"\\server\share name\"]);
        Throws<ArgumentException>(() => ApplicationActivator.BuildCommandLine(["a\nb"]), "Invalid activation input rejected");

        var registry = new ScriptRegistry(paths, Path.Combine(AppContext.BaseDirectory, "fixtures", "settings-host.mjs"));
        await registry.InitializeAsync();
        await registry.EnsureBundledScriptAsync(Path.Combine(AppContext.BaseDirectory, "fixtures", "example-ui-plugin"));
        var original = File.ReadAllText(paths.LaunchOptionsPath);
        await registry.SetEnabledAsync((await registry.ListPluginsAsync()).Single().Id, false);
        Equal(original, File.ReadAllText(paths.LaunchOptionsPath), "Saving plugin settings preserves launch options");

        using (File.Open(paths.LaunchOptionsPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            Throws<InvalidDataException>(() => Arguments(), "A locked configuration must not select the default profile");
        var pending = CodexLaunchOptions.Read(paths);
        Write("{}");
        True(defaults.SequenceEqual(Arguments()), "Resetting options restores the default on the next launch");
        Equal($"--user-data-dir={profile.Replace('\\', '/')}", pending.BuildArguments(port)[^1], "A pending restart retains its validated directory");
        Directory.Delete(profile);
        Throws<InvalidDataException>(() => pending.BuildArguments(port), "Activation rejects a profile removed during shutdown");

        foreach (var json in new[] { "{", "[]", "null", """{"userDataDir":1}""", """{"userDataDir":null,"userDataDir":""}""",
            """{"userDataDirr":"typo"}""" })
        {
            Write(json);
            Throws<InvalidDataException>(() => Arguments(), "Malformed or ambiguous launch options must not select the default profile");
        }
        var missing = Path.Combine(testRoot, "private-missing-profile");
        foreach (var directory in new[] { ".", @"C:relative", @"\relative", paths.ConfigPath, profile + "\"", profile + "\0", missing })
        {
            SetDirectory(directory);
            Throws<InvalidDataException>(() => Arguments(), "A fully qualified existing directory is required");
        }
        True(!Directory.Exists(missing), "The loader does not create the requested profile");

        using var logger = new JsonlLogger(paths.LogsRoot);
        await using var supervisor = new LiveSupervisor(paths, logger, () => throw new InvalidOperationException("Unexpected package discovery"));
        await ThrowsAsync<InvalidDataException>(() => supervisor.StartAsync(CancellationToken.None), "Invalid options stop startup before package discovery");
        using var log = new StreamReader(File.Open(logger.CurrentPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite));
        var diagnostics = await log.ReadToEndAsync();
        True(diagnostics.Contains("launch-options.json") && !diagnostics.Contains("private-missing-profile"),
            "Diagnostics identify the config without disclosing the configured path");
        const BindingFlags flags = BindingFlags.Instance | BindingFlags.NonPublic;
        typeof(LiveSupervisor).GetField("registry", flags)!.SetValue(supervisor, registry);
        var dispatch = typeof(LiveSupervisor).GetMethod("DispatchBridgeAsync", flags)!;
        await ThrowsAsync<InvalidDataException>(() => (Task)dispatch.Invoke(supervisor,
            ["restart_codex", default(JsonElement), CancellationToken.None])!, "Invalid options reject restart before acknowledgement");
    }

    private static void TestArgumentRoundTrip(IReadOnlyList<string> expected)
    {
        var command = ApplicationActivator.BuildCommandLine(expected);
        var argv = CommandLineToArgvW("codex " + command, out var count);
        if (argv == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            Equal(expected.Count + 1, count, "Activation preserves argument count");
            for (var i = 1; i < count; i++)
                Equal(expected[i - 1], Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, i * IntPtr.Size)), "Activation preserves argument text");
        }
        finally { _ = LocalFree(argv); }
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CommandLineToArgvW(string command, out int count);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);
}
