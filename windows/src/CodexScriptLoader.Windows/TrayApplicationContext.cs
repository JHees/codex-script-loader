using CodexScriptLoader.Core;

namespace CodexScriptLoader.Windows;

internal sealed class LoaderApplicationContext : ApplicationContext
{
    private readonly SingleInstanceCoordinator instance;
    private readonly LiveSupervisor supervisor;
    private readonly JsonlLogger logger;
    private readonly string? launcherReadyPipeName;
    private readonly HandoffCandidateOptions? candidate;
    private readonly OnlineUpdateManager updateManager;
    private readonly Control dispatcher = new();
    private DiagnosticsForm? diagnostics;
    private Form? exitPrompt;

    public LoaderApplicationContext(SingleInstanceCoordinator instance, LiveSupervisor supervisor, JsonlLogger logger, string? launcherReadyPipeName, HandoffCandidateOptions? candidate)
    {
        this.instance = instance;
        this.supervisor = supervisor;
        this.logger = logger;
        this.launcherReadyPipeName = launcherReadyPipeName;
        this.candidate = candidate;
        updateManager = new OnlineUpdateManager(
            paths: LoaderPaths.ForProduction(),
            logger,
            SwitchHostAsync,
            launchInstaller: InstallWithShutdownAsync);
        supervisor.UpdateManager = updateManager;
        dispatcher.CreateControl();

        supervisor.StateChanged += snapshot => Post(() => ApplySnapshot(snapshot));
        supervisor.ManagedCodexExited += reason => Post(() => HandleManagedCodexExit(reason));
        supervisor.PackagePickerAsync = PickPluginPackageAsync;
        instance.CommandReceived += command => Post(() => HandleInstanceCommand(command));
        instance.HostCommandReceived = supervisor.InvokeHostCommandAsync;
        if (candidate is null) instance.StartServer();
        dispatcher.BeginInvoke(async () => await StartAsync());
    }

