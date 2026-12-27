using System.Text;
using CodexScriptLoader.Core;

namespace CodexScriptLoader.Windows;

internal sealed class DiagnosticsForm : Form
{
    private readonly TextBox content;
    private readonly Button exportButton;
    private readonly Button exitButton;

    public event EventHandler? ExitRequested;

    public DiagnosticsForm()
    {
        Text = "Codex Script Loader Diagnostics";
        Width = 760;
        Height = 560;
        StartPosition = FormStartPosition.CenterScreen;
        ShowInTaskbar = true;
        var commands = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            Height = 44,
            FlowDirection = FlowDirection.RightToLeft,
            Padding = new Padding(8),
        };
        exportButton = new Button
        {
            Text = "Export redacted diagnostics…",
            AutoSize = true,
        };
        exportButton.Click += (_, _) => ExportDiagnostics();
        exitButton = new Button
        {
            Text = "Exit Loader",
            AutoSize = true,
        };
        exitButton.Click += (_, _) => ExitRequested?.Invoke(this, EventArgs.Empty);
        commands.Controls.Add(exportButton);
        commands.Controls.Add(exitButton);
        content = new TextBox
        {
            Dock = DockStyle.Fill,
            Multiline = true,
            ReadOnly = true,
            ScrollBars = ScrollBars.Both,
            WordWrap = false,
            Font = new Font(FontFamily.GenericMonospace, 9),
            BackColor = SystemColors.Window,
        };
        Controls.Add(content);
        Controls.Add(commands);
    }

    public void UpdateSnapshot(DiagnosticSnapshot snapshot, string logPath) =>
        content.Text = FormatSnapshot(snapshot, logPath);

    internal static string FormatSnapshot(DiagnosticSnapshot snapshot, string logPath)
    {
        var builder = new StringBuilder();
        builder.AppendLine($"Loader version: {snapshot.LoaderVersion}");
        builder.AppendLine($"State: {snapshot.State}");
        builder.AppendLine($"Signature: {snapshot.SignatureStatus}");
        builder.AppendLine($"Started: {snapshot.StartedAt:O}");
        builder.AppendLine($"Last injection: {snapshot.LastInjectionAt:O}");
        builder.AppendLine($"Package full name: {snapshot.PackageFullName ?? "<not discovered>"}");
        builder.AppendLine($"Package family: {snapshot.PackageFamilyName ?? "<not discovered>"}");
        builder.AppendLine($"AUMID: {snapshot.AppUserModelId ?? "<not discovered>"}");
        builder.AppendLine($"Activation PID: {snapshot.ActivationProcessId?.ToString() ?? "<none>"}");
        builder.AppendLine(snapshot.Cdp is { } cdp
            ? $"CDP: {cdp.Address}:{cdp.Port}; owner={cdp.OwnerPid}; target={CodexRendererUrl.Classify(cdp.TargetUrl)}"
            : "CDP: <not verified>");
        builder.AppendLine($"Log: {RedactPath(logPath)}");
        builder.AppendLine($"Last error: {JsonlLogger.Redact(snapshot.LastError ?? "<none>")}");
        builder.AppendLine();
        builder.AppendLine("Scripts:");
        foreach (var script in snapshot.Scripts)
        {
            builder.AppendLine($"- {script.Id} {script.Version}; sha256-{script.Hash}; permission={script.PermissionResult}; lifecycle={script.LifecycleResult}; error={script.ErrorCode ?? "none"}");
        }

        return builder.ToString();
    }

    private void ExportDiagnostics()
    {
        using var dialog = new SaveFileDialog
        {
            Title = "Export redacted diagnostics",
            Filter = "Text files (*.txt)|*.txt|All files (*.*)|*.*",
            FileName = $"codex-script-loader-diagnostics-{DateTime.UtcNow:yyyyMMdd-HHmmss}.txt",
            AddExtension = true,
            DefaultExt = "txt",
        };
        if (dialog.ShowDialog(this) != DialogResult.OK)
        {
            return;
        }

        File.WriteAllText(dialog.FileName, content.Text, new UTF8Encoding(false));
        MessageBox.Show(this, "The redacted diagnostic snapshot was exported.", "Diagnostics exported", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    private static string RedactPath(string path)
    {
        var profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        return string.IsNullOrWhiteSpace(profile) ? path : path.Replace(profile, "[user-profile]", StringComparison.OrdinalIgnoreCase);
    }
}
