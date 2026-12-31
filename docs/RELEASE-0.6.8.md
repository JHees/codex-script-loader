# Codex Script Loader 0.6.8

在 **Codex 设置 → Script-Loader → 设置 → 语言** 中，可以统一切换 Loader 和兼容插件的界面语言。默认跟随 Codex，无需重新启动。

## 新增

- 可选简体中文、英语、日语、韩语、西班牙语、法语、德语和巴西葡萄牙语。手动选择会保存在本地，并同步到共享本地存储的窗口。
- 插件可以通过[设置接口](https://github.com/JHees/codex-script-loader/blob/v0.6.8/docs/PLUGIN_SPEC.md#shared-interface-language)提供多语言标题和说明，并在语言切换时更新界面。

## 兼容性与升级

各插件自行提供翻译。此选项不改变 Codex 自身的语言、聊天内容或 Windows 安装程序的语言。已有插件和配置无需迁移。

在 Loader 中检查更新，或退出 Codex 后运行适合设备的 Windows x64 或 Arm64 安装程序。手动部署可选对应的便携 ZIP。

## English

Choose a shared interface language for Loader and compatible plugins under **Codex Settings → Script-Loader → Settings → Language**. The default follows Codex. Changes take effect without a restart.

### New

- Choose Simplified Chinese, English, Japanese, Korean, Spanish, French, German or Brazilian Portuguese. Windows that share local storage also share the saved preference.
- Plugins can use the [settings API](https://github.com/JHees/codex-script-loader/blob/v0.6.8/docs/PLUGIN_SPEC.md#shared-interface-language) to supply localized titles and descriptions and refresh their controls when the language changes.

### Compatibility and upgrade

Each plugin supplies its own translations. The setting leaves the Codex interface, chat content and Windows installer language unchanged. Existing plugins and preferences need no migration.

Check for updates in Loader, or quit Codex and run the Windows x64 or Arm64 installer for your device. Use the matching portable ZIP for manual deployment.

[Full Changelog](https://github.com/JHees/codex-script-loader/compare/v0.6.7...v0.6.8)
