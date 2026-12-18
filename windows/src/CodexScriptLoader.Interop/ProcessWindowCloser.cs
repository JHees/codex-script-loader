using System.Runtime.InteropServices;
using System.Text;

namespace CodexScriptLoader.Interop;

/// <summary>
/// Requests a normal window-manager close for unmanaged Codex processes. The
/// application receives WM_CLOSE exactly as if the user clicked its close
/// button, so it can persist state and exit on its own terms; no process is
/// terminated.
/// </summary>
public static class ProcessWindowCloser
{
    private const uint WmClose = 0x0010;
    private const uint GetWindowOwner = 0x0004;

    private delegate bool EnumWindowsProc(IntPtr window, IntPtr parameter);

    // RM_UNIQUE_PROCESS contains a DWORD and a FILETIME (two DWORDs).
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    public readonly record struct DesktopProcess(int Id, long Created);

    public static DesktopProcess? FindUpdatedDesktop(PackageApplicationProcesses processes)
    {
        var owners = new HashSet<int>();
        var name = new StringBuilder(128);
        var complete = EnumWindows((window, parameter) =>
        {
            _ = GetWindowThreadProcessId(window, out var owner);
            if (processes.CurrentImageStartTimes.ContainsKey(owner) && GetWindow(window, GetWindowOwner) == IntPtr.Zero &&
                GetClassNameW(window, name, name.Capacity) > 0 && name.ToString() == "Chrome_WidgetWin_1")
                owners.Add(owner);
            return true;
        }, IntPtr.Zero);
        if (!complete || owners.Count != 1) return null;
        var id = owners.Single();
        return new(id, processes.CurrentImageStartTimes[id]);
    }

    // Register only this process instance, never files, services or the entire family.
    // No RmForceShutdown and no RmRestart: Loader owns the next managed activation.
    public static int RequestUpdateExit(DesktopProcess desktop, PackageApplicationProcesses remaining)
    {
        if (!remaining.CurrentImageStartTimes.TryGetValue(desktop.Id, out var created) || created != desktop.Created)
            return 1168; // ERROR_NOT_FOUND
        var result = RmStartSession(out var session, 0, new StringBuilder(33));
        if (result != 0) return result;
        try
        {
            result = RmRegisterResources(session, 0, IntPtr.Zero, 1, in desktop, 0, IntPtr.Zero);
            return result == 0 ? RmShutdown(session, 0, IntPtr.Zero) : result;
        }
        finally { _ = RmEndSession(session); }
    }

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int RmStartSession(out uint session, uint flags, StringBuilder key);
    [DllImport("rstrtmgr.dll")]
    private static extern int RmRegisterResources(uint session, uint files, IntPtr names, uint count, in DesktopProcess process, uint services, IntPtr serviceNames);
    [DllImport("rstrtmgr.dll")]
    private static extern int RmShutdown(uint session, uint flags, IntPtr callback);
    [DllImport("rstrtmgr.dll")]
    private static extern int RmEndSession(uint session);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetClassNameW(IntPtr window, StringBuilder name, int count);

    public static int RequestClose(IReadOnlyCollection<int> processIds)
    {
        ArgumentNullException.ThrowIfNull(processIds);
        if (processIds.Count == 0) return 0;
        var targets = processIds.ToHashSet();
        var requested = 0;
        _ = EnumWindows((window, parameter) =>
        {
            _ = GetWindowThreadProcessId(window, out var owner);
            if (!targets.Contains(owner)) return true;
            // Owned dialogs belong to a top-level window that receives its own close.
            if (GetWindow(window, GetWindowOwner) != IntPtr.Zero) return true;
            if (PostMessageW(window, WmClose, IntPtr.Zero, IntPtr.Zero)) requested++;
            return true;
        }, IntPtr.Zero);
        return requested;
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr parameter);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);
    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PostMessageW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
}
