# Codex Script Loader 0.6.5

修复了 Windows 版 Codex 26.1209.5187.0 中从插件直接打开设置页时跳转失败的问题。

## 修复

当设置窗口尚未打开时，Loader 现在能识别新版 Codex 的导航事件，打开原生设置并切换到插件已注册的页面。旧版导航方式继续可用。若找到多个可能的导航入口，Loader 会停止跳转，避免打开错误的页面。

通过 Loader 检查更新，或退出 Codex 后运行适合 Windows x64 或 Arm64 的安装器。手动部署可选对应的便携 ZIP。插件和设置无需迁移。

## English

This release fixes plugin shortcuts that could fail to open their settings pages in Codex Desktop for Windows 26.1209.5187.0.

When Settings is closed, Loader now recognizes the updated navigation event, opens native Settings and selects the plugin's registered page. Older desktop builds remain supported. If several navigation handlers match, Loader stops before opening a page.

Check for updates in Loader, or exit Codex and run the Windows x64 or Arm64 installer. A matching portable ZIP is available for manual deployment. Existing plugins and settings need no migration.

[Full Changelog](https://github.com/JHees/codex-script-loader/compare/v0.6.4...v0.6.5)
