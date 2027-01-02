# Windows 版 Codex 用户数据目录 / Codex user data directory on Windows

[简体中文](#简体中文) · [English](#english)

## 简体中文

默认情况下，Loader 沿用 Codex 选择的 Chromium 用户数据目录。只有需要指定其他路径时，才需要在 `launch-options.json` 中填写 `userDataDir`。Loader 会在启动 Codex 时传入 `--user-data-dir`，无需修改快捷方式。

### 1. 选择已有目录

保存工作，完全退出 Codex（包括系统托盘），等 Loader 退出。要保留已有设置，请选择原来存放数据的目录。下面的例子应填写 `D:\Codex Profiles\Work`，到 `Default` 的上一级为止。

```text
D:\Codex Profiles\Work\
├── Local State
└── Default\
    ├── Local Storage\
    └── IndexedDB\
```

选择一个已有的空目录会让 Codex 从新的 Chromium 配置开始，原有设置可能暂时看不到。Loader 不会创建该目录或迁移数据。该选项不会改变 `CODEX_HOME`、Loader 的插件目录或 Codex 的安装位置。

**如果 Microsoft Store 版 Codex 迁移过磁盘**，在文件资源管理器中打开 `%LOCALAPPDATA%\Packages`，找到名称以 `OpenAI.Codex_` 开头的包目录。以下步骤以一台运行 Codex `26.1218.20922.0` 的电脑为例，其他安装的目录结构可能不同。

在包目录中打开 PowerShell，运行以下只读命令查看 `LocalCache` 是否指向其他位置。

```powershell
(Get-Item -LiteralPath .\LocalCache -Force).Target
```

- 如果输出了目录联接（Junction）的目标路径，从该路径继续打开 `Roaming\Codex\web\Codex`。目标路径已包含 `LocalCache`。
- 如果没有输出且 `LocalCache` 是普通文件夹，从包目录打开 `LocalCache\Roaming\Codex\web\Codex`。

确认当前文件夹直接包含原来的 `Default`，再从地址栏复制完整路径。Loader 只检查路径是否为绝对路径且目录是否存在，无法识别选错的目录层级。如果找不到原有数据，请先保留默认配置。

### 2. 设置或更换路径

1. 按 **Win + R**，输入 `%LOCALAPPDATA%\CodexScriptLoader` 并回车。安装版和便携版在同一 Windows 账户下共用这个文件夹。首次运行前若文件夹尚不存在，可在 `%LOCALAPPDATA%` 下新建 `CodexScriptLoader` 文件夹。
2. 新建或打开 `launch-options.json`，按下面的格式保存为 UTF-8。确认文件名没有多出 `.txt`。插件的 `config.json` 无需修改。
3. 将 `userDataDir` 的值替换成已有目录的绝对路径。以后更换目录时，只需修改这一个值。路径中的空格和中文可直接保留。

```json
{
  "userDataDir": "D:/Codex Profiles/Work"
}
```

使用反斜杠时，同一路径写成 `"D:\\Codex Profiles\\Work"`。只填写路径，省去 `--user-data-dir=` 前缀。Loader 不会展开路径中的 `%LOCALAPPDATA%` 等环境变量。

### 3. 验证或恢复默认

- 用支持此选项的 `CodexScriptLoader.exe` 启动 Codex。Loader 的 **Restart Codex** 也会重新读取配置。重载插件或接回已运行的进程不会切换目录。Codex 更新时自行重启可能不会保留此参数。
- 在任务管理器的“详细信息”中显示“命令行”列，检查 Codex 主进程的 `--user-data-dir` 是否指向目标目录。再改一项可识别的设置，完全退出并通过同一 Loader 重开，确认这项设置是否保留。
- **启动报错时**，检查 JSON 拼写、重复字段、文件占用和目录是否存在。配置无效时 Loader 会停止本次启动。若设置看起来丢失，请先核对路径层级，保留原有数据。
- **要恢复默认**，完全退出后将 `launch-options.json` 改为 `{}` 或移走该文件，再通过 Loader 启动。省略 `userDataDir`、设为 `null` 或填入空白字符串也会使用默认目录。切回默认目录不会合并两个目录的数据。

## English

By default, Codex chooses the Chromium user data directory. To override it, set `userDataDir` in `launch-options.json`. Loader passes `--user-data-dir` to Codex at launch. Your shortcut can stay unchanged.

### 1. Choose an existing directory

Save your work, quit Codex completely (including the system tray) and wait for Loader to exit. To keep your existing settings, choose the directory that contains your original `Default` folder. In this example, use `D:\Codex Profiles\Work`.

```text
D:\Codex Profiles\Work\
├── Local State
└── Default\
    ├── Local Storage\
    └── IndexedDB\
```

Choosing an existing empty directory starts a fresh Chromium profile, so your previous settings may appear missing. Loader does not create the directory or migrate data. This option leaves `CODEX_HOME`, the Loader plugins folder and the Codex installation location unchanged.

**If you moved the Microsoft Store app to another drive**, open `%LOCALAPPDATA%\Packages` in File Explorer and find the package folder starting with `OpenAI.Codex_`. The steps below use the layout observed on one machine running Codex `26.1218.20922.0`. Other installations may differ.

Open PowerShell in the package folder and use this read-only command to check whether `LocalCache` points elsewhere.

```powershell
(Get-Item -LiteralPath .\LocalCache -Force).Target
```

- If the command prints a junction target, open `Roaming\Codex\web\Codex` under that path. The target already includes `LocalCache`.
- If there is no output and `LocalCache` is a regular folder, open `LocalCache\Roaming\Codex\web\Codex` under the package folder.

Verify that the folder directly contains your original `Default` folder and copy the full path from the address bar. Loader checks for an absolute path to an existing directory, so it cannot detect a wrong directory level. Keep the default configuration if you cannot locate the original data.

### 2. Set or change the path

1. Press **Win + R**, enter `%LOCALAPPDATA%\CodexScriptLoader` and press Enter. Installed and portable copies share this folder for the same Windows account. If it does not exist yet, create a `CodexScriptLoader` folder under `%LOCALAPPDATA%`.
2. Create or open `launch-options.json`. Save it as UTF-8 with the contents below. Check for an accidental `.txt` extension. Leave the plugin file `config.json` unchanged.
3. Replace the value of `userDataDir` with the absolute path to your existing directory. To switch later, edit just this value. Spaces and Unicode characters are supported.

```json
{
  "userDataDir": "D:/Codex Profiles/Work"
}
```

With backslashes, the same path is `"D:\\Codex Profiles\\Work"`. Enter only the path, omitting the `--user-data-dir=` prefix. Loader does not expand environment variables such as `%LOCALAPPDATA%` in the value.

### 3. Verify or restore the default

- Start Codex using a build of `CodexScriptLoader.exe` that supports this option. Loader's **Restart Codex** also reads the configuration again. Reloading plugins or reconnecting to a running process cannot switch directories. Codex may drop the argument when it restarts itself during an update.
- Show the **Command line** column on the **Details** tab in Task Manager. Check that the main Codex process has `--user-data-dir` pointing to your directory. Change a recognizable setting, quit completely and reopen through the same Loader to see whether it persisted.
- **If launch fails**, check the JSON spelling, duplicate fields, file locks and whether the directory exists. Invalid options stop the launch. If settings appear missing, check the directory level before changing any data.
- **To restore the default**, quit completely, replace the contents of `launch-options.json` with `{}` or move the file aside, then launch through Loader again. An omitted, `null` or blank `userDataDir` also selects the default. Switching back does not merge data between directories.
