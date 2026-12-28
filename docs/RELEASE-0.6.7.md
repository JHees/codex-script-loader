# Codex Script Loader 0.6.7

在 Windows 上将 Codex 本地聊天或 ChatGPT 项目聊天单独打开到新窗口时，Loader 现在会在该窗口自动加载已启用的插件。头像浮层和全局听写窗口仍不加载插件。

## 多窗口修复

- 带任务信息的插件命令会匹配对应会话，优先选择当前可见且有焦点的匹配窗口。如果仍无法确定目标，命令会停止执行。
- 不带任务信息的命令在只有一个受管窗口时使用该窗口。有多个窗口时，Loader 会选择唯一的主窗口。如果找不到唯一的主窗口，命令会返回 `RENDERER_UNAVAILABLE`。
- Windows 恢复日志、诊断摘要和导出的诊断文本只显示目标窗口类型，省略含有项目和会话标识的页面地址。

## 升级

在 Loader 中检查更新，或退出 Codex 后运行对应的 Windows x64 或 Arm64 安装程序。手动部署可使用对应的便携 ZIP。现有插件和设置无需迁移。

## English

On Windows, opening a local Codex chat or a ChatGPT project chat in a separate window now loads your enabled plugins in that window. Avatar overlays and global dictation windows remain excluded.

### Multi-window fixes

- Commands with task context target the matching conversation. Loader prefers a focused, visible match and stops if the target remains ambiguous.
- Commands without task context use the only managed window when there is just one. With multiple windows, Loader selects the main window and returns `RENDERER_UNAVAILABLE` if it cannot identify exactly one.
- Windows recovery logs, diagnostic summaries and exported diagnostics now show the window type and omit the page URL containing project and conversation identifiers.

### Upgrade

Check for updates in Loader, or quit Codex and run the Windows x64 or Arm64 installer for your device. Use the corresponding portable ZIP for manual deployment. Existing plugins and settings need no migration.

[Full Changelog](https://github.com/JHees/codex-script-loader/compare/v0.6.6...v0.6.7)
