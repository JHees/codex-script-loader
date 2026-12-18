using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace CodexScriptLoader.Interop;

public sealed record PackageProcessTerminationResult(
    IReadOnlyList<int> MatchedProcessIds,
    IReadOnlyList<int> TerminatedProcessIds,
    IReadOnlyDictionary<int, int> FailureCodes);

public sealed class PackageApplicationProcesses
{
    private readonly List<int> applicationIds = [];
    internal Dictionary<int, long> CurrentImageStartTimes { get; } = [];
    public IReadOnlyList<int> ProcessIds => applicationIds;
    public int FamilyCount { get; private set; }
    public int UnresolvedCount { get; private set; }
    public int BlockingCount => applicationIds.Count + UnresolvedCount;

    internal void Observe(int processId, string? processImage, string? applicationImage, long? currentImageStartTime = null)
    {
        FamilyCount++;
        if (processImage is null || applicationImage is null) UnresolvedCount++;
        else if (string.Equals(processImage, applicationImage, StringComparison.OrdinalIgnoreCase))
        {
            applicationIds.Add(processId);
            if (currentImageStartTime.HasValue) CurrentImageStartTimes[processId] = currentImageStartTime.Value;
        }
    }
}

public static class ProcessIdentity
{
    private const uint ProcessTerminate = 0x0001;
    private const uint ProcessQueryLimitedInformation = 0x1000;
    private const uint Th32csSnapProcess = 0x00000002;
    private const int AppModelErrorNoPackage = 15700;
    private const int ErrorInvalidParameter = 87;
    private static readonly IntPtr InvalidHandleValue = new(-1);

    public static string? TryGetPackageFamilyName(int processId)
    {
        var process = OpenProcess(ProcessQueryLimitedInformation, false, checked((uint)processId));
        if (process == IntPtr.Zero)
        {
            return null;
        }

        try
        {
            return TryGetPackageFamilyName(process);
        }
        finally
        {
            CloseHandle(process);
        }
    }

    public static PackageProcessTerminationResult TerminateProcessesByPackageFamily(string packageFamilyName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(packageFamilyName);
        var matched = FindProcessesByPackageFamily(packageFamilyName)
            .Where(processId => processId != Environment.ProcessId)
            .Distinct()
            .Order()
            .ToArray();
        var terminated = new List<int>();
        var failures = new Dictionary<int, int>();
        foreach (var processId in matched)
        {
            var process = OpenProcess(ProcessQueryLimitedInformation | ProcessTerminate, false, checked((uint)processId));
            if (process == IntPtr.Zero)
            {
                var error = Marshal.GetLastWin32Error();
                if (error != ErrorInvalidParameter)
                {
                    failures[processId] = error;
                }

                continue;
            }

            try
            {
                var currentFamily = TryGetPackageFamilyName(process);
                if (!string.Equals(currentFamily, packageFamilyName, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                if (TerminateProcess(process, 0))
                {
                    terminated.Add(processId);
                }
                else
                {
                    var error = Marshal.GetLastWin32Error();
                    if (error != ErrorInvalidParameter)
                    {
                        failures[processId] = error;
                    }
                }
            }
            finally
            {
                CloseHandle(process);
            }
        }

        return new PackageProcessTerminationResult(matched, terminated, failures);
    }

    private static string? TryGetPackageFamilyName(IntPtr process)
    {
        uint length = 0;
        var result = GetPackageFamilyName(process, ref length, null);
        if (result == AppModelErrorNoPackage)
        {
            return null;
        }

        if (result != 122)
        {
            return null;
        }

        var builder = new StringBuilder(checked((int)length));
        result = GetPackageFamilyName(process, ref length, builder);
        return result == 0 ? builder.ToString() : null;
    }

    public static IReadOnlyList<int> FindProcessesByPackageFamily(string packageFamilyName)
    {
        var results = new List<int>();
        VisitPackageProcesses(packageFamilyName, (id, _) => results.Add(id));
        return results;
    }

    public static PackageApplicationProcesses FindApplicationProcesses(CodexPackageIdentity application)
    {
        var snapshot = new PackageApplicationProcesses();
        var declaredImages = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
        var packageName = new StringBuilder(256);
        var imageName = new StringBuilder(32768);
        VisitPackageProcesses(application.PackageFamilyName, (id, handle) =>
        {
            uint nameLength = (uint)packageName.Capacity;
            uint imageLength = (uint)imageName.Capacity;
            if (GetPackageFullName(handle, ref nameLength, packageName) != 0 ||
                !QueryFullProcessImageNameW(handle, 0, imageName, ref imageLength))
            {
                snapshot.Observe(id, null, null);
                return;
            }
            // Resolve the manifest for this process's version. Old and new packages may overlap.
            var fullName = packageName.ToString();
            if (!declaredImages.TryGetValue(fullName, out var executable))
            {
                executable = PackageDiscovery.FindApplicationExecutable(fullName, application.ApplicationId);
                declaredImages.Add(fullName, executable);
            }
            // Read creation time from the same handle used to verify package and executable.
            var current = string.Equals(fullName, application.PackageFullName, StringComparison.OrdinalIgnoreCase);
            snapshot.Observe(id, imageName.ToString(), executable,
                current && GetProcessTimes(handle, out var created, out _, out _, out _) ? created : null);
        });
        return snapshot;
    }

    private static void VisitPackageProcesses(string packageFamilyName, Action<int, IntPtr> visit)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(packageFamilyName);
        var snapshot = CreateToolhelp32Snapshot(Th32csSnapProcess, 0);
        if (snapshot == InvalidHandleValue)
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Process snapshot failed.");
        }

        try
        {
            var entry = new ProcessEntry32 { Size = checked((uint)Marshal.SizeOf<ProcessEntry32>()) };
            if (!Process32First(snapshot, ref entry))
            {
                return;
            }

            do
            {
                var processId = checked((int)entry.ProcessId);
                var process = OpenProcess(ProcessQueryLimitedInformation, false, entry.ProcessId);
                if (process != IntPtr.Zero)
                {
                    try
                    {
                        if (string.Equals(TryGetPackageFamilyName(process), packageFamilyName, StringComparison.OrdinalIgnoreCase))
                            visit(processId, process);
                    }
                    finally { CloseHandle(process); }
                }

                entry.Size = checked((uint)Marshal.SizeOf<ProcessEntry32>());
            }
            while (Process32Next(snapshot, ref entry));
        }
        finally
        {
            CloseHandle(snapshot);
        }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry32
    {
        public uint Size;
        public uint Usage;
        public uint ProcessId;
        public IntPtr DefaultHeapId;
        public uint ModuleId;
        public uint Threads;
        public uint ParentProcessId;
        public int PriorityClassBase;
        public uint Flags;

        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string ExecutableFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint processId);

    [DllImport("kernel32.dll")]
    private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetPackageFamilyName(IntPtr process, ref uint packageFamilyNameLength, StringBuilder? packageFamilyName);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetPackageFullName(IntPtr process, ref uint packageFullNameLength, StringBuilder packageFullName);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder imageName, ref uint length);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry32 processEntry);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry32 processEntry);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
}
