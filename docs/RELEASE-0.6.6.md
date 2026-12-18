# Codex Script Loader 0.6.6

修复 Windows 版 Codex 更新后驻留系统托盘，导致 Loader 无法重新连接或再次启动的问题。已在 Windows x64 上连续两次通过真实更新验证，更新后的 Codex 版本分别为 26.1212.5555.0 和 26.1215.2850.0。

## 更新后会看到什么

如果新版 Codex 恢复了原连接，Loader 会直接重连。若等待 20 秒后原端口仍未恢复，Loader 会请求关闭窗口。此时你可能先看到一个没有插件的窗口，随后看到重新启动并加载插件的窗口。

关闭窗口 5 秒后，如果新版主进程仍在后台，Loader 会核对应用包、可执行文件、窗口归属和进程启动时间，再通过 Windows 重启管理器请求一次正常退出。应用可以拒绝该请求。若出现等待提示，请保存工作，从系统托盘退出 Codex，并保留提示窗口。Loader 会在确认退出后自动启动 Codex。手动启动 Loader 遇到后台驻留时也会继续等待。

桌面兼容性检查现在能识别独立的 `webview.asar`，避免漏扫前端文件而误报。

通过 Loader 检查更新，或退出 Codex 后运行匹配的 Windows x64 或 Arm64 安装器。手动部署可用对应的便携 ZIP。现有插件和设置无需迁移。

## English

This release fixes reconnection and startup failures when Codex stays in the Windows system tray after an update. Recovery succeeded through two consecutive desktop updates on Windows x64, to 26.1212.5555.0 and 26.1215.2850.0.

Loader reconnects directly if Codex restores its managed connection. If the port is still missing after 20 seconds, Loader asks the windows to close. You may briefly see Codex without plugins before Loader relaunches it with plugins enabled.

If the updated desktop stays open for another five seconds, Loader verifies the package, executable, window owner and process creation time. It then asks Windows Restart Manager for a normal shutdown once. Codex can decline. If prompted, save your work, leave the prompt open and quit Codex from the system tray. Loader restarts Codex once it has fully exited. Manual Loader startup also waits for a tray-resident desktop to exit.

The desktop compatibility check now scans a separate `webview.asar` when present, avoiding false alarms from an empty renderer scan.

Check for updates in Loader, or quit Codex and run the Windows x64 or Arm64 installer. Matching portable ZIPs are available for manual deployment. Existing plugins and settings need no migration.

[Full Changelog](https://github.com/JHees/codex-script-loader/compare/v0.6.5...v0.6.6)