    private async Task StartAsync()
    {
        try
        {
            // Codex 26.1021 can take longer on first start after a Store update.
            // Let the launcher return as soon as the host is alive, not only after
            // CDP injection completes.
            await LauncherHealthSignal.SendAsync(launcherReadyPipeName, CancellationToken.None);
            if (candidate is null)
            {
                await supervisor.StartAsync(CancellationToken.None);
                await updateManager.InitializeAsync(CancellationToken.None);
            }
            else
            {
                await updateManager.InitializeAsync(CancellationToken.None);
                await HostHandoffCoordinator.RunCandidateAsync(candidate, LoaderPaths.ForProduction(), supervisor, instance, logger, CancellationToken.None);
                try { await updateManager.RefreshTransactionStateAsync(CancellationToken.None, preserveTerminalState: true); }
                catch (Exception exception) when (exception is IOException or System.Text.Json.JsonException) { logger.Warn("update-status-restore-failed", new { message = JsonlLogger.Redact(exception.Message) }); }
            }
            _ = updateManager.StartAfterHealthyAsync(CancellationToken.None);
        }
        catch (Exception exception)
        {
            logger.Error("background-startup-failed", exception);
            MessageBox.Show(
                $"{JsonlLogger.Redact(exception.Message)}{Environment.NewLine}{Environment.NewLine}Diagnostics were written to the Loader log directory.",
                "Codex Script Loader could not start",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
            ExitThread();
        }
    }

    private Task SwitchHostAsync(StagedUpdate staged, CancellationToken cancellationToken) =>
        HostHandoffCoordinator.SwitchAsync(staged, LoaderPaths.ForProduction(), supervisor, instance, logger, () => Post(ExitThread), cancellationToken);

    private async Task InstallWithShutdownAsync(string installer, CancellationToken cancellationToken)
    {
        var start = new System.Diagnostics.ProcessStartInfo(installer)
        {
            UseShellExecute = true,
            WindowStyle = System.Diagnostics.ProcessWindowStyle.Normal,
            Arguments = $"/WAITPID={Environment.ProcessId}",
        };
        using var process = System.Diagnostics.Process.Start(start)
            ?? throw new InvalidOperationException("The installer could not be started.");
        await supervisor.CloseForInstallerAsync(cancellationToken);
        Post(ExitThread);
    }

    private void ApplySnapshot(DiagnosticSnapshot snapshot)
    {
        if (snapshot.State == LoaderState.WaitingForCodexExit)
        {
            if (exitPrompt is null)
            {
                var chinese = System.Globalization.CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh";
                exitPrompt = new Form
                {
                    Text = "Codex Script Loader",
                    StartPosition = FormStartPosition.CenterScreen,
                    FormBorderStyle = FormBorderStyle.FixedDialog,
                    MaximizeBox = false,
                    ClientSize = new Size(460, 142),
                    Padding = new Padding(16),
                };
                var cancel = new Button
                {
                    Text = chinese ? "取消并退出 Loader" : "Cancel and exit Loader",
                    Dock = DockStyle.Bottom,
                    Height = 32,
                };
                cancel.Click += (_, _) => exitPrompt?.Close();
                exitPrompt.FormClosed += (_, args) =>
                {
                    if (args.CloseReason == CloseReason.UserClosing && supervisor.State == LoaderState.WaitingForCodexExit)
                        ExitThread();
                };
                exitPrompt.Controls.Add(new Label
                {
                    Dock = DockStyle.Fill,
                    Text = chinese
                        ? "Codex 仍在后台运行。请先保存工作，再右键单击系统托盘中的 Codex 图标，选择“退出”。Loader 会自动重新启动 Codex 并恢复连接。"
                        : "Codex is still running. Save your work, then right-click the Codex icon in the system tray and choose Quit or Exit. Loader will automatically restart Codex and reconnect.",
                });
                exitPrompt.Controls.Add(cancel);
                exitPrompt.Show();
            }
        }
        else
        {
            exitPrompt?.Dispose();
            exitPrompt = null;
        }
        if (diagnostics is { IsDisposed: false })
        {
            diagnostics.UpdateSnapshot(snapshot, logger.CurrentPath);
        }
    }

    private async Task ReloadAsync()
    {
        try
        {
            await supervisor.ReloadAsync(CancellationToken.None);
        }
        catch (Exception exception)
        {
            MessageBox.Show(JsonlLogger.Redact(exception.Message), "Script reload failed", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private void ShowDiagnostics()
    {
        if (diagnostics is null || diagnostics.IsDisposed)
        {
            diagnostics = new DiagnosticsForm();
            diagnostics.ExitRequested += (_, _) => ExitThread();
        }
        diagnostics.UpdateSnapshot(supervisor.Snapshot, logger.CurrentPath);
        if (!diagnostics.Visible)
        {
            diagnostics.Show();
        }

        diagnostics.WindowState = FormWindowState.Normal;
        diagnostics.Activate();
    }

    private void HandleInstanceCommand(string command)
    {
        if (supervisor.State == LoaderState.WaitingForCodexExit && exitPrompt is { IsDisposed: false })
        {
            if (command != "ReloadScripts")
            {
                exitPrompt.WindowState = FormWindowState.Normal;
                exitPrompt.Activate();
            }
            return;
        }
        if (command == "ReloadScripts")
        {
            _ = ReloadAsync();
        }
        else
        {
            ShowDiagnostics();
        }
    }

    private void HandleManagedCodexExit(ManagedCodexExitReason reason)
    {
        if (reason == ManagedCodexExitReason.PackageUpdated)
        {
            _ = RecoverAfterCodexUpdateAsync();
            return;
        }

        ExitThread();
    }

    private async Task RecoverAfterCodexUpdateAsync()
    {
        try
        {
            logger.Info("codex-update-recovery-started");
            if (!await supervisor.RecoverAfterUpdateAsync(CancellationToken.None)) return;
            logger.Info("codex-update-recovery-succeeded", new
            {
                package = supervisor.Snapshot.PackageFullName,
                activationProcessId = supervisor.Snapshot.ActivationProcessId,
            });
        }
        catch (Exception exception)
        {
            logger.Error("codex-update-recovery-failed", exception);
            supervisor.ReportRecoveryFailure($"Codex update recovery failed: {JsonlLogger.Redact(exception.Message)}");
        }
    }

    private void Post(Action action)
    {
        if (!dispatcher.IsDisposed)
        {
            dispatcher.BeginInvoke(action);
        }
    }

    private async Task<string?> PickPluginPackageAsync(bool archive, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var completion = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var registration = cancellationToken.Register(() => completion.TrySetCanceled(cancellationToken));
        dispatcher.BeginInvoke(() =>
        {
            try
            {
                if (archive)
                {
                    using var dialog = new OpenFileDialog
                    {
                        Title = "Select a Script-Loader plugin ZIP",
                        Filter = "Plugin ZIP (*.zip)|*.zip",
                        CheckFileExists = true,
                        Multiselect = false,
                    };
                    completion.TrySetResult(dialog.ShowDialog() == DialogResult.OK ? dialog.FileName : null);
                }
                else
                {
                    using var dialog = new FolderBrowserDialog
                    {
                        Description = "Select a Script-Loader plugin folder containing manifest.json",
                        UseDescriptionForTitle = true,
                        ShowNewFolderButton = false,
                    };
                    completion.TrySetResult(dialog.ShowDialog() == DialogResult.OK ? dialog.SelectedPath : null);
                }
            }
            catch (Exception exception)
            {
                completion.TrySetException(exception);
            }
        });
        return await completion.Task.ConfigureAwait(false);
    }

    protected override void ExitThreadCore()
    {
        supervisor.PackagePickerAsync = null;
        exitPrompt?.Dispose();
        diagnostics?.Dispose();
        dispatcher.Dispose();
        base.ExitThreadCore();
    }
}
