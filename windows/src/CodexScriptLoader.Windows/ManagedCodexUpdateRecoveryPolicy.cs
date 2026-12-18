using CodexScriptLoader.Interop;

namespace CodexScriptLoader.Windows;

/// <summary>
/// Bounds how long update recovery waits for Codex's own relaunch to expose the
/// inherited CDP endpoint. Newer Codex versions relaunch the updated package
/// with their own updater arguments, which drops the managed debugging
/// switches, so waiting for the inherited port alone can leave the Loader
/// permanently degraded. After the bounded wait the Loader asks the updated
/// app to close normally and relaunches it under management.
/// </summary>
internal static class ManagedCodexUpdateRecoveryPolicy
{
    /// <summary>Time the updated app gets to restore the inherited endpoint.</summary>
    internal static readonly TimeSpan InheritedEndpointWait = TimeSpan.FromSeconds(20);

    /// <summary>Maximum time spent waiting for a normal window close.</summary>
    internal static readonly TimeSpan UnmanagedCloseTimeout = TimeSpan.FromSeconds(20);

    internal static readonly TimeSpan WindowCloseGrace = TimeSpan.FromSeconds(5);

    internal const string RestartingMessage =
        "Codex restarted without restoring the managed connection. Waiting for the desktop app to exit before relaunch.";

    internal const string CloseCodexMessage =
        "Codex is still running without the managed connection. Choose Quit or Exit in the app or its system tray menu. Loader will then relaunch it.";

    internal static bool ShouldTakeOver(TimeSpan elapsed, int blockingProcessCount, bool takeoverAttempted) =>
        !takeoverAttempted && blockingProcessCount > 0 && elapsed >= InheritedEndpointWait;

    internal static bool ShouldRelaunch(TimeSpan elapsed, int blockingProcessCount, bool takeoverAttempted, bool packageUpgraded) =>
        blockingProcessCount == 0 && (takeoverAttempted || (packageUpgraded && elapsed >= InheritedEndpointWait));

    internal static async Task WaitForStartupExitAsync(Func<CancellationToken, Task<bool>> waitForExit,
        Action showPrompt, CancellationToken cancellationToken)
    {
        if (await waitForExit(cancellationToken).ConfigureAwait(false)) return;
        showPrompt();
        while (!await waitForExit(cancellationToken).ConfigureAwait(false))
            cancellationToken.ThrowIfCancellationRequested();
    }
}

// Pin the window owner before WM_CLOSE can hide or destroy its window. A
// replacement desktop must never inherit an earlier shutdown request.
internal sealed class UpdatedDesktopExit
{
    private ProcessWindowCloser.DesktopProcess? target;

    internal UpdatedDesktopExit(PackageApplicationProcesses processes)
    {
        target = ProcessWindowCloser.FindUpdatedDesktop(processes);
    }

    internal int? TryRequest(TimeSpan sinceClose, PackageApplicationProcesses processes)
    {
        if (target is not { } desktop || sinceClose < ManagedCodexUpdateRecoveryPolicy.WindowCloseGrace) return null;
        target = null;
        if (sinceClose >= ManagedCodexUpdateRecoveryPolicy.UnmanagedCloseTimeout) return null;
        return ProcessWindowCloser.RequestUpdateExit(desktop, processes);
    }
}
