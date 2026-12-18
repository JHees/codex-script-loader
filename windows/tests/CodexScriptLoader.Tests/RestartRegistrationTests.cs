using System.Diagnostics;
using System.Runtime.InteropServices;
using CodexScriptLoader.Interop;
using CodexScriptLoader.Windows;

namespace CodexScriptLoader.Tests;

internal static partial class Program
{
    private static async Task TestRestartRegistrationAsync()
    {
        const int port = 53171;
        var library = Path.Combine(AppContext.BaseDirectory, RestartRegistration.LibraryName);
        async Task Check(string original, bool accepted)
        {
            var start = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "NativeRestartFixture.exe"))
            { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true };
            start.ArgumentList.Add(original);
            using var fixture = Process.Start(start)!;
            var window = (IntPtr)long.Parse((await fixture.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10)))!);
            try
            {
                var before = RestartRegistration.Read(fixture.Id);
                if (accepted)
                {
                    var after = RestartRegistration.Ensure(fixture.Id, port, library);
                    True(RestartRegistration.Matches(after.Arguments, port), "Real native hook registers exactly the managed switches");
                    Equal(before.Flags, after.Flags, "Native registration preserves restart flags");
                    if (original.Length > 0) True(after.Arguments.StartsWith(original, StringComparison.Ordinal), "Existing restart state is retained verbatim");
                    Equal(after, RestartRegistration.Ensure(fixture.Id, port, library), "Registration is idempotent");
                }
                else
                {
                    Throws<InvalidOperationException>(() => RestartRegistration.Ensure(fixture.Id, port, library), "Conflicting or oversized arguments are not overwritten");
                    Equal(before, RestartRegistration.Read(fixture.Id), "Rejected registration leaves original settings intact");
                }
                Throws<ArgumentOutOfRangeException>(() => RestartRegistration.Ensure(fixture.Id, 0, library), "Invalid port never reaches the native hook");
                True(!fixture.HasExited, "Registration never closes the target process");
                _ = SendMessageTimeoutW(window, 0x8001, UIntPtr.Zero, IntPtr.Zero, 2, 3000, out _);
                _ = SendMessageTimeoutW(window, RegisterWindowMessageW("CodexScriptLoader.RegisterManagedRestart.v1"), (UIntPtr)(uint)fixture.Id, (IntPtr)port, 2, 3000, out _);
                Equal(string.Empty, RestartRegistration.Read(fixture.Id).Arguments, "Hook is removed on both success and rejection");
            }
            finally
            {
                _ = PostMessageW(window, 0x10, UIntPtr.Zero, IntPtr.Zero);
                await fixture.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
            }
        }
        await Check(string.Empty, true);
        await Check("--restore-state \"window with spaces\"", true);
        await Check("--remote-debugging-port=53172", false);
        await Check("--remote-debugging-port=53171 --remote-debugging-port=53171", false);
        await Check(new string('x', 1000), false);
        True(!RestartRegistration.Matches("\"--remote-debugging-port=53171 extra\"", port), "Quoted lookalike arguments do not pass verification");
    }

    private static async Task TestUnmanagedWindowCloseAsync()
    {
        var waits = 0;
        var prompts = 0;
        await ManagedCodexUpdateRecoveryPolicy.WaitForStartupExitAsync(
            _ => Task.FromResult(++waits == 3), () => prompts++, CancellationToken.None);
        Equal(3, waits, "Manual Loader startup remains alive until the tray desktop exits");
        Equal(1, prompts, "A long wait prompts once");
        await ManagedCodexUpdateRecoveryPolicy.WaitForStartupExitAsync(
            _ => Task.FromResult(true), () => prompts++, CancellationToken.None);
        Equal(1, prompts, "Immediate normal exit needs no prompt");
        await TestTrayUpdateExitAsync(veto: false);
        await TestTrayUpdateExitAsync(veto: true);
        Equal(0, ProcessWindowCloser.RequestClose(Array.Empty<int>()), "No window close is requested without target processes");
        var start = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "NativeRestartFixture.exe"))
        { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true };
        start.ArgumentList.Add("--close-fixture");
        using var fixture = Process.Start(start)!;
        try
        {
            _ = await fixture.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10));
            True(!fixture.HasExited, "The fixture window process is running before the close request");
            True(ProcessWindowCloser.RequestClose([fixture.Id]) >= 1, "A normal window close is requested for the fixture window");
            await fixture.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
            Equal(0, fixture.ExitCode, "The fixture exits through its normal window close path");
        }
        finally
        {
            if (!fixture.HasExited) fixture.Kill(entireProcessTree: true);
        }
    }

    private static async Task TestTrayUpdateExitAsync(bool veto)
    {
        var start = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "NativeRestartFixture.exe"))
        { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true };
        start.ArgumentList.Add(veto ? "--veto-fixture" : "--tray-fixture");
        using var fixture = Process.Start(start)!;
        try
        {
            _ = await fixture.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10));
            var snapshot = new PackageApplicationProcesses();
            snapshot.Observe(fixture.Id, "desktop", "desktop", fixture.StartTime.ToFileTimeUtc());
            var desktop = ProcessWindowCloser.FindUpdatedDesktop(snapshot) ?? throw new InvalidOperationException("Missing tray desktop");
            var pending = new UpdatedDesktopExit(snapshot);
            var previous = new PackageApplicationProcesses();
            previous.Observe(fixture.Id, "desktop", "desktop");
            True(ProcessWindowCloser.FindUpdatedDesktop(previous) is null, "An old package window is not the updated desktop");
            True(ProcessWindowCloser.RequestClose([fixture.Id]) >= 1, "The updated desktop receives a normal close");
            Equal("hidden", await fixture.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5)), "Close hides the tray window");
            True(!fixture.HasExited, "The tray desktop still blocks relaunch after WM_CLOSE");
            True(ProcessWindowCloser.RequestUpdateExit(desktop with { Created = desktop.Created + 1 }, snapshot) != 0,
                "PID reuse prevents a shutdown request");
            True(pending.TryRequest(TimeSpan.Zero, snapshot) is null, "The normal close gets time to finish");
            var grace = ManagedCodexUpdateRecoveryPolicy.WindowCloseGrace;
            var result = pending.TryRequest(grace, snapshot);
            Equal("queried", await fixture.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5)), "The app is asked to exit");
            True(pending.TryRequest(grace, snapshot) is null, "A tray exit is requested only once");
            if (veto)
            {
                True(result != 0 && !fixture.HasExited, "A desktop veto prevents shutdown");
                return;
            }
            Equal(0, result, "Restart Manager accepts the isolated tray process");
            await fixture.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
            Equal(0, fixture.ExitCode, "The tray desktop exits cooperatively before managed relaunch");
        }
        finally
        {
            if (!fixture.HasExited) fixture.Kill(entireProcessTree: true);
        }
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool PostMessageW(IntPtr window, uint message, UIntPtr wp, IntPtr lp);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern uint RegisterWindowMessageW(string name);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, UIntPtr wp, IntPtr lp, uint flags, uint timeout, out UIntPtr result);
}
