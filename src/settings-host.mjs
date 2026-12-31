const SETTINGS_HOST_VERSION = "0.6.8";

/*
 * Renderer-only settings host inspired by b-nnett/codex-plusplus.
 * The loader owns navigation and page mounting; plugins only register a page.
 */
function installSettingsHost(version) {
  const runtime = globalThis.__codexScriptLoader;
  if (!runtime) return;
  // Monochrome mask derived from windows/branding/png/CodexScriptLoader-512.png.
  // Using the approved mark as a mask keeps the sidebar icon aligned with
  // Codex's currentColor-based system settings icons in light and dark themes.
  const loaderBrandMask = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAYAAACNiR0NAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAEYSURBVDhP7dK9K4ZhFMfxj1LkJQMp5CULEjYZFH+ASZn8DwaDyWSRySSLyWgQk1UGYhIZDLIgWQwmyUtXnXJ39eh5PKN8l7vfOdc517nu3+GvUIs21OeJakmNrnCD1jxZLUd4w2ye+C018d3GA2ayfMX04hIDoQ9whjE0ZWfL0oNn7IZewCO6sYFrNGQ1P9KBJ+yEnsI7JkM34xgXaCnUlSS5eYu9Qmwd94WGibRGpzgp/OOSpGe8YLMQm48Ji7HEFu7KNUyM4BUroeuwhg8MRyxd8hkGVcR4FCyFTk9M06xiKHJzWU1ZkhmpcCImSUYt4jAaV8VgOLmPczSiMz/0G7owGnu3jOnYxapJ0/ShHf1hWNrTf775Amv8Ll/zMvAfAAAAAElFTkSuQmCC";
  const implementationRevision = "settings-language-17";
  const current = runtime.settingsHost;
  if (current?.version === version && current?.implementationRevision === implementationRevision) {
    current.start();
    return;
  }
  try { current?.stop?.(); } catch {}
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    runtime.settingsHost = {
      version,
      implementationRevision,
      start() {},
      registerPage() { throw new Error("settings pages require a renderer DOM"); },
      registerSection() { throw new Error("settings sections require a renderer DOM"); },
      snapshot() { return { version, pageCount: 0, sectionCount: 0, activeId: null, mounted: false }; },
      stop() {},
    };
    return;
  }

  const pages = new Map();
  const sections = new Map();
  let observer = null;
  let scanTimer = 0;
  let sidebarRoot = null;
  let pagesGroup = null;
  let panelHost = null;
  let panelSurface = null;
  let activeId = null;
  const restoredUiState = runtime.settingsUiState && typeof runtime.settingsUiState === "object" ? runtime.settingsUiState : null;
  let pendingActiveId = typeof restoredUiState?.activeId === "string" ? restoredUiState.activeId : null;
  let restoreHandler = null;
  let activeTeardown = null;
  let managedPlugins = [];
  let managementRefreshTimer = 0;
  let openingPage = null;
  let stopped = false;

  const languageNames = { zh: "简体中文", en: "English", ja: "日本語", ko: "한국어", es: "Español", fr: "Français", de: "Deutsch", pt: "Português (Brasil)" };
  const languageKey = "codex-script-loader:settings:language";
  function readLanguage() {
    try {
      const value = globalThis.localStorage?.getItem(languageKey);
      if (Object.hasOwn(languageNames, value)) return value;
    } catch {}
    return "auto";
  }

  function resolveLanguage(preference) {
    if (preference !== "auto") return preference;
    const lang = document.documentElement.lang || globalThis.navigator?.language || "en";
    const code = lang.toLowerCase().split(/[-_]/)[0];
    return Object.hasOwn(languageNames, code) ? code : "en";
  }

  let preference = readLanguage();
  let locale = resolveLanguage(preference);
  let languageObserver;
  const languageListeners = new Set();
  function notifyLanguage(entry) {
    try { entry.onLanguageChange?.(locale); }
    catch (error) { console.warn("[codex-script-loader/settings] language callback failed", error); }
  }
  function applyLanguage(next) {
    if (stopped) return;
    const resolved = resolveLanguage(next);
    if (next === preference && resolved === locale) return;
    const changed = resolved !== locale;
    preference = next;
    locale = resolved;
    if (changed) {
      for (const entry of [...pages.values(), ...sections.values()]) notifyLanguage(entry);
      for (const listener of languageListeners) listener();
    }
    const currentPage = activeId;
    const scrollTop = panelSurface?.scrollTop;
    sync();
    if (currentPage && activeId === currentPage && (changed || currentPage === loaderEntry.id)) {
      activate(currentPage, { languageChange: true });
      if (panelSurface && scrollTop != null) panelSurface.scrollTop = scrollTop;
    }
  }
  function onLanguageStored(event) {
    if (event.key === languageKey || event.key === null) applyLanguage(readLanguage());
  }

  function localizedEntry(entry) {
    const title = entry.titles?.[locale] || entry.titles?.en || entry.title;
    const description = entry.descriptions?.[locale] ?? entry.descriptions?.en ?? entry.description;
    return { ...entry, title, description };
  }

  function languagePicker(labels) {
    const card = settingsCard();
    const field = valueRow(labels.language, labels.languageHint);
    field.value.textContent = "";
    const select = document.createElement("select");
    select.dataset.codexLoaderSettings = "language";
    select.setAttribute("aria-label", labels.language);
    select.style.cssText = "max-width:100%;padding:6px 10px;font:inherit;color:inherit;background:var(--color-background-primary,Canvas);border:1px solid var(--color-border-default,color-mix(in srgb,currentColor 18%,transparent));border-radius:8px;cursor:pointer";
    for (const [value, name] of Object.entries({ auto: labels.follow, ...languageNames })) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = name;
      if (value !== "auto") option.lang = value;
      select.appendChild(option);
    }
    select.value = preference;
    select.addEventListener("change", () => {
      const next = select.value;
      if (next !== "auto" && !Object.hasOwn(languageNames, next)) return;
      try {
        if (next === "auto") globalThis.localStorage.removeItem(languageKey);
        else globalThis.localStorage.setItem(languageKey, next);
        if (readLanguage() !== next) throw new Error("Language preference was not saved");
      } catch {
        select.value = preference;
        select.setCustomValidity(labels.saveError);
        select.reportValidity();
        select.setCustomValidity("");
        return;
      }
      applyLanguage(next);
      panelHost?.querySelector('[data-codex-loader-settings="language"]')?.focus({ preventScroll: true });
    });
    field.value.appendChild(select);
    card.appendChild(field.row);
    return card;
  }

  const compact = (value) => String(value || "").replace(/\s+/g, " ").trim();

  function visibleBox(element) {
    if (!(element instanceof HTMLElement) || !element.isConnected) return null;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return null;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? rect : null;
  }

  function findSidebar() {
    // Chat titles can contain settings words; only native navigation identifies this surface.
    const selector = "nav[aria-label='设置'],nav[aria-label='Settings'],nav:has([data-settings-panel-slug]),[role='navigation']:has([data-settings-panel-slug]),aside:has([data-settings-panel-slug])";
    const candidates = Array.from(document.querySelectorAll(selector)).filter((node) =>
      node instanceof HTMLElement && !node.closest("[data-codex-loader-settings]") && visibleBox(node),
    );
    return candidates.find((node) => !candidates.some((other) => other !== node && node.contains(other))) || null;
  }

  function findContentArea(sidebar) {
    const explicitAside = sidebar.closest("aside");
    const explicitShell = explicitAside?.parentElement;
    if (explicitShell) {
      const main = explicitShell.querySelector("[data-app-shell-focus-area='main']");
      if (main instanceof HTMLElement) return main;
      const explicitMain = Array.from(explicitShell.children).find((child) => child !== explicitAside && child instanceof HTMLElement);
      if (explicitMain instanceof HTMLElement) return explicitMain;
    }
    let parent = sidebar.parentElement;
    while (parent) {
      for (const child of parent.children) {
        if (!(child instanceof HTMLElement) || child === sidebar || child.contains(sidebar)) continue;
        const rect = child.getBoundingClientRect();
        if (rect.width > 300 && rect.height > 200) return child;
      }
      parent = parent.parentElement;
    }
    return null;
  }

  function findNativePageSurface(content) {
    if (panelSurface?.isConnected && content.contains(panelSurface)) return panelSurface;
    const settingsBody = content.querySelector('[class~="group/settings"]');
    if (settingsBody?.parentElement?.classList.contains("overflow-y-auto")) return settingsBody.parentElement;
    const candidates = Array.from(content.querySelectorAll("div")).filter((node) => {
      if (!(node instanceof HTMLElement) || node.dataset.codexLoaderSettings) return false;
      const className = String(node.className || "");
      return className.includes("overflow-y-auto") && className.includes("p-panel") && node.querySelector("h1");
    });
    return candidates.find((node) => visibleBox(node)) || candidates[0] || null;
  }

  function findNativePageTemplate(surface) {
    const children = Array.from(surface?.children || []).filter((node) => node instanceof HTMLElement && !node.dataset.codexLoaderSettings);
    return children.find((node) => node.classList.contains("group/settings")) || children.find((node) => node.querySelector("h1")) || null;
  }

  function pageIcon() {
    return '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" class="icon-sm inline-block align-middle" aria-hidden="true"><path d="M5 3h7l3 3v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M12 3v3a1 1 0 0 0 1 1h2" stroke="currentColor" stroke-width="1.5"/><path d="M7 11h6M7 14h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
  }

  function moreActionsIcon() {
    return '<svg width="21" height="21" viewBox="0 0 21 21" fill="none" xmlns="http://www.w3.org/2000/svg" class="icon-xs" aria-hidden="true"><path d="M15.6981 9.04712C16.5255 9.04712 17.1959 9.71781 17.1961 10.5452C17.1961 11.3727 16.5256 12.0442 15.6981 12.0442C14.8706 12.0442 14.2 11.3727 14.2 10.5452C14.2002 9.71781 14.8707 9.04712 15.6981 9.04712Z" fill="currentColor"></path><path d="M4.69806 9.04712C5.52546 9.04712 6.19691 9.71781 6.19708 10.5452C6.19708 11.3727 5.52557 12.0442 4.69806 12.0442C3.8707 12.044 3.20001 11.3726 3.20001 10.5452C3.20019 9.71792 3.87081 9.04729 4.69806 9.04712Z" fill="currentColor"></path><path d="M10.2003 9.04712C11.0276 9.0473 11.6982 9.71792 11.6984 10.5452C11.6984 11.3726 11.0277 12.044 10.2003 12.0442C9.37284 12.0442 8.70132 11.3727 8.70132 10.5452C8.7015 9.71781 9.37295 9.04712 10.2003 9.04712Z" fill="currentColor"></path></svg>';
  }

  function helpIcon() {
    return '<svg width="16" height="16" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" class="icon-xs" aria-hidden="true"><path d="M16.585 10C16.585 6.3632 13.6368 3.41504 10 3.41504C6.3632 3.41504 3.41504 6.3632 3.41504 10C3.41504 13.6368 6.3632 16.585 10 16.585C13.6368 16.585 16.585 13.6368 16.585 10ZM17.915 10C17.915 14.3713 14.3713 17.915 10 17.915C5.62867 17.915 2.08496 14.3713 2.08496 10C2.08496 5.62867 5.62867 2.08496 10 2.08496C14.3713 2.08496 17.915 5.62867 17.915 10Z" fill="currentColor"></path><path d="M9.81735 11.5962C9.3582 11.5962 9.08812 11.2829 9.08812 10.84V10.7643C9.08812 10.1269 9.41762 9.7056 10.055 9.33288C10.7519 8.91695 10.9625 8.64686 10.9625 8.1499C10.9625 7.62053 10.552 7.25321 9.9578 7.25321C9.42843 7.25321 9.07191 7.51249 8.89906 7.99325C8.76401 8.33896 8.52093 8.49021 8.19142 8.49021C7.76469 8.49021 7.5 8.22552 7.5 7.81499C7.5 7.58271 7.55402 7.37745 7.66205 7.17218C8.00776 6.45915 8.87205 6 10.0334 6C11.5675 6 12.5993 6.84267 12.5993 8.10128C12.5993 8.91695 12.2049 9.47333 11.4433 9.92167C10.7248 10.3376 10.5628 10.5699 10.4926 11.0236C10.4115 11.3856 10.2009 11.5962 9.81735 11.5962ZM9.82816 14C9.342 14 8.94767 13.6273 8.94767 13.1519C8.94767 12.6766 9.342 12.3038 9.82816 12.3038C10.3197 12.3038 10.714 12.6766 10.714 13.1519C10.714 13.6273 10.3197 14 9.82816 14Z" fill="currentColor"></path></svg>';
  }

  function loaderIcon() {
    return `<span data-codex-loader-brand-icon class="icon-sm inline-block shrink-0 align-middle" style="width:20px;height:20px;background-color:currentColor;mask-image:url(&quot;${loaderBrandMask}&quot;);-webkit-mask-image:url(&quot;${loaderBrandMask}&quot;);mask-position:center;-webkit-mask-position:center;mask-repeat:no-repeat;-webkit-mask-repeat:no-repeat;mask-size:20px 20px;-webkit-mask-size:20px 20px" aria-hidden="true"></span>`;
  }

  function groupHeader(text) {
    const header = document.createElement("div");
    header.className = "px-row-x pt-3 pb-1 flex items-center justify-between gap-2 text-[11px] font-medium uppercase tracking-wider text-token-description-foreground select-none";
    const label = document.createElement("span");
    label.className = "truncate";
    label.textContent = text;
    header.appendChild(label);
    return header;
  }

  function sidebarButton(entry) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.codexLoaderSettings = `nav:${entry.id}`;
    button.setAttribute("aria-label", entry.title);
    button.className = "focus-visible:outline-token-border relative px-row-x py-row-y cursor-interaction shrink-0 items-center overflow-hidden rounded-lg text-left text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50 gap-2 flex w-full hover:bg-token-list-hover-background font-normal";
    const inner = document.createElement("div");
    inner.className = "flex min-w-0 items-center text-base gap-2 flex-1 text-token-foreground";
    inner.innerHTML = `${entry.iconSvg || pageIcon()}<span class="truncate"></span>`;
    inner.lastElementChild.textContent = entry.title;
    button.appendChild(inner);
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      activate(entry.id);
    });
    entry.navButton = button;
    return button;
  }

  function pluginEntries() {
    const enabledOwners = new Set(managedPlugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.id));
    const entries = [...pages.values()].filter((entry) => enabledOwners.has(entry.ownerId)).map(localizedEntry);
    const byOwner = new Map();
    for (const entry of sections.values()) {
      if (!enabledOwners.has(entry.ownerId)) continue;
      const list = byOwner.get(entry.ownerId) || [];
      list.push(localizedEntry(entry));
      byOwner.set(entry.ownerId, list);
    }
    for (const [ownerId, list] of byOwner) {
      const manifest = list[0].manifest;
      entries.push({
        id: `${ownerId}:sections`,
        ownerId,
        title: manifest.name || ownerId,
        description: manifest.description || "",
        iconSvg: null,
        render(root) {
          const cleanups = [];
          root.className = "flex flex-col gap-10";
          for (const section of list) {
            const block = settingsSection(section.title);
            const titleStack = block.querySelector('[data-codex-loader-settings="section-title-stack"]');
            if (section.description) {
              const description = document.createElement("div");
              description.className = "text-sm text-secondary";
              description.textContent = section.description;
              titleStack?.appendChild(description);
            }
            const body = document.createElement("div");
            block.appendChild(body);
            root.appendChild(block);
            const cleanup = section.render(body, { locale });
            if (typeof cleanup === "function") cleanups.push(cleanup);
          }
          return (...args) => cleanups.reverse().forEach((cleanup) => { try { cleanup(...args); } catch {} });
        },
      });
    }
    const representedOwners = new Set(entries.map((entry) => entry.ownerId));
    for (const plugin of managedPlugins) {
      if (!plugin.enabled || plugin.settingsMode !== "page" || representedOwners.has(plugin.id)) continue;
      const pageId = plugin.settingsPageId || "main";
      const id = `${plugin.id}:${pageId}`;
      entries.push({
        id,
        ownerId: plugin.id,
        title: plugin.settingsPageTitle || plugin.name || plugin.id,
        description: plugin.description || "",
        iconSvg: null,
        render(root) {
          const labels = loaderLabels();
          root.className = "flex flex-col";
          root.style.gap = "20px";
          const card = settingsCard();
          const row = valueRow(labels.pluginUnavailableTitle, labels.pluginUnavailableDescription);
          row.value.textContent = labels.statusLabel(plugin.status);
          card.appendChild(row.row);
          const actions = document.createElement("div");
          actions.className = "flex items-center justify-end gap-2";
          actions.style.cssText = "padding:15px 20px;border-top:1px solid var(--color-border-default,color-mix(in srgb,currentColor 11%,transparent));";
          const action = actionButton(plugin.enabled ? labels.reload : labels.enable);
          action.addEventListener("click", async () => {
            action.disabled = true;
            pendingActiveId = id;
            try {
              if (plugin.enabled) await requestBridge("reload_plugins", { ids: [plugin.id] });
              else await requestBridge("set_plugin_enabled", { id: plugin.id, enabled: true });
              await refreshManagedPlugins();
              setTimeout(() => activate(id), 120);
            } catch (error) {
              row.value.textContent = String(error?.message || error);
              row.value.className = "min-w-0 shrink-0 truncate text-right text-token-charts-red";
            } finally {
              action.disabled = false;
            }
          });
          actions.appendChild(action);
          card.appendChild(actions);
          root.appendChild(card);
        },
      });
    }
    return entries.sort((left, right) => left.title.localeCompare(right.title));
  }

  async function requestBridge(command, payload = {}) {
    const bridge = globalThis.__codexScriptLoaderHostBridge;
    if (!bridge || typeof bridge.request !== "function") throw new Error(loaderLabels().bridgeUnavailable);
    return bridge.request(command, payload);
  }

  async function refreshManagedPlugins() {
    try {
      const plugins = await requestBridge("list_plugins", {});
      managedPlugins = Array.isArray(plugins) ? plugins : [];
      scheduleSync();
      return managedPlugins;
    } catch {
      // A missing reply says nothing about whether a plugin was removed.
      // Keep its registered settings visible until a fresh list arrives.
      scheduleSync();
      return managedPlugins;
    }
  }

  function loaderLabels() {
    if (cachedLabels?.locale !== locale) cachedLabels = { locale, ...labelsFor(locale) };
    return cachedLabels;
  }

  let cachedLabels;
  function labelsFor(locale) {
    if (locale === "zh") {
      return {
        language: "语言", follow: "跟随 Codex", languageHint: "应用于 Loader 和支持语言切换的插件。",
        saveError: "无法保存语言设置。", autoUpdateDetail: "兼容更新可在后台完成，需要退出安装时会等待你的确认。",
        showMore: "显示更多", showLess: "收起", savedInstructions: "插件说明（已有草稿）",
        runtime: "概览",
        diagnostics: "诊断",
        loaderGroup: "Script-Loader",
        aboutLoader: "为 Codex 桌面端添加你需要的功能。在这里安装、更新和管理插件，让常用工具融入日常工作。",
        aboutAuthor: "由 JHees 开发 · MIT 开源",
        aboutPlugins: "用插件拓展你的工作方式",
        aboutBetterUi: "给项目分色、随时查看额度，在 Markdown 中直接阅读公式。把常用的界面与会话工具放在手边。",
        aboutBridge: "让 Chat 帮你审方案，让 Codex 负责实现与验证。在同一段协作中讨论思路、跟进结果。",
        aboutSupport: "用得顺手的话，欢迎点个 Star，让更多人发现这些工具。你的反馈和贡献，也会让它们变得更好。",
        aboutSource: "源码与文档",
        aboutFeedback: "反馈问题",
        viewRepository: "了解插件 ↗",
        loader: "运行状态",
        loaderDescription: "Loader 已连接到 Codex，可以管理插件脚本。",
        targets: "Codex 页面",
        targetsDescription: "当前可以加载脚本的 Codex 页面数量",
        enabledScripts: "已加载脚本",
        enabledScriptsDescription: "当前由 Loader 管理并运行的脚本数量",
        lastReload: "上次重载",
        lastReloadDescription: "最近一次应用脚本更新的时间",
        safeMode: "安全模式",
        safeModeDescription: "开启后暂停加载所有插件脚本",
        recentError: "最近错误",
        recentErrorDescription: "本次运行中最近记录的错误",
        updates: "更新",
        updateDescription: "从稳定通道检查并后台升级 Script-Loader；Codex、当前任务和页面保持打开。",
        currentVersion: "当前版本",
        channel: "更新通道",
        stable: "稳定版",
        lastChecked: "上次检查",
        availableVersion: "可用版本",
        updateState: "更新状态",
        autoUpdate: "自动升级",
        autoUpdateDescription: "启动并进入可用状态后自动检查、校验和切换 Loader 宿主。",
        checkUpdate: "检查更新",
        installUpdate: "立即升级",
        cancelUpdate: "取消下载",
        installerRequired: "此版本需要安装器升级",
        installerDownload: "下载安装包",
        installerInstall: "退出并安装",
        installerReady: "安装包已校验，等待确认",
        installerHint: "此更新需要关闭 Codex 和 Loader。先下载安装包，确认后再退出安装。",
        installerLegacyHint: "当前版本请从发布页下载安装包，退出 Codex 和 Loader 后安装。",
        installerConfirm: version => `将退出 Codex 和 Loader，并打开 ${version} 安装向导。正在执行的任务会中断，请先保存工作。安装后可从向导重新打开 Loader。`,
        installerStarting: "正在退出并打开安装向导…",
        notChecked: "尚未检查更新",
        upToDate: "已是最新版本",
        updateTo: version => `更新到 ${version}`,
        releaseNotes: "更新说明",
        manualDownload: "发布页 / 手动下载",
        updateNotice(version) { return `正在升级 Script-Loader 到 ${version}，Codex 将保持打开。`; },
        updateSucceeded(version) { return `Script-Loader 已升级到 ${version}。`; },
        updateRolledBack(version) { return `升级失败，已继续使用 ${version}。`; },
        updateError(code, fallback) {
          return ({
            windowsTlsCredentials: "Windows 安全网络连接不可用；请检查卡巴斯基的加密连接扫描或 GitHub 例外规则。",
            timeout: "连接 GitHub 超时，请稍后重试。",
            networkOrPackage: "无法检查或校验更新，请查看 Loader 日志后重试。",
            handoffRolledBack: "新宿主接管失败，当前版本已恢复运行。",
          })[code] || fallback || "更新失败。";
        },
        updateStatus(status) {
          return ({ idle: "已是最新", checking: "正在检查", available: "有可用更新", downloading: "正在下载", verifying: "正在校验", staging: "正在准备", switching: "正在切换宿主", succeeded: "升级成功", failed: "升级失败", rolledBack: "已回滚" })[status] || "未知";
        },
        scripts: "脚本操作",
        plugins: "插件",
        pluginsDescription: "添加、启用、重载和移除本地 renderer 插件。",
        addArchive: "安装插件 ZIP",
        addGitHub: "从 GitHub 安装",
        githubUrl: "GitHub 仓库或 Release 链接",
        githubHelp: "粘贴公开仓库、指定版本的 Release 或 Release ZIP 链接（支持 alpha/beta）。Loader 会下载并校验 ZIP 和同名 SHA-256 文件，然后显示权限供你确认。请仅安装你信任的发布者提供的插件。",
        githubContinue: "获取安装包",
        githubAsset: "选择插件 ZIP",
        githubAssetHelp: "此 Release 包含多个安装包，请选择要安装的插件。",
        githubSource: "发布来源",
        reloadAll: "重载插件",
        checkPluginUpdates: "检查插件更新",
        pluginAutoUpdate: "自动更新",
        pluginAutoUpdateDescription: "发现新版本后自动下载、校验并更新此插件。",
        pluginUpdates: "插件更新",
        pluginEnableDescription: "决定插件是否随 Loader 加载，并显示它提供的设置页面。",
        pluginCheckUpdate: "检查更新",
        pluginRetryUpdate: "检查更新",
        pluginCheckingUpdate: "检查中…",
        pluginUpdating: "更新中…",
        pluginChecked: "已检查",
        pluginCheckFailed: "检查失败",
        pluginUpdateDetails: "更新详情",
        pluginReleaseNotes: "更新说明",
        pluginReleaseNotesUnavailable: "未提供 GitHub 更新来源",
        close: "关闭",
        pluginBundledUpdate: "随 Loader 更新",
        pluginUnsupportedUpdate: "未提供更新源",
        moreActions: "更多操作",
        pluginAutoUpdateEnabled: "已开启",
        pluginAutoUpdateDisabled: "已关闭",
        pluginAutoUpdateInline(value) { return `自动更新：${value}`; },
        enablePluginAutoUpdate: "开启自动更新",
        disablePluginAutoUpdate: "关闭自动更新",
        pluginRuntimeEnabled: "已启用",
        pluginRuntimeDisabled: "已禁用",
        pluginRunning: "运行中",
        pluginNotRunning: "未运行",
        pluginUpdateFailedTitle: "无法连接 GitHub Release",
        pluginLastChecked(value) { return `上次检查：${value}`; },
        pluginCheckingAll(count) { return `正在检查 ${count} 个插件…`; },
        pluginCheckingOne(name) { return `正在检查 ${name}…`; },
        pluginUpdateSummary(checked, available, failed) {
          if (!checked) return "没有声明更新源的插件。";
          if (failed) return `插件更新检查完成：${available} 个可更新，${failed} 个检查失败。`;
          if (available) return `插件更新检查完成：${available} 个插件可以更新。`;
          return `插件更新检查完成：${checked} 个插件均为最新。`;
        },
        pluginUpdateNow: "更新",
        pluginUpdateCancel: "取消下载",
        pluginUpdateConfirmTitle: "确认插件更新",
        pluginUpdateConfirm: "确认更新",
        pluginUpdateAvailable(version) { return `可更新至 ${version}`; },
        pluginUpdateState(status) {
          return ({ unsupported: "不支持", idle: "尚未检查", checking: "检查中", upToDate: "已是最新", available: "有新版本", downloading: "下载中", verifying: "校验中", awaitingConfirmation: "等待确认", waitingForEnable: "等待启用", waitingForRenderer: "等待 Codex 页面", installing: "替换中", reloading: "重载中", succeeded: "更新成功", rolledBack: "已回滚", failed: "更新失败" })[status] || "未知";
        },
        pluginPermissionIncrease(values) { return `新增权限：${values.join(", ")}`; },
        pluginLocalChanges: "检测到本地修改；继续会覆盖本地文件。",
        pluginEnableFirst: "请先启用插件，以便更新后验证运行状态。",
        noPlugins: "还没有安装插件。",
        builtIn: "内置",
        local: "本地",
        legacy: "旧版规范",
        version: "版本",
        reloadOne: "重新加载",
        documentation: "说明",
        remove: "移除",
        installTitle: "安装插件",
        installEnabled: "安装并启用",
        installDisabled: "仅安装",
        replacePackage: "替换并更新（保留启用状态）",
        replaceNotice(version) { return `将替换已安装版本 ${version}，包含本地修改；失败时回滚。`; },
        bundledSkill(name) { return `随包 skill：${name}，与插件一起管理，无需另行安装。`; },
        skillState(name, status) { return `随包 skill ${name} · ${{ linked: "已就绪", inactive: "未启用", conflict: "存在冲突", unavailable: "宿主不支持" }[status] || status}`; },
        cancel: "取消",
        permissions: "权限",
        settingsSupport: "设置页面",
        settingsPage: "提供设置页面",
        settingsNone: "没有设置页面",
        settingsLegacy: "未声明",
        removeTitle: "移除插件？",
        removeDescription: "插件将停止运行，并从已安装插件列表中移除。",
        restartSection: "Codex",
        restartTitle: "重启 Codex",
        restartDescription: "关闭并重新打开由 Loader 管理的 Codex，然后重新加载已启用插件。未发送的输入可能丢失。",
        restart: "重启",
        restartConfirm: "重启并重新打开",
        restartDialogTitle: "现在重启 Codex？",
        restarting: "正在重启 Codex…",
        reloadTitle: "重新加载插件脚本",
        reloadDescription: "应用最新脚本文件，不刷新 Codex，也不中断当前对话。",
        reload: "重新加载",
        reloading: "正在重新加载…",
        checking: "正在检查 Loader 连接…",
        ready: "可以重新加载。",
        connected: "已连接",
        disconnected: "未连接",
        unavailable: "不可用",
        unknown: "未知",
        active: "已启用",
        off: "关闭",
        none: "无",
        never: "从未",
        noTarget: "没有可用的 Codex 页面。",
        sidecarDisconnected: "Loader 后台服务未连接。",
        bridgeUnavailable: "Loader 控制连接不可用",
        sidecarUnavailable: "Loader 后台服务未连接",
        reloadingStatus: "正在重新加载已启用的脚本…",
        reloadFailed: "脚本重载失败",
        settings: "设置",
        enable: "启用插件",
        pluginUnavailableTitle: "插件设置当前不可用",
        pluginUnavailableDescription: "插件已禁用或启动失败。启用或重载插件后会显示它提供的设置页面。",
        statusLabel(status) {
          return ({ running: "运行中", disabled: "已禁用", ready: "等待加载", failed: "启动失败", invalid: "包无效" })[status] || "未知";
        },
        reloadComplete(scriptCount, targetCount) {
          return `已重新加载 ${scriptCount} 个插件，已应用到 ${targetCount} 个 Codex 页面。`;
        },
      };
    }
    if (locale !== "en") return translatedLabels(locale);
    return {
      language: "Language", follow: "Follow Codex", languageHint: "Applies to Loader and plugins that support language switching.",
      saveError: "Could not save the language preference.", autoUpdateDetail: "Compatible updates run in the background. Installer updates wait for your confirmation.",
      showMore: "Show more", showLess: "Show less", savedInstructions: "Saved plugin instructions",
      runtime: "Overview",
      diagnostics: "Diagnostics",
      loaderGroup: "Script-Loader",
      aboutLoader: "Make Codex work your way. Install, update and manage plugins that bring the tools you need into your everyday workflow.",
      aboutAuthor: "Built by JHees · MIT licensed",
      aboutPlugins: "More ways to work with Codex",
      aboutBetterUi: "Color-code projects, keep an eye on usage and read formulas directly in Markdown. Keep everyday interface and conversation tools close at hand.",
      aboutBridge: "Have Chat review your approach while Codex implements and verifies it. Discuss ideas and follow the results in one ongoing collaboration.",
      aboutSupport: "Finding these tools useful? A Star helps others discover them. Your feedback and contributions help make them better.",
      aboutSource: "Source & docs",
      aboutFeedback: "Report an issue",
      viewRepository: "Explore plugin ↗",
      loader: "Status",
      loaderDescription: "Loader is connected to Codex and ready to manage plugin scripts.",
      targets: "Codex pages",
      targetsDescription: "Codex pages currently available for script loading",
      enabledScripts: "Loaded scripts",
      enabledScriptsDescription: "Scripts currently managed and running through Loader",
      lastReload: "Last reload",
      lastReloadDescription: "Most recent time script updates were applied",
      safeMode: "Safe mode",
      safeModeDescription: "Pauses all plugin scripts when enabled",
      recentError: "Recent error",
      recentErrorDescription: "Most recent error recorded during this run",
      updates: "Updates",
      updateDescription: "Check the stable channel and upgrade Script-Loader in the background while Codex, this task, and the current page stay open.",
      currentVersion: "Current version",
      channel: "Channel",
      stable: "Stable",
      lastChecked: "Last checked",
      availableVersion: "Available version",
      updateState: "Update status",
      autoUpdate: "Automatic updates",
      autoUpdateDescription: "Check, verify, and switch the Loader host after startup reaches a usable state.",
      checkUpdate: "Check for updates",
      installUpdate: "Update now",
      cancelUpdate: "Cancel download",
      installerRequired: "This version requires an installer upgrade",
      installerDownload: "Download installer",
      installerInstall: "Exit and install",
      installerReady: "Installer verified — ready to install",
      installerHint: "This update closes Codex and Loader. Download first, then confirm when you are ready to exit and install.",
      installerLegacyHint: "Download the installer from the release page, close Codex and Loader, then install it.",
      installerConfirm: version => `Codex and Loader will close and the ${version} setup wizard will open. Running tasks will be interrupted. Save your work first. You can reopen Loader from the wizard after installation.`,
      installerStarting: "Closing and opening setup…",
      notChecked: "Updates have not been checked",
      upToDate: "You're up to date",
      updateTo: version => `Update to ${version}`,
      releaseNotes: "Release notes",
      manualDownload: "Releases / manual download",
      updateNotice(version) { return `Updating Script-Loader to ${version}. Codex will stay open.`; },
      updateSucceeded(version) { return `Script-Loader was updated to ${version}.`; },
      updateRolledBack(version) { return `The update failed. Script-Loader is still using ${version}.`; },
      updateError(code, fallback) {
        return ({
          windowsTlsCredentials: "Windows secure networking is unavailable. Check Kaspersky encrypted-connection scanning or its GitHub exclusions.",
          timeout: "The GitHub connection timed out. Try again later.",
          networkOrPackage: "The update could not be checked or verified. Review the Loader log and try again.",
          handoffRolledBack: "The new host could not take over, so the current version was restored.",
        })[code] || fallback || "The update failed.";
      },
      updateStatus(status) {
        return ({ idle: "Up to date", checking: "Checking", available: "Update available", downloading: "Downloading", verifying: "Verifying", staging: "Preparing", switching: "Switching host", succeeded: "Updated", failed: "Update failed", rolledBack: "Rolled back" })[status] || "Unknown";
      },
      scripts: "Script actions",
      plugins: "Plugins",
      pluginsDescription: "Add, enable, reload, and remove local renderer plugins.",
      addArchive: "Install plugin ZIP",
      addGitHub: "Install from GitHub",
      githubUrl: "GitHub repository or Release link",
      githubHelp: "Paste a public repository, pinned Release, or Release ZIP link (including alpha/beta). Loader will download and verify the ZIP and its SHA-256 file, then ask you to confirm permissions. Only install plugins from publishers you trust.",
      githubContinue: "Get package",
      githubAsset: "Choose plugin ZIP",
      githubAssetHelp: "This Release contains multiple packages. Choose the plugin to install.",
      githubSource: "Release source",
      reloadAll: "Reload plugins",
      checkPluginUpdates: "Check plugin updates",
      pluginAutoUpdate: "Automatic update",
      pluginAutoUpdateDescription: "Download, verify, and install new versions of this plugin automatically.",
      pluginUpdates: "Plugin updates",
      pluginEnableDescription: "Load this plugin with Loader and show any settings page it provides.",
      pluginCheckUpdate: "Check for updates",
      pluginRetryUpdate: "Check for updates",
      pluginCheckingUpdate: "Checking…",
      pluginUpdating: "Updating…",
      pluginChecked: "Checked",
      pluginCheckFailed: "Check failed",
      pluginUpdateDetails: "Update details",
      pluginReleaseNotes: "Release notes",
      pluginReleaseNotesUnavailable: "No GitHub update source provided",
      close: "Close",
      pluginBundledUpdate: "Updated with Loader",
      pluginUnsupportedUpdate: "No update source",
      moreActions: "More actions",
      pluginAutoUpdateEnabled: "On",
      pluginAutoUpdateDisabled: "Off",
      pluginAutoUpdateInline(value) { return `Automatic update: ${value}`; },
      enablePluginAutoUpdate: "Turn on automatic updates",
      disablePluginAutoUpdate: "Turn off automatic updates",
      pluginRuntimeEnabled: "Enabled",
      pluginRuntimeDisabled: "Disabled",
      pluginRunning: "Running",
      pluginNotRunning: "Not running",
      pluginUpdateFailedTitle: "Could not reach GitHub Release",
      pluginLastChecked(value) { return `Last checked: ${value}`; },
      pluginCheckingAll(count) { return `Checking ${count} plugin${count === 1 ? "" : "s"}…`; },
      pluginCheckingOne(name) { return `Checking ${name}…`; },
      pluginUpdateSummary(checked, available, failed) {
        if (!checked) return "No installed plugin declares an update source.";
        if (failed) return `Plugin check complete: ${available} update${available === 1 ? "" : "s"} available, ${failed} failed.`;
        if (available) return `Plugin check complete: ${available} update${available === 1 ? "" : "s"} available.`;
        return `Plugin check complete: ${checked} plugin${checked === 1 ? " is" : "s are"} up to date.`;
      },
      pluginUpdateNow: "Update",
      pluginUpdateCancel: "Cancel download",
      pluginUpdateConfirmTitle: "Confirm plugin update",
      pluginUpdateConfirm: "Confirm update",
      pluginUpdateAvailable(version) { return `Update available: ${version}`; },
      pluginUpdateState(status) {
        return ({ unsupported: "Unsupported", idle: "Not checked", checking: "Checking", upToDate: "Up to date", available: "Update available", downloading: "Downloading", verifying: "Verifying", awaitingConfirmation: "Confirmation required", waitingForEnable: "Waiting for enable", waitingForRenderer: "Waiting for Codex renderer", installing: "Replacing", reloading: "Reloading", succeeded: "Updated", rolledBack: "Rolled back", failed: "Update failed" })[status] || "Unknown";
      },
      pluginPermissionIncrease(values) { return `New permissions: ${values.join(", ")}`; },
      pluginLocalChanges: "Local changes were detected. Continuing will overwrite local files.",
      pluginEnableFirst: "Enable the plugin first so Loader can verify the updated runtime.",
      noPlugins: "No plugins are installed yet.",
      builtIn: "Built in",
      local: "Local",
      legacy: "Legacy contract",
      version: "Version",
      reloadOne: "Reload",
      documentation: "Readme",
      remove: "Remove",
      installTitle: "Install plugin",
      installEnabled: "Install and enable",
      installDisabled: "Install only",
      replacePackage: "Replace and update (keep enable state)",
      replaceNotice(version) { return `Replaces installed version ${version}, including local edits. Failure rolls back.`; },
      bundledSkill(name) { return `Bundled skill: ${name}. Managed with the plugin; no separate installation.`; },
      skillState(name, status) { return `Bundled skill ${name} · ${status}`; },
      cancel: "Cancel",
      permissions: "Permissions",
      settingsSupport: "Settings",
      settingsPage: "Provides a settings page",
      settingsNone: "No settings page",
      settingsLegacy: "Not declared",
      removeTitle: "Remove plugin?",
      removeDescription: "The plugin will stop and be removed from the installed plugin list.",
      restartSection: "Codex",
      restartTitle: "Restart Codex",
      restartDescription: "Close and reopen the Loader-managed Codex, then load enabled plugins again. Unsent input may be lost.",
      restart: "Restart",
      restartConfirm: "Restart and reopen",
      restartDialogTitle: "Restart Codex now?",
      restarting: "Restarting Codex…",
      reloadTitle: "Reload plugin scripts",
      reloadDescription: "Apply the latest script files without refreshing Codex or interrupting the current chat.",
      reload: "Reload",
      reloading: "Reloading…",
      checking: "Checking Loader connection…",
      ready: "Ready to reload.",
      connected: "Connected",
      disconnected: "Disconnected",
      unavailable: "Unavailable",
      unknown: "Unknown",
      active: "Active",
      off: "Off",
      none: "None",
      never: "Never",
      noTarget: "No Codex page is available.",
      sidecarDisconnected: "The Loader background service is not connected.",
      bridgeUnavailable: "The Loader control connection is unavailable",
      sidecarUnavailable: "The Loader background service is not connected",
      reloadingStatus: "Reloading enabled scripts…",
      reloadFailed: "Script reload failed",
      settings: "Settings",
      enable: "Enable plugin",
      pluginUnavailableTitle: "Plugin settings are unavailable",
      pluginUnavailableDescription: "The plugin is disabled or failed to start. Enable or reload it to show the settings page it provides.",
      statusLabel(status) {
        return ({ running: "Running", disabled: "Disabled", ready: "Waiting", failed: "Failed", invalid: "Invalid package" })[status] || "Unknown";
      },
      reloadComplete(scriptCount, targetCount) {
        return `Reloaded ${scriptCount} plugin${scriptCount === 1 ? "" : "s"} across ${targetCount} Codex page${targetCount === 1 ? "" : "s"}.`;
      },
    };
  }

  function translatedLabels(locale) {
    // Kept inside the renderer entry so both hosts can inject one self-contained module.
    const column = ["ja", "ko", "es", "fr", "de", "pt"].indexOf(locale);
    const translations = {
      language: ["言語", "언어", "Idioma", "Langue", "Sprache", "Idioma"],
      follow: ["Codex に合わせる", "Codex 설정 따르기", "Seguir a Codex", "Utiliser la langue de Codex", "Wie in Codex", "Usar idioma do Codex"],
      languageHint: ["Loader と対応プラグインの表示言語です。", "Loader와 지원하는 플러그인에 적용됩니다.", "Se aplica a Loader y a los complementos compatibles.", "Pour Loader et les extensions compatibles.", "Gilt für Loader und unterstützte Plugins.", "Aplica-se ao Loader e aos plugins compatíveis."],
      saveError: ["言語を保存できませんでした。", "언어 설정을 저장할 수 없습니다.", "No se pudo guardar el idioma.", "Impossible d’enregistrer la langue.", "Sprache konnte nicht gespeichert werden.", "Não foi possível salvar o idioma."],
      settings: ["設定", "설정", "Ajustes", "Paramètres", "Einstellungen", "Configurações"],
      runtime: ["概要", "개요", "Resumen", "Vue d’ensemble", "Übersicht", "Visão geral"],
      diagnostics: ["診断", "진단", "Diagnóstico", "Diagnostic", "Diagnose", "Diagnóstico"],
      loader: ["状態", "상태", "Estado", "État", "Status", "Status"],
      targets: ["Codex のページ", "Codex 페이지", "Páginas de Codex", "Pages Codex", "Codex-Seiten", "Páginas do Codex"],
      enabledScripts: ["読み込み済みスクリプト", "로드한 스크립트", "Scripts cargados", "Scripts chargés", "Geladene Skripte", "Scripts carregados"],
      lastReload: ["前回の再読み込み", "마지막 새로고침", "Última recarga", "Dernier rechargement", "Zuletzt neu geladen", "Última recarga"],
      safeMode: ["セーフモード", "안전 모드", "Modo seguro", "Mode sans échec", "Abgesicherter Modus", "Modo de segurança"],
      recentError: ["直近のエラー", "최근 오류", "Último error", "Dernière erreur", "Letzter Fehler", "Último erro"],
      updates: ["アップデート", "업데이트", "Actualizaciones", "Mises à jour", "Updates", "Atualizações"],
      currentVersion: ["現在のバージョン", "현재 버전", "Versión actual", "Version actuelle", "Aktuelle Version", "Versão atual"],
      channel: ["更新チャネル", "업데이트 채널", "Canal", "Canal", "Kanal", "Canal"],
      stable: ["安定版", "안정 버전", "Estable", "Stable", "Stabil", "Estável"],
      lastChecked: ["前回の確認", "마지막 확인", "Última comprobación", "Dernière vérification", "Zuletzt geprüft", "Última verificação"],
      availableVersion: ["利用可能なバージョン", "사용 가능한 버전", "Versión disponible", "Version disponible", "Verfügbare Version", "Versão disponível"],
      updateState: ["更新状況", "업데이트 상태", "Estado de la actualización", "État de la mise à jour", "Update-Status", "Status da atualização"],
      autoUpdate: ["自動更新", "자동 업데이트", "Actualizaciones automáticas", "Mises à jour automatiques", "Automatische Updates", "Atualizações automáticas"],
      autoUpdateDetail: ["通常はバックグラウンドで更新します。終了が必要な場合は確認を求めます。", "백그라운드에서 업데이트하며 종료가 필요하면 먼저 확인합니다.", "Las actualizaciones se ejecutan en segundo plano. Si es necesario salir, se pedirá confirmación.", "Les mises à jour se font en arrière-plan. Une confirmation est demandée avant de quitter.", "Updates laufen im Hintergrund. Vor dem Beenden wird um Bestätigung gebeten.", "As atualizações são feitas em segundo plano. Se for preciso sair, pediremos confirmação."],
      checkUpdate: ["更新を確認", "업데이트 확인", "Buscar actualizaciones", "Rechercher des mises à jour", "Nach Updates suchen", "Verificar atualizações"],
      installUpdate: ["今すぐ更新", "지금 업데이트", "Actualizar ahora", "Mettre à jour", "Jetzt aktualisieren", "Atualizar agora"],
      cancelUpdate: ["ダウンロードを中止", "다운로드 취소", "Cancelar descarga", "Annuler le téléchargement", "Download abbrechen", "Cancelar download"],
      installerRequired: ["インストーラーが必要です", "설치 프로그램 필요", "Se necesita el instalador", "Programme d’installation requis", "Installationsprogramm erforderlich", "Instalador necessário"],
      installerDownload: ["インストーラーをダウンロード", "설치 프로그램 다운로드", "Descargar instalador", "Télécharger le programme d’installation", "Installer herunterladen", "Baixar instalador"],
      installerInstall: ["終了してインストール", "종료 후 설치", "Salir e instalar", "Quitter et installer", "Beenden und installieren", "Sair e instalar"],
      installerReady: ["検証済み・インストール可能", "검증 완료, 설치 가능", "Instalador verificado y listo", "Programme vérifié et prêt", "Installer geprüft und bereit", "Instalador verificado e pronto"],
      installerHint: ["Codex と Loader の終了が必要です。ダウンロード後に終了を確認します。", "Codex와 Loader를 종료해야 합니다. 다운로드 후 종료 여부를 확인합니다.", "Hay que cerrar Codex y Loader. Descarga el instalador y confirma cuando estés listo.", "Codex et Loader doivent fermer. Téléchargez le programme puis confirmez pour quitter.", "Codex und Loader müssen beendet werden. Nach dem Download bitte bestätigen.", "É preciso fechar o Codex e o Loader. Baixe o instalador e confirme quando quiser sair."],
      installerLegacyHint: ["リリースページからダウンロードし、Codex と Loader を終了してインストールしてください。", "릴리스 페이지에서 다운로드한 후 Codex와 Loader를 종료하고 설치하세요.", "Descarga el instalador desde la página de versiones. Cierra Codex y Loader antes de instalar.", "Téléchargez le programme depuis la page des versions. Fermez Codex et Loader avant l’installation.", "Installer auf der Release-Seite herunterladen. Vor der Installation Codex und Loader beenden.", "Baixe o instalador na página de versões. Feche o Codex e o Loader antes de instalar."],
      confirmExit: ["作業を保存してください。実行中のタスクを中断し、Codex と Loader を終了して {0} をインストールします。", "작업을 저장하세요. 실행 중인 작업을 중단하고 Codex와 Loader를 종료한 후 {0} 설치를 시작합니다.", "Guarda tu trabajo. Se interrumpirán las tareas y se cerrarán Codex y Loader para instalar {0}.", "Enregistrez votre travail. Les tâches seront interrompues et Codex et Loader fermeront pour installer {0}.", "Bitte Arbeit speichern. Laufende Aufgaben werden unterbrochen und Codex und Loader zur Installation von {0} beendet.", "Salve seu trabalho. As tarefas serão interrompidas e o Codex e o Loader serão fechados para instalar {0}."],
      installerStarting: ["終了してインストーラーを起動中…", "종료 후 설치 프로그램 여는 중…", "Abriendo el instalador…", "Ouverture du programme d’installation…", "Installer wird gestartet…", "Abrindo o instalador…"],
      notChecked: ["未確認", "확인 전", "Sin comprobar", "Pas encore vérifié", "Noch nicht geprüft", "Ainda não verificado"],
      upToDate: ["最新です", "최신 버전", "Al día", "À jour", "Aktuell", "Atualizado"],
      updateVersion: ["{0} に更新", "{0}(으)로 업데이트", "Actualizar a {0}", "Passer à {0}", "Auf {0} aktualisieren", "Atualizar para {0}"],
      releaseNotes: ["リリースノート", "릴리스 노트", "Notas de la versión", "Notes de version", "Versionshinweise", "Notas da versão"],
      manualDownload: ["リリースと手動ダウンロード", "릴리스 및 직접 다운로드", "Versiones y descarga manual", "Versions et téléchargement manuel", "Releases und manueller Download", "Versões e download manual"],
      plugins: ["プラグイン", "플러그인", "Complementos", "Extensions", "Plugins", "Plugins"],
      addArchive: ["ZIP からインストール", "ZIP에서 설치", "Instalar ZIP", "Installer un ZIP", "ZIP installieren", "Instalar ZIP"],
      addGitHub: ["GitHub からインストール", "GitHub에서 설치", "Instalar desde GitHub", "Installer depuis GitHub", "Von GitHub installieren", "Instalar do GitHub"],
      githubUrl: ["GitHub リポジトリまたはリリースのリンク", "GitHub 저장소 또는 릴리스 링크", "Enlace al repositorio o versión de GitHub", "Lien du dépôt ou de la version GitHub", "GitHub-Repository oder Release-Link", "Link do repositório ou da versão no GitHub"],
      githubHelp: ["公開リポジトリ、リリース、または ZIP のリンクを貼り付けてください。ZIP と SHA-256 を検証後に権限を確認します。信頼できる提供元からのみインストールしてください。", "공개 저장소, 릴리스 또는 ZIP 링크를 붙여 넣으세요. ZIP과 SHA-256을 검증한 후 권한을 확인합니다. 신뢰하는 게시자의 플러그인만 설치하세요.", "Pega el enlace a un repositorio público, una versión o su ZIP. Se verificarán el ZIP y su SHA-256 antes de confirmar los permisos. Instala solo complementos de confianza.", "Collez le lien d’un dépôt public, d’une version ou de son ZIP. Le ZIP et son SHA-256 seront vérifiés avant confirmation des autorisations. Choisissez des éditeurs de confiance.", "Link zu einem öffentlichen Repository, Release oder ZIP einfügen. Nach Prüfung von ZIP und SHA-256 die Berechtigungen bestätigen. Nur vertrauenswürdige Plugins installieren.", "Cole o link de um repositório público, versão ou ZIP. O Loader verifica o ZIP e o SHA-256 antes de pedir confirmação das permissões. Instale apenas plugins de fontes confiáveis."],
      githubContinue: ["パッケージを取得", "패키지 가져오기", "Obtener paquete", "Récupérer le paquet", "Paket abrufen", "Obter pacote"],
      githubAsset: ["プラグイン ZIP を選択", "플러그인 ZIP 선택", "Elegir ZIP", "Choisir le ZIP", "Plugin-ZIP wählen", "Escolher ZIP"],
      githubAssetHelp: ["複数のパッケージがあります。インストールするものを選んでください。", "패키지가 여러 개입니다. 설치할 플러그인을 선택하세요.", "Hay varios paquetes. Elige el que quieras instalar.", "Plusieurs paquets sont disponibles. Choisissez celui à installer.", "Mehrere Pakete verfügbar. Bitte das gewünschte auswählen.", "Há vários pacotes. Escolha qual instalar."],
      githubSource: ["リリース元", "릴리스 출처", "Origen de la versión", "Source de la version", "Release-Quelle", "Origem da versão"],
      reloadAll: ["プラグインを再読み込み", "플러그인 새로고침", "Recargar complementos", "Recharger les extensions", "Plugins neu laden", "Recarregar plugins"],
      checkPluginUpdates: ["プラグインの更新を確認", "플러그인 업데이트 확인", "Buscar actualizaciones", "Vérifier les mises à jour", "Plugin-Updates suchen", "Verificar atualizações"],
      pluginCheckingUpdate: ["確認中…", "확인 중…", "Comprobando…", "Vérification…", "Prüfung läuft…", "Verificando…"],
      pluginUpdating: ["更新中…", "업데이트 중…", "Actualizando…", "Mise à jour…", "Aktualisierung…", "Atualizando…"],
      pluginChecked: ["確認済み", "확인 완료", "Comprobado", "Vérifié", "Geprüft", "Verificado"],
      pluginCheckFailed: ["確認できませんでした", "확인 실패", "Error al comprobar", "Échec de la vérification", "Prüfung fehlgeschlagen", "Falha na verificação"],
      pluginUpdateDetails: ["更新の詳細", "업데이트 세부 정보", "Detalles de actualización", "Détails de la mise à jour", "Update-Details", "Detalhes da atualização"],
      pluginReleaseNotesUnavailable: ["GitHub の更新元がありません", "GitHub 업데이트 출처 없음", "Sin origen de actualización en GitHub", "Aucune source de mise à jour GitHub", "Keine GitHub-Updatequelle", "Sem fonte de atualização no GitHub"],
      close: ["閉じる", "닫기", "Cerrar", "Fermer", "Schließen", "Fechar"],
      pluginBundledUpdate: ["Loader と一緒に更新", "Loader와 함께 업데이트", "Se actualiza con Loader", "Mis à jour avec Loader", "Update mit Loader", "Atualizado com o Loader"],
      pluginUnsupportedUpdate: ["更新元なし", "업데이트 출처 없음", "Sin origen de actualización", "Aucune source de mise à jour", "Keine Updatequelle", "Sem fonte de atualização"],
      moreActions: ["その他の操作", "추가 작업", "Más acciones", "Plus d’actions", "Weitere Aktionen", "Mais ações"],
      pluginAutoUpdateEnabled: ["オン", "켜짐", "Sí", "Oui", "Ein", "Ativado"],
      off: ["オフ", "꺼짐", "No", "Non", "Aus", "Desativado"],
      enablePluginAutoUpdate: ["自動更新を有効にする", "자동 업데이트 켜기", "Activar actualizaciones automáticas", "Activer les mises à jour automatiques", "Automatische Updates aktivieren", "Ativar atualizações automáticas"],
      disablePluginAutoUpdate: ["自動更新を無効にする", "자동 업데이트 끄기", "Desactivar actualizaciones automáticas", "Désactiver les mises à jour automatiques", "Automatische Updates deaktivieren", "Desativar atualizações automáticas"],
      pluginUpdateNow: ["更新", "업데이트", "Actualizar", "Mettre à jour", "Aktualisieren", "Atualizar"],
      pluginUpdateConfirmTitle: ["プラグインの更新を確認", "플러그인 업데이트 확인", "Confirmar actualización del complemento", "Confirmer la mise à jour de l’extension", "Plugin-Update bestätigen", "Confirmar atualização do plugin"],
      pluginUpdateConfirm: ["更新を確定", "업데이트 확인", "Confirmar actualización", "Confirmer la mise à jour", "Update bestätigen", "Confirmar atualização"],
      newPermissions: ["新しい権限", "새 권한", "Nuevos permisos", "Nouvelles autorisations", "Neue Berechtigungen", "Novas permissões"],
      pluginLocalChanges: ["ローカルの変更が上書きされます。", "계속하면 로컬 변경 사항을 덮어씁니다.", "Se sobrescribirán los cambios locales.", "Les modifications locales seront écrasées.", "Lokale Änderungen werden überschrieben.", "As alterações locais serão substituídas."],
      pluginEnableFirst: ["更新を検証するには、先にプラグインを有効にしてください。", "업데이트를 검증하려면 먼저 플러그인을 켜세요.", "Activa el complemento para verificar la actualización.", "Activez l’extension pour vérifier sa mise à jour.", "Plugin zur Überprüfung des Updates zuerst aktivieren.", "Ative o plugin para verificar a atualização."],
      noPlugins: ["プラグインは未インストールです。", "설치된 플러그인이 없습니다.", "No hay complementos instalados.", "Aucune extension installée.", "Keine Plugins installiert.", "Nenhum plugin instalado."],
      builtIn: ["組み込み", "기본 제공", "Integrado", "Intégré", "Integriert", "Integrado"],
      legacy: ["旧形式", "이전 형식", "Formato anterior", "Ancien format", "Altes Format", "Formato anterior"],
      version: ["バージョン", "버전", "Versión", "Version", "Version", "Versão"],
      reloadOne: ["再読み込み", "새로고침", "Recargar", "Recharger", "Neu laden", "Recarregar"],
      documentation: ["説明書", "문서", "Documentación", "Documentation", "Dokumentation", "Documentação"],
      remove: ["削除", "제거", "Eliminar", "Supprimer", "Entfernen", "Remover"],
      installTitle: ["プラグインのインストール", "플러그인 설치", "Instalar complemento", "Installer une extension", "Plugin installieren", "Instalar plugin"],
      installEnabled: ["インストールして有効化", "설치 후 활성화", "Instalar y activar", "Installer et activer", "Installieren und aktivieren", "Instalar e ativar"],
      installDisabled: ["インストールのみ", "설치만 하기", "Solo instalar", "Installer uniquement", "Nur installieren", "Apenas instalar"],
      replacePackage: ["置き換えて更新（有効状態を維持）", "교체 및 업데이트(활성화 상태 유지)", "Reemplazar y conservar el estado", "Remplacer et conserver l’état d’activation", "Ersetzen und Aktivierung beibehalten", "Substituir e manter a ativação"],
      replaceHint: ["バージョン {0} とローカルの変更を置き換えます。失敗時は元に戻します。", "버전 {0}과 로컬 변경 사항을 덮어씁니다. 실패하면 복원합니다.", "Se reemplazará la versión {0} y los cambios locales. Si falla, se restaurará.", "La version {0} et les modifications locales seront remplacées et restaurées en cas d’échec.", "Version {0} und lokale Änderungen werden ersetzt und bei Fehlern wiederhergestellt.", "A versão {0} e as alterações locais serão substituídas e restauradas em caso de falha."],
      skill: ["付属のスキル", "포함된 스킬", "Habilidad incluida", "Compétence incluse", "Enthaltener Skill", "Habilidade incluída"],
      cancel: ["キャンセル", "취소", "Cancelar", "Annuler", "Abbrechen", "Cancelar"],
      permissions: ["権限", "권한", "Permisos", "Autorisations", "Berechtigungen", "Permissões"],
      settingsPage: ["設定ページあり", "설정 페이지 있음", "Con página de ajustes", "Page de paramètres disponible", "Einstellungsseite vorhanden", "Com página de configurações"],
      settingsNone: ["設定ページなし", "설정 페이지 없음", "Sin página de ajustes", "Aucune page de paramètres", "Keine Einstellungsseite", "Sem página de configurações"],
      settingsLegacy: ["未指定", "명시되지 않음", "Sin especificar", "Non précisé", "Nicht angegeben", "Não informado"],
      removeTitle: ["プラグインを削除しますか？", "플러그인을 제거할까요?", "¿Eliminar el complemento?", "Supprimer l’extension ?", "Plugin entfernen?", "Remover o plugin?"],
      removeDescription: ["プラグインを停止してインストール済み一覧から削除します。", "플러그인을 중지하고 설치 목록에서 제거합니다.", "Se detendrá el complemento y se eliminará de la lista.", "L’extension sera arrêtée et retirée de la liste.", "Das Plugin wird gestoppt und aus der Liste entfernt.", "O plugin será interrompido e removido da lista."],
      restartTitle: ["Codex を再起動", "Codex 다시 시작", "Reiniciar Codex", "Redémarrer Codex", "Codex neu starten", "Reiniciar o Codex"],
      restartDescription: ["Codex を開き直し、有効なプラグインを再読み込みします。未送信の入力は失われる場合があります。", "Codex를 다시 열고 활성화된 플러그인을 불러옵니다. 보내지 않은 입력이 사라질 수 있습니다.", "Se volverá a abrir Codex y se recargarán los complementos activos. Podrías perder los borradores.", "Codex sera rouvert et les extensions actives rechargées. Les brouillons risquent d’être perdus.", "Codex wird neu geöffnet und aktive Plugins werden neu geladen. Entwürfe können verloren gehen.", "O Codex será reaberto e os plugins ativos serão recarregados. Rascunhos podem ser perdidos."],
      restart: ["再起動", "다시 시작", "Reiniciar", "Redémarrer", "Neu starten", "Reiniciar"],
      restartDialogTitle: ["今すぐ Codex を再起動しますか？", "지금 Codex를 다시 시작할까요?", "¿Reiniciar Codex ahora?", "Redémarrer Codex maintenant ?", "Codex jetzt neu starten?", "Reiniciar o Codex agora?"],
      restarting: ["Codex を再起動中…", "Codex 다시 시작 중…", "Reiniciando Codex…", "Redémarrage de Codex…", "Codex wird neu gestartet…", "Reiniciando o Codex…"],
      checking: ["接続を確認中…", "연결 확인 중…", "Comprobando conexión…", "Vérification de la connexion…", "Verbindung wird geprüft…", "Verificando conexão…"],
      connected: ["接続済み", "연결됨", "Conectado", "Connecté", "Verbunden", "Conectado"],
      disconnected: ["未接続", "연결 끊김", "Desconectado", "Déconnecté", "Getrennt", "Desconectado"],
      unavailable: ["利用不可", "사용 불가", "No disponible", "Indisponible", "Nicht verfügbar", "Indisponível"],
      unknown: ["不明", "알 수 없음", "Desconocido", "Inconnu", "Unbekannt", "Desconhecido"],
      active: ["有効", "활성", "Activo", "Actif", "Aktiv", "Ativo"],
      none: ["なし", "없음", "Ninguno", "Aucun", "Keine", "Nenhum"],
      never: ["未実行", "기록 없음", "Nunca", "Jamais", "Nie", "Nunca"],
      noTarget: ["利用可能な Codex ページがありません。", "사용 가능한 Codex 페이지가 없습니다.", "No hay páginas de Codex disponibles.", "Aucune page Codex disponible.", "Keine Codex-Seite verfügbar.", "Nenhuma página do Codex disponível."],
      sidecarUnavailable: ["Loader に接続できません。", "Loader에 연결할 수 없습니다.", "No se puede conectar a Loader.", "Connexion à Loader impossible.", "Keine Verbindung zu Loader.", "Não foi possível conectar ao Loader."],
      reloadingStatus: ["プラグインを再読み込み中…", "플러그인 새로고침 중…", "Recargando complementos…", "Rechargement des extensions…", "Plugins werden neu geladen…", "Recarregando plugins…"],
      reloadFailed: ["再読み込みに失敗しました", "새로고침 실패", "Error al recargar", "Échec du rechargement", "Neuladen fehlgeschlagen", "Falha ao recarregar"],
      enable: ["プラグインを有効化", "플러그인 활성화", "Activar complemento", "Activer l’extension", "Plugin aktivieren", "Ativar plugin"],
      pluginUnavailableTitle: ["プラグイン設定を利用できません", "플러그인 설정을 사용할 수 없음", "Ajustes no disponibles", "Paramètres indisponibles", "Einstellungen nicht verfügbar", "Configurações indisponíveis"],
      pluginUnavailableDescription: ["プラグインを有効にするか再読み込みしてください。", "플러그인을 활성화하거나 다시 로드하세요.", "Activa o recarga el complemento.", "Activez ou rechargez l’extension.", "Plugin aktivieren oder neu laden.", "Ative ou recarregue o plugin."],
      checkingState: ["確認中", "확인 중", "Comprobando", "Vérification", "Prüfung läuft", "Verificando"],
      available: ["更新あり", "업데이트 가능", "Actualización disponible", "Mise à jour disponible", "Update verfügbar", "Atualização disponível"],
      downloading: ["ダウンロード中", "다운로드 중", "Descargando", "Téléchargement", "Download läuft", "Baixando"],
      verifying: ["検証中", "검증 중", "Verificando", "Validation", "Wird verifiziert", "Validando"],
      staging: ["準備中", "준비 중", "Preparando", "Préparation", "Vorbereitung", "Preparando"],
      switching: ["ホスト切替中", "호스트 전환 중", "Cambiando de host", "Changement d’hôte", "Hostwechsel", "Trocando de host"],
      succeeded: ["更新済み", "업데이트 완료", "Actualizado", "Mis à jour", "Aktualisiert", "Atualizado"],
      failed: ["失敗", "실패", "Error", "Échec", "Fehlgeschlagen", "Falha"],
      rolledBack: ["復元済み", "복원됨", "Restaurado", "Version restaurée", "Zurückgesetzt", "Restaurado"],
      unsupported: ["非対応", "지원 안 됨", "No compatible", "Non pris en charge", "Nicht unterstützt", "Sem suporte"],
      awaitingConfirmation: ["確認待ち", "확인 대기 중", "Pendiente de confirmación", "Confirmation requise", "Bestätigung erforderlich", "Aguardando confirmação"],
      waitingForEnable: ["有効化待ち", "활성화 대기 중", "Esperando activación", "En attente d’activation", "Wartet auf Aktivierung", "Aguardando ativação"],
      waitingForRenderer: ["Codex の準備待ち", "Codex 대기 중", "Esperando a Codex", "En attente de Codex", "Wartet auf Codex", "Aguardando o Codex"],
      installing: ["インストール中", "설치 중", "Instalando", "Installation", "Installation läuft", "Instalando"],
      running: ["実行中", "실행 중", "En ejecución", "En cours", "Aktiv", "Em execução"],
      disabled: ["無効", "비활성화됨", "Desactivado", "Désactivé", "Deaktiviert", "Desativado"],
      ready: ["待機中", "대기 중", "En espera", "En attente", "Wartet", "Aguardando"],
      invalid: ["無効なパッケージ", "잘못된 패키지", "Paquete no válido", "Paquet invalide", "Ungültiges Paket", "Pacote inválido"],
      windowsTlsCredentials: ["Windows の安全な接続を確立できません。暗号化通信のスキャン設定を確認してください。", "Windows 보안 연결 실패. 암호화 연결 검사 설정을 확인하세요.", "Error de conexión segura de Windows. Revisa el análisis de conexiones cifradas.", "Connexion sécurisée Windows indisponible. Vérifiez l’analyse des connexions chiffrées.", "Keine sichere Windows-Verbindung. Prüfung verschlüsselter Verbindungen kontrollieren.", "Falha na conexão segura do Windows. Verifique a inspeção de conexões criptografadas."],
      timeout: ["GitHub 接続がタイムアウトしました。", "GitHub 연결 시간 초과", "Tiempo de espera agotado al conectar con GitHub.", "Délai de connexion à GitHub dépassé.", "Zeitüberschreitung bei GitHub.", "Tempo de conexão com o GitHub esgotado."],
      networkOrPackage: ["更新を確認または検証できません。Loader ログを確認してください。", "업데이트 확인 또는 검증 실패. Loader 로그를 확인하세요.", "Error al comprobar o verificar la actualización. Consulta el registro de Loader.", "Échec de la vérification de la mise à jour. Consultez le journal de Loader.", "Update konnte nicht geprüft werden. Loader-Protokoll prüfen.", "Falha ao verificar a atualização. Consulte o log do Loader."],
      handoffRolledBack: ["切り替えに失敗し、現在のバージョンに戻しました。", "전환에 실패해 기존 버전으로 복원했습니다.", "Error al cambiar de versión. Se restauró la actual.", "Échec du changement. Version actuelle restaurée.", "Wechsel fehlgeschlagen. Aktuelle Version wiederhergestellt.", "Falha na troca. Versão atual restaurada."],
      aboutLoader: ["Codex で使うプラグインをインストール、更新、管理できます。", "Codex 플러그인을 설치하고 업데이트하고 관리하세요.", "Instala, actualiza y gestiona tus complementos de Codex.", "Installez, mettez à jour et gérez vos extensions Codex.", "Plugins für Codex installieren, aktualisieren und verwalten.", "Instale, atualize e gerencie plugins do Codex."],
      aboutAuthor: ["開発者 JHees · MIT ライセンス", "JHees 제작 · MIT 라이선스", "Por JHees · Licencia MIT", "Par JHees · Licence MIT", "Von JHees · MIT-Lizenz", "Por JHees · Licença MIT"],
      aboutPlugins: ["Codex をもっと便利に", "Codex 활용하기", "Más opciones para Codex", "Aller plus loin avec Codex", "Mehr aus Codex herausholen", "Mais opções para o Codex"],
      aboutBetterUi: ["プロジェクトの色分け、使用量の表示、Markdown の数式プレビュー。", "프로젝트 색상, 사용량 표시, Markdown 수식 미리 보기.", "Colores para proyectos, consumo y fórmulas en Markdown.", "Couleurs de projet, suivi des quotas et formules Markdown.", "Projektfarben, Nutzungsanzeige und Formeln in Markdown.", "Cores de projetos, uso e fórmulas em Markdown."],
      aboutBridge: ["Chat で相談しながら、Codex で実装と検証を進めます。", "Chat과 논의하면서 Codex로 구현하고 검증하세요.", "Comenta tus ideas con Chat mientras Codex implementa y verifica los cambios.", "Échangez avec Chat pendant que Codex réalise et vérifie les changements.", "Ideen mit Chat besprechen und von Codex umsetzen und prüfen lassen.", "Discuta ideias com o Chat enquanto o Codex implementa e verifica as mudanças."],
      aboutSupport: ["役に立ったら GitHub で Star をお願いします。ご意見もお待ちしています。", "도움이 되었다면 GitHub에서 Star를 남겨 주세요. 의견도 환영합니다.", "Si te resulta útil, deja una estrella en GitHub o comparte tus sugerencias.", "Si ces outils vous plaisent, laissez une étoile sur GitHub ou envoyez vos suggestions.", "Wir freuen uns über Feedback und Sterne auf GitHub.", "Se gostou, deixe uma estrela no GitHub ou envie sugestões."],
      aboutSource: ["ソースとドキュメント", "소스 및 문서", "Código y documentación", "Code et documentation", "Quellcode und Doku", "Código e documentação"],
      aboutFeedback: ["問題を報告", "문제 신고", "Informar de un problema", "Signaler un problème", "Problem melden", "Relatar problema"],
      viewRepository: ["プラグインを見る ↗", "플러그인 보기 ↗", "Ver complemento ↗", "Voir l’extension ↗", "Plugin ansehen ↗", "Ver plugin ↗"],
      showMore: ["もっと見る", "더 보기", "Ver más", "Voir plus", "Mehr anzeigen", "Ver mais"],
      showLess: ["折りたたむ", "접기", "Ver menos", "Voir moins", "Weniger anzeigen", "Ver menos"],
      savedInstructions: ["保存済みのプラグイン指示", "저장된 플러그인 지침", "Instrucciones guardadas", "Instructions enregistrées", "Gespeicherte Plugin-Anweisungen", "Instruções salvas"],
    };
    const t = Object.fromEntries(Object.entries(translations).map(([key, values]) => [key, values[column]]));
    const state = key => Object.hasOwn(t, key) ? t[key] : t.unknown;
    const field = (label, value) => `${label}: ${value}`;
    return {
      ...t, loaderGroup: "Script-Loader", restartSection: "Codex", restartConfirm: t.restart,
      pluginUpdateCancel: t.cancelUpdate, pluginCheckUpdate: t.checkUpdate, pluginRetryUpdate: t.checkUpdate,
      pluginAutoUpdateDisabled: t.off, pluginReleaseNotes: t.releaseNotes, settingsSupport: t.settings,
      reload: t.reloadOne, bridgeUnavailable: t.sidecarUnavailable,
      installerConfirm: version => t.confirmExit.replace("{0}", version),
      updateTo: version => t.updateVersion.replace("{0}", version),
      replaceNotice: version => t.replaceHint.replace("{0}", version),
      updateError: (code, fallback) => Object.hasOwn(t, code) ? t[code] : fallback || t.failed,
      updateStatus: code => state(code === "idle" ? "upToDate" : code === "checking" ? "checkingState" : code),
      statusLabel: state,
      pluginUpdateState: code => state(({ idle: "notChecked", checking: "checkingState", reloading: "reloadingStatus" })[code] || code),
      pluginAutoUpdateInline: value => field(t.autoUpdate, value),
      pluginLastChecked: value => field(t.lastChecked, value),
      pluginPermissionIncrease: values => field(t.newPermissions, values.join(", ")),
      bundledSkill: name => field(t.skill, name),
      skillState: (name, status) => field(t.skill, name) + " · " + (t[status] || status),
      pluginUpdateSummary: (checked, available, failed) => checked
        ? [field(t.pluginChecked, checked), field(t.available, available), field(t.failed, failed)].join(" · ")
        : t.pluginUnsupportedUpdate,
      reloadComplete: (count, targets) => [field(t.enabledScripts, count), field(t.targets, targets)].join(" · "),
    };
  }

  function formatTime(value, labels) {
    if (!value) return labels.never;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(labels.locale === "pt" ? "pt-BR" : labels.locale);
  }

  function settingsCard() {
    const card = document.createElement("div");
    card.className = "flex flex-col [&>*:not(:last-child)]:relative [&>*:not(:last-child)]:after:pointer-events-none [&>*:not(:last-child)]:after:absolute [&>*:not(:last-child)]:after:inset-x-4 [&>*:not(:last-child)]:after:bottom-0 [&>*:not(:last-child)]:after:h-[0.5px] [&>*:not(:last-child)]:after:bg-border [&>*:not(:last-child)]:after:content-[''] rounded-2xl overflow-hidden border border-default";
    return card;
  }

  function actionButton(label, { danger = false, primary = false } = {}) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `border-token-border user-select-none no-drag cursor-interaction inline-flex h-7 shrink-0 items-center justify-center whitespace-nowrap rounded-lg border px-2 text-sm ${primary ? "text-white" : "text-token-text-primary"} enabled:hover:bg-token-list-hover-background disabled:cursor-not-allowed disabled:opacity-40`;
    if (primary) button.style.cssText = "border-color:transparent;background:var(--color-text-primary,#1a1c1f);color:var(--color-background-primary,#fff);";
    else if (danger) button.style.color = "var(--color-text-danger)";
    button.textContent = label;
    return button;
  }

  function pluginRepository(plugin) {
    const values = [plugin.repository, plugin.update?.repository, plugin.update?.releaseUrl, plugin.documentationExcerpt];
    for (const value of values) {
      const source = typeof value === "string" ? value : typeof value?.url === "string" ? value.url : "";
      const match = source.match(/github\.com[/:]([^/\s)]+)\/([^/\s)#?]+?)(?:\.git)?(?:[/\s)#?]|$)/i);
      if (match) return `${match[1]}/${match[2].replace(/\.git$/i, "")}`;
    }
    return plugin.bundled ? "JHees/codex-script-loader" : "";
  }

  function pluginAuthor(plugin, repository) {
    const author = typeof plugin.author === "string" ? plugin.author.trim() : "";
    return author || repository.split("/")[0] || plugin.name || plugin.id;
  }

  function pluginDocumentationSummary(plugin) {
    if (typeof plugin.description === "string" && plugin.description.trim()) return plugin.description.trim();
    const excerpt = typeof plugin.documentationExcerpt === "string" ? plugin.documentationExcerpt : "";
    const clean = (value) => value
      .replace(/<[^>]*>/g, " ")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/[`*_#>-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const emphasized = [...excerpt.matchAll(/\*\*([^*]+)\*\*/g)].map((match) => clean(match[1])).find((value) => value.length >= 20);
    let cleaned = emphasized || clean(excerpt);
    const pluginName = String(plugin.name || "").trim();
    if (pluginName && cleaned.toLocaleLowerCase().startsWith(pluginName.toLocaleLowerCase())) cleaned = cleaned.slice(pluginName.length).trim();
    const firstSentence = cleaned.match(/^(.+?[.!?。！？])(?:\s|$)/u)?.[1];
    if (firstSentence && firstSentence.length >= 20) cleaned = firstSentence;
    return cleaned.length > 240 ? `${cleaned.slice(0, 237).trimEnd()}…` : cleaned;
  }

  function pluginDocumentationHelp(plugin, summary, documentationLabel) {
    const wrapper = document.createElement("span");
    wrapper.className = "relative inline-flex shrink-0";
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.codexLoaderSettings = "plugin-documentation-help";
    button.className = "no-drag flex h-5 w-5 cursor-help items-center justify-center rounded-md border border-transparent p-0 text-tertiary hover:bg-primary-ghost-hover hover:text-token-text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-ring";
    button.setAttribute("aria-label", `${plugin.name || plugin.id}: ${documentationLabel}`);
    button.innerHTML = helpIcon();
    const tooltip = document.createElement("span");
    tooltip.id = `codex-loader-plugin-help-${String(plugin.id).replace(/[^a-z0-9_-]/gi, "-")}`;
    tooltip.dataset.codexLoaderSettings = "plugin-documentation-tooltip";
    tooltip.setAttribute("role", "tooltip");
    tooltip.className = "pointer-events-none absolute left-1/2 top-6 z-30 hidden w-72 -translate-x-1/2 whitespace-normal rounded-lg border border-default bg-token-main-surface-primary px-2 py-1.5 text-xs leading-4 text-token-text-primary shadow-lg";
    tooltip.textContent = summary;
    button.setAttribute("aria-describedby", tooltip.id);
    const show = () => { tooltip.classList.remove("hidden"); };
    const hide = () => { tooltip.classList.add("hidden"); };
    button.addEventListener("mouseenter", show);
    button.addEventListener("mouseleave", hide);
    button.addEventListener("focus", show);
    button.addEventListener("blur", hide);
    wrapper.append(button, tooltip);
    return wrapper;
  }

  function settingsSection(titleText) {
    const section = document.createElement("section");
    section.className = "flex flex-col";
    const headingRow = document.createElement("div");
    headingRow.dataset.codexLoaderSettings = "section-header";
    headingRow.className = "flex justify-between gap-4 min-h-toolbar items-center pb-1.5";
    const titleStack = document.createElement("div");
    titleStack.dataset.codexLoaderSettings = "section-title-stack";
    titleStack.className = "flex min-w-0 flex-1 flex-col gap-0.5";
    const title = document.createElement("div");
    title.className = "font-medium text-default text-base";
    title.textContent = titleText;
    titleStack.appendChild(title);
    headingRow.appendChild(titleStack);
    section.appendChild(headingRow);
    return section;
  }

  function valueRow(titleText, description) {
    const row = document.createElement("div");
    row.className = "flex items-center justify-between px-4 gap-6 py-3";
    const stack = document.createElement("div");
    stack.className = "flex min-w-0 flex-1 flex-col gap-0.5";
    const title = document.createElement("div");
    title.className = "min-w-0 text-sm text-default font-medium";
    title.textContent = titleText;
    stack.appendChild(title);
    if (description) {
      const detail = document.createElement("div");
      detail.className = "text-sm text-secondary";
      detail.textContent = description;
      stack.appendChild(detail);
    }
    const value = document.createElement("div");
    value.className = "min-w-0 max-w-[46%] shrink-0 truncate text-right text-sm text-secondary";
    value.textContent = "—";
    row.append(stack, value);
    return { row, value };
  }

  function renderLoaderPage(root) {
    const labels = loaderLabels();
    let disposed = false;
    const openDialogs = new Set();
    let connected = false;
    let busy = false;
    let plugins = [];
    let updateStatus = null;
    let updateRefreshTimer = 0;
    let pluginUpdateRefreshTimer = 0;
    let pluginUpdateRefreshGrace = 0;
    const pluginOperationIds = new Set();
    let openPluginMenuId = null;
    let checkingPluginUpdates = false;
    let renderedUpdateSnapshot = "";
    root.className = "flex flex-col gap-8";
    root.dataset.codexLoaderSettingsPage = "management";
    root.style.cssText = "";
    const updateStyles = document.createElement("style");
    updateStyles.textContent = "@keyframes codex-loader-update-spin{to{transform:rotate(360deg)}} [data-codex-loader-update-spinner]{animation:codex-loader-update-spin 1s linear infinite} @media(prefers-reduced-motion:reduce){[data-codex-loader-update-spinner]{animation:none}} [data-codex-loader-settings-page] [hidden]{display:none!important} [data-codex-loader-settings=feedback]:empty{display:none} [data-codex-loader-settings=plugin-market-row]{flex-wrap:wrap;padding:14px 16px;border-radius:0} [data-codex-loader-settings=plugin-market-row]+[data-codex-loader-settings=plugin-market-row]{border-top:1px solid var(--color-border,rgba(127,127,127,.15))} [data-codex-loader-settings=plugin-market-row]>:first-child{flex-basis:180px} [data-codex-loader-settings=plugin-market-row]>:last-child{margin-inline-start:auto} [data-codex-loader-settings=diagnostics]>summary{cursor:pointer;padding:12px 0;font-size:14px;font-weight:500} [data-codex-loader-settings=diagnostics]>section{margin-top:16px}";
    root.appendChild(updateStyles);

    const overviewSection = settingsSection(labels.runtime);
    const overviewCard = settingsCard();
    const connection = valueRow(labels.loader);
    const pluginCount = valueRow(labels.enabledScripts);
    const lastReload = valueRow(labels.lastReload);
    overviewCard.append(connection.row, pluginCount.row, lastReload.row);
    overviewSection.appendChild(overviewCard);

    const updateSection = settingsSection(labels.updates);
    const updateHeader = updateSection.querySelector('[data-codex-loader-settings="section-header"]');
    updateHeader.className += " flex-wrap";
    const updateActions = document.createElement("div");
    updateActions.className = "flex flex-wrap items-center gap-2";
    const checkUpdateButton = actionButton(labels.checkUpdate);
    const installUpdateButton = actionButton(labels.installUpdate);
    const cancelUpdateButton = actionButton(labels.cancelUpdate);
    updateActions.append(checkUpdateButton, installUpdateButton, cancelUpdateButton);
    updateHeader.appendChild(updateActions);
    const updateCard = settingsCard();
    const currentVersion = valueRow("Codex Script Loader");
    currentVersion.value.style.cssText = "font-size:18px;font-weight:600;font-variant-numeric:tabular-nums;";
    const updateChannel = valueRow(labels.channel);
    const updateLastChecked = valueRow(labels.lastChecked);
    const availableVersion = valueRow(labels.availableVersion);
    const updateState = valueRow(labels.updateState);
    const updateError = valueRow(labels.recentError);
    updateState.value.setAttribute("role", "status");
    updateState.value.setAttribute("aria-live", "polite");
    const updateProgress = document.createElement("progress");
    updateProgress.max = 1;
    updateProgress.setAttribute("aria-label", labels.updates);
    updateProgress.style.cssText = "display:block;width:calc(100% - 32px);height:4px;margin:0 16px 12px;accent-color:var(--color-accent-blue,#2f9bf4);";
    const updateHint = document.createElement("p");
    updateHint.className = "text-xs text-secondary";
    updateHint.style.cssText = "margin:0;padding:0 16px 12px;line-height:1.6;";
    const updateLinks = document.createElement("div");
    updateLinks.className = "flex flex-wrap items-center gap-4 px-4 pb-3 text-xs text-secondary";
    const releaseNotes = document.createElement("a");
    releaseNotes.textContent = labels.releaseNotes;
    releaseNotes.target = "_blank";
    releaseNotes.rel = "noopener noreferrer";
    releaseNotes.className = "underline underline-offset-2";
    const manualDownload = releaseNotes.cloneNode(false);
    manualDownload.textContent = labels.manualDownload;
    const installerDownloadButton = actionButton(labels.installerDownload);
    updateLinks.append(releaseNotes, manualDownload, installerDownloadButton);
    const autoUpdateRow = document.createElement("div");
    autoUpdateRow.className = "flex items-center justify-between px-4 gap-6 py-3";
    const autoUpdateStack = document.createElement("div");
    autoUpdateStack.className = "flex min-w-0 flex-1 flex-col gap-0.5";
    const autoUpdateTitle = document.createElement("div");
    autoUpdateTitle.className = "min-w-0 text-sm text-default font-medium";
    autoUpdateTitle.textContent = labels.autoUpdate;
    const autoUpdateDetail = document.createElement("div");
    autoUpdateDetail.className = "text-xs text-secondary";
    autoUpdateDetail.textContent = labels.autoUpdateDetail;
    autoUpdateStack.append(autoUpdateTitle, autoUpdateDetail);
    const autoUpdateToggle = document.createElement("button");
    autoUpdateToggle.type = "button";
    autoUpdateToggle.setAttribute("role", "switch");
    autoUpdateToggle.setAttribute("aria-label", labels.autoUpdate);
    const autoUpdateKnob = document.createElement("span");
    autoUpdateToggle.appendChild(autoUpdateKnob);
    autoUpdateRow.append(autoUpdateStack, autoUpdateToggle);
    updateCard.append(currentVersion.row, availableVersion.row, updateState.row, updateProgress, updateHint, updateError.row, updateLastChecked.row, updateLinks, autoUpdateRow);
    updateSection.appendChild(updateCard);

    const pluginsSection = settingsSection(labels.plugins);
    const pluginsHeaderRow = pluginsSection.querySelector('[data-codex-loader-settings="section-header"]');
    pluginsHeaderRow.className += " flex-wrap";
    const pluginsHeaderStack = pluginsSection.querySelector('[data-codex-loader-settings="section-title-stack"]');
    const pluginHeaderActions = document.createElement("div");
    pluginHeaderActions.className = "flex flex-wrap items-center justify-end gap-2";
    const addArchiveButton = actionButton(labels.addArchive, { primary: true });
    const addGitHubButton = actionButton(labels.addGitHub);
    const reloadAllButton = actionButton(labels.reloadAll);
    const checkPluginUpdatesButton = actionButton(labels.checkPluginUpdates);
    checkPluginUpdatesButton.style.minWidth = "132px";
    pluginHeaderActions.append(checkPluginUpdatesButton, reloadAllButton, addGitHubButton, addArchiveButton);
    pluginsHeaderRow.appendChild(pluginHeaderActions);
    const feedback = document.createElement("div");
    feedback.dataset.codexLoaderSettings = "feedback";
    feedback.className = "text-xs text-secondary";
    feedback.setAttribute("aria-live", "polite");
    feedback.style.cssText = "line-height:20px;overflow-wrap:anywhere;";
    pluginsHeaderStack.appendChild(feedback);
    const pluginList = document.createElement("div");
    pluginList.dataset.codexLoaderSettings = "plugin-native-list";
    pluginList.className = "mt-2 w-full";
    const pluginsCard = document.createElement("div");
    pluginsCard.dataset.codexLoaderSettings = "plugin-market-list";
    pluginsCard.setAttribute("role", "list");
    pluginsCard.className = "flex flex-col overflow-visible rounded-2xl border border-default";
    pluginList.appendChild(pluginsCard);
    pluginsSection.appendChild(pluginList);

    const restartSection = settingsSection(labels.restartSection);
    const restartCard = settingsCard();
    const restartRow = document.createElement("div");
    restartRow.className = "flex items-center justify-between px-4 gap-6 py-3";
    const restartStack = document.createElement("div");
    restartStack.className = "flex min-w-0 flex-1 flex-col gap-0.5";
    const restartTitle = document.createElement("div");
    restartTitle.className = "min-w-0 text-sm text-default font-medium";
    restartTitle.textContent = labels.restartTitle;
    const restartDescription = document.createElement("div");
    restartDescription.className = "text-sm text-secondary";
    restartDescription.textContent = labels.restartDescription;
    restartStack.append(restartTitle, restartDescription);
    const restartButton = actionButton(labels.restart);
    restartRow.append(restartStack, restartButton);
    restartCard.appendChild(restartRow);
    restartSection.appendChild(restartCard);

    const diagnosticsSection = document.createElement("details");
    diagnosticsSection.dataset.codexLoaderSettings = "diagnostics";
    const diagnosticsSummary = document.createElement("summary");
    diagnosticsSummary.textContent = labels.diagnostics;
    diagnosticsSection.appendChild(diagnosticsSummary);
    const diagnosticsCard = settingsCard();
    const targets = valueRow(labels.targets);
    const safeMode = valueRow(labels.safeMode);
    const lastError = valueRow(labels.recentError);
    diagnosticsCard.append(targets.row, safeMode.row, lastError.row, updateChannel.row);
    diagnosticsSection.append(overviewSection, diagnosticsCard, restartSection);

    const languageCard = languagePicker(labels);
    root.append(languageCard, updateSection, pluginsSection, diagnosticsSection, createProjectFooter());

    function setBusy(next, message = "") {
      busy = next;
      languageCard.querySelector("select").disabled = busy;
      feedback.textContent = message;
      for (const button of [checkPluginUpdatesButton, addArchiveButton, addGitHubButton, reloadAllButton, restartButton]) button.disabled = next || !connected;
      renderPlugins();
    }

    function renderUpdateStatus() {
      const status = updateStatus || {};
      const state = String(status.state || "idle");
      const updating = ["checking", "downloading", "verifying", "staging", "switching"].includes(state);
      const progress = typeof status.progress === "number" ? ` · ${Math.max(0, Math.min(100, Math.round(status.progress * 100)))}%` : "";
      currentVersion.value.textContent = status.currentVersion || "—";
      updateChannel.value.textContent = status.channel === "stable" ? labels.stable : (status.channel || labels.stable);
      updateLastChecked.value.textContent = formatTime(status.lastCheckedAt, labels);
      availableVersion.value.textContent = status.availableVersion || labels.none;
      availableVersion.row.hidden = !status.availableVersion || status.availableVersion === status.currentVersion;
      updateState.row.hidden = false;
      updateError.row.hidden = !["failed", "rolledBack"].includes(state);
      updateState.value.textContent = status.requiresInstaller && state === "switching" ? labels.installerStarting
        : status.installerReady ? labels.installerReady
        : state === "idle" ? (status.lastCheckedAt ? labels.upToDate : labels.notChecked)
        : status.requiresInstaller && state === "available" ? labels.installerRequired : `${labels.updateStatus(state)}${progress}`;
      updateProgress.hidden = !["downloading", "verifying"].includes(state);
      updateProgress.style.display = updateProgress.hidden ? "none" : "block";
      updateProgress.value = Number.isFinite(status.progress) ? Math.max(0, Math.min(1, status.progress)) : 0;
      updateHint.hidden = !status.requiresInstaller;
      updateHint.textContent = status.installerUpdateSupported ? labels.installerHint : labels.installerLegacyHint;
      const version = String(status.availableVersion || status.currentVersion || "");
      const releaseUrl = /^\d+\.\d+\.\d+$/.test(version) ? `https://github.com/JHees/codex-script-loader/releases/tag/v${version}` : "https://github.com/JHees/codex-script-loader/releases/latest";
      releaseNotes.href = manualDownload.href = releaseUrl;
      updateState.value.title = state === "failed" ? labels.updateError(status.errorCode, status.error) : updateState.value.textContent;
      updateState.value.className = state === "failed" || state === "rolledBack" ? "min-w-0 max-w-[46%] shrink-0 truncate text-right text-sm text-token-charts-red" : "min-w-0 max-w-[46%] shrink-0 truncate text-right text-sm text-secondary";
      const errorText = state === "failed" || state === "rolledBack" ? labels.updateError(status.errorCode, status.error) : labels.none;
      updateError.value.textContent = errorText;
      updateError.value.title = errorText;
      updateError.value.className = state === "failed" || state === "rolledBack" ? "min-w-0 max-w-[62%] shrink-0 truncate text-right text-sm text-token-charts-red" : "min-w-0 max-w-[46%] shrink-0 truncate text-right text-sm text-secondary";
      const enabled = status.autoUpdate !== false;
      autoUpdateToggle.setAttribute("aria-checked", enabled ? "true" : "false");
      autoUpdateToggle.disabled = updating || !connected;
      autoUpdateToggle.style.cssText = `box-sizing:border-box;position:relative;width:34px;height:20px;padding:2px;border:0;border-radius:999px;background:${enabled ? "var(--color-accent-blue,#2f9bf4)" : "var(--color-background-tertiary,#d8d8dc)"};cursor:pointer;`;
      autoUpdateKnob.style.cssText = `display:block;width:16px;height:16px;border-radius:50%;background:white;box-shadow:0 1px 2px color-mix(in srgb,black 28%,transparent);transform:translateX(${enabled ? "14px" : "0"});transition:transform .15s ease;`;
      checkUpdateButton.disabled = updating || !connected;
      checkUpdateButton.textContent = state === "checking" ? labels.pluginCheckingUpdate : labels.checkUpdate;
      checkUpdateButton.setAttribute("aria-busy", state === "checking" ? "true" : "false");
      installUpdateButton.disabled = state !== "available" || (status.requiresInstaller && !status.installerUpdateSupported) || !connected;
      installUpdateButton.hidden = state !== "available";
      installUpdateButton.textContent = status.installerReady ? labels.installerInstall : status.requiresInstaller ? labels.installerDownload : labels.updateTo(version);
      installerDownloadButton.hidden = !status.installerUpdateSupported || status.requiresInstaller || !status.availableVersion;
      installerDownloadButton.disabled = updating || !connected;
      cancelUpdateButton.disabled = state !== "downloading" || !connected;
      cancelUpdateButton.style.display = state === "downloading" ? "inline-flex" : "none";
    }

    function showUpdateError(error, code = "networkOrPackage") {
      updateError.row.hidden = false;
      const errorText = labels.updateError(code, String(error?.message || error || ""));
      updateError.value.textContent = errorText;
      updateError.value.title = errorText;
      updateError.value.className = "min-w-0 max-w-[62%] shrink-0 truncate text-right text-sm text-token-charts-red";
    }

    async function refreshUpdateStatus(force = false) {
      try {
        const nextStatus = await requestBridge("get_update_status", {});
        const serialized = JSON.stringify(nextStatus || {});
        updateStatus = nextStatus;
        if (!disposed && (force || serialized !== renderedUpdateSnapshot)) {
          renderedUpdateSnapshot = serialized;
          renderUpdateStatus();
        }
      } catch (error) {
        if (!disposed && updateStatus?.state !== "switching") {
          updateState.row.hidden = false;
          updateError.row.hidden = false;
          updateState.value.textContent = labels.updateStatus("failed");
          updateState.value.className = "min-w-0 max-w-[46%] shrink-0 truncate text-right text-sm text-token-charts-red";
          const errorText = labels.updateError("networkOrPackage", String(error?.message || error));
          updateError.value.textContent = errorText;
          updateError.value.title = errorText;
          updateError.value.className = "min-w-0 max-w-[62%] shrink-0 truncate text-right text-sm text-token-charts-red";
        }
      }
    }

    function scheduleUpdateRefresh(delay) {
      if (updateRefreshTimer) clearTimeout(updateRefreshTimer);
      updateRefreshTimer = setTimeout(async () => {
        updateRefreshTimer = 0;
        await refreshUpdateStatus();
        if (disposed) return;
        const active = ["checking", "downloading", "verifying", "staging", "switching"].includes(String(updateStatus?.state || "idle"));
        scheduleUpdateRefresh(active ? 750 : 15000);
      }, delay);
    }

    function switchControl(plugin) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-label", `${plugin.name}: ${labels.enable}`);
      toggle.setAttribute("aria-checked", plugin.enabled ? "true" : "false");
      toggle.disabled = busy || pluginOperationIds.has(plugin.id) || plugin.status === "invalid" || !connected;
      toggle.style.cssText = `box-sizing:border-box;position:relative;width:32px;height:20px;padding:2px;border:0;border-radius:999px;background:${plugin.enabled ? "var(--color-accent-blue,#2f9bf4)" : "var(--color-background-tertiary,#d8d8dc)"};cursor:pointer;`;
      const knob = document.createElement("span");
      knob.style.cssText = `display:block;width:16px;height:16px;border-radius:50%;background:white;box-shadow:0 1px 2px color-mix(in srgb,black 28%,transparent);transform:translateX(${plugin.enabled ? "12px" : "0"});transition:transform .15s ease;`;
      toggle.appendChild(knob);
      toggle.addEventListener("click", () => runPluginAction(plugin, "toggle"));
      return toggle;
    }

    function pluginUpdateIsActive(plugin) {
      return ["checking", "downloading", "verifying", "installing", "reloading"].includes(String(plugin.update?.state || ""));
    }

    function pluginUpdateSummary(snapshots) {
      const checked = Array.isArray(snapshots) ? snapshots : [];
      const available = checked.filter((snapshot) => ["available", "awaitingConfirmation", "waitingForEnable", "waitingForRenderer"].includes(String(snapshot?.state || ""))).length;
      const failed = checked.filter((snapshot) => ["failed", "rolledBack"].includes(String(snapshot?.state || ""))).length;
      return labels.pluginUpdateSummary(checked.length, available, failed);
    }

    function pluginUpdateActionLabel(plugin) {
      if (plugin.bundled) return labels.pluginBundledUpdate;
      if (!plugin.update?.supported) return labels.pluginUnsupportedUpdate;
      const state = String(plugin.update.state || "idle");
      if (state === "downloading") return labels.pluginUpdateCancel;
      if (state === "checking") return labels.pluginCheckingUpdate;
      if (["verifying", "installing", "reloading"].includes(state)) return labels.pluginUpdating;
      if (["available", "awaitingConfirmation", "waitingForEnable", "waitingForRenderer"].includes(state)) return labels.pluginUpdateNow;
      if (state === "failed" || state === "rolledBack") return labels.pluginRetryUpdate;
      return labels.pluginCheckUpdate;
    }

    function schedulePluginUpdateRefresh() {
      if (pluginUpdateRefreshTimer) clearTimeout(pluginUpdateRefreshTimer);
      pluginUpdateRefreshTimer = 0;
      const active = plugins.some(pluginUpdateIsActive);
      if (active) pluginUpdateRefreshGrace = 0;
      else if (pluginUpdateRefreshGrace > 0) pluginUpdateRefreshGrace--;
      if (disposed || (!active && pluginUpdateRefreshGrace <= 0)) return;
      pluginUpdateRefreshTimer = setTimeout(async () => {
        pluginUpdateRefreshTimer = 0;
        await refresh({ preserveFeedback: true });
      }, 750);
    }

    function pluginActionsMenu(plugin, openDetails, releaseNotes) {
      const wrapper = document.createElement("div");
      wrapper.className = "relative shrink-0";
      wrapper.dataset.codexLoaderPluginMenu = plugin.id;
      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.dataset.codexLoaderSettings = "plugin-more-actions";
      trigger.className = "no-drag flex h-7 w-7 shrink-0 cursor-interaction items-center justify-center rounded-lg border border-transparent p-0 text-tertiary hover:bg-primary-ghost-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-40";
      trigger.setAttribute("aria-label", labels.moreActions);
      trigger.innerHTML = moreActionsIcon();
      trigger.setAttribute("aria-haspopup", "menu");
      trigger.setAttribute("aria-expanded", openPluginMenuId === plugin.id ? "true" : "false");
      trigger.disabled = busy;
      trigger.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        openPluginMenuId = openPluginMenuId === plugin.id ? null : plugin.id;
        renderPlugins();
      });
      wrapper.appendChild(trigger);
      if (openPluginMenuId !== plugin.id) return wrapper;
      const menu = document.createElement("div");
      menu.setAttribute("role", "menu");
      menu.className = "absolute right-0 top-8 z-20 flex min-w-36 flex-col gap-1 rounded-xl border border-default bg-token-main-surface-primary p-1 shadow-lg";
      const appendItem = (label, handler, { danger = false, disabled = false } = {}) => {
        const item = document.createElement("button");
        item.type = "button";
        item.textContent = label;
        item.setAttribute("role", "menuitem");
        item.className = "no-drag flex h-7 w-full cursor-interaction select-none items-center justify-start rounded-lg border border-transparent px-2 text-left text-sm text-token-text-primary enabled:hover:bg-token-list-hover-background disabled:cursor-default disabled:opacity-40";
        if (danger) item.style.color = "var(--color-text-danger)";
        item.disabled = disabled;
        item.addEventListener("click", () => {
          openPluginMenuId = null;
          renderPlugins();
          handler();
        });
        menu.appendChild(item);
      };
      if (!plugin.bundled && plugin.update?.supported) {
        appendItem(labels.pluginCheckUpdate, () => runPluginAction(plugin, "check-update"), {
          disabled: pluginOperationIds.has(plugin.id) || pluginUpdateIsActive(plugin) || !connected,
        });
        appendItem(
          plugin.update?.automatic === true ? labels.disablePluginAutoUpdate : labels.enablePluginAutoUpdate,
          () => runPluginAction(plugin, "auto-update"),
          { disabled: pluginOperationIds.has(plugin.id) || !connected },
        );
      }
      appendItem(labels.pluginUpdateDetails, openDetails);
      const notes = releaseNotes.cloneNode(true);
      notes.setAttribute("role", "menuitem");
      notes.className = "flex h-7 items-center rounded-lg px-2 text-sm hover:bg-token-list-hover-background";
      menu.appendChild(notes);
      appendItem(labels.reloadOne, () => runPluginAction(plugin, "reload"), {
        disabled: pluginOperationIds.has(plugin.id) || !plugin.enabled || plugin.status === "invalid" || !connected,
      });
      if (!plugin.bundled) appendItem(labels.remove, () => runPluginAction(plugin, "remove"), { danger: true, disabled: !connected });
      wrapper.appendChild(menu);
      return wrapper;
    }

    function pluginUpdatePanel(plugin) {
      const state = plugin.bundled ? "bundled" : String(plugin.update?.state || "unsupported");
      const failed = state === "failed" || state === "rolledBack";
      const stateText = plugin.bundled ? labels.pluginBundledUpdate : plugin.update?.supported ? labels.pluginUpdateState(state) : labels.pluginUnsupportedUpdate;
      const active = pluginUpdateIsActive(plugin);
      const needsAttention = failed || active || ["available", "awaitingConfirmation", "waitingForEnable", "waitingForRenderer"].includes(state);
      let updateAction = null;
      if (!plugin.bundled && plugin.update?.supported) {
        updateAction = actionButton(pluginUpdateActionLabel(plugin));
        updateAction.className += " shrink-0";
        updateAction.style.minWidth = "112px";
        updateAction.hidden = !needsAttention;
        updateAction.setAttribute("aria-busy", active ? "true" : "false");
        const updateStateForAction = String(plugin.update?.state || "unsupported");
        const updateIsActive = pluginUpdateIsActive(plugin);
        const updateActionKind = updateStateForAction === "downloading"
          ? "cancel-update"
          : ["available", "awaitingConfirmation", "waitingForEnable", "waitingForRenderer"].includes(updateStateForAction)
            ? "update"
            : "check-update";
        updateAction.disabled = busy || pluginOperationIds.has(plugin.id) || !connected ||
          (updateIsActive && updateStateForAction !== "downloading") || (updateActionKind === "update" && !plugin.enabled);
        if (updateActionKind === "update" && !plugin.enabled) updateAction.title = labels.pluginEnableFirst;
        updateAction.addEventListener("click", () => runPluginAction(plugin, updateActionKind));
      }
      const summary = document.createElement("div");
      summary.className = "flex min-w-0 flex-wrap items-center gap-2 text-xs text-secondary";
      summary.style.minHeight = "24px";
      summary.hidden = !needsAttention;
      const badge = document.createElement("button");
      badge.type = "button";
      badge.dataset.codexLoaderSettings = "plugin-update-status";
      badge.className = "inline-flex shrink-0 items-center gap-1.5 rounded-md border border-default px-2 py-0.5 text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2";
      badge.style.color = failed ? "var(--color-text-danger,#dc2626)" : ["available", "awaitingConfirmation", "waitingForEnable", "waitingForRenderer"].includes(state) ? "var(--color-accent-blue,#2f9bf4)" : "inherit";
      badge.setAttribute("aria-label", `${plugin.name || plugin.id}: ${stateText}, ${labels.pluginUpdateDetails}`);
      badge.setAttribute("aria-haspopup", "dialog");
      const indicator = document.createElement("span");
      indicator.setAttribute("aria-hidden", "true");
      indicator.style.cssText = "display:inline-flex;width:12px;height:12px;align-items:center;justify-content:center;";
      indicator.innerHTML = active
        ? '<svg data-codex-loader-update-spinner width="12" height="12" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="2" opacity=".2"/><path d="M8 2a6 6 0 0 1 6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>'
        : `<span>${failed ? "!" : ["upToDate", "succeeded"].includes(state) ? "✓" : "•"}</span>`;
      const badgeLabel = document.createElement("span");
      badgeLabel.textContent = stateText;
      badge.append(indicator, badgeLabel);
      const openDetails = () => showDialog({
        title: `${plugin.name || plugin.id} · ${labels.pluginUpdateDetails}`,
        body: [stateText, `${labels.currentVersion}: ${plugin.version}`, pluginRepository(plugin), labels.pluginAutoUpdateInline(pluginAutoUpdateStatus(plugin)), plugin.agentSkill ? labels.skillState(plugin.agentSkill, plugin.agentSkillStatus || "unavailable") : "", plugin.update?.availableVersion ? `${labels.availableVersion}: ${plugin.update.availableVersion}` : "", labels.pluginLastChecked(formatTime(plugin.update?.lastCheckedAt, labels)), plugin.update?.error || ""].filter(Boolean).join("\n\n"),
        buttons: [{ label: labels.close, value: "close" }],
      });
      badge.addEventListener("click", openDetails);
      summary.appendChild(badge);
      const releaseNotes = document.createElement("a");
      releaseNotes.dataset.codexLoaderSettings = "plugin-release-notes";
      releaseNotes.className = "shrink-0 rounded-md px-1 underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2";
      releaseNotes.textContent = labels.pluginReleaseNotes;
      const releaseUrl = String(plugin.update?.releaseUrl || "");
      const repository = pluginRepository(plugin);
      if (/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/(?:tag\/[^\s?#]+|latest)$/.test(releaseUrl)) releaseNotes.href = releaseUrl;
      else if (/^[\w.-]+\/[\w.-]+$/.test(repository)) releaseNotes.href = `https://github.com/${repository}/releases/latest`;
      if (releaseNotes.href) {
        releaseNotes.target = "_blank";
        releaseNotes.rel = "noopener noreferrer";
        releaseNotes.title = releaseNotes.href;
      } else {
        releaseNotes.setAttribute("aria-disabled", "true");
        releaseNotes.style.opacity = ".4";
        releaseNotes.title = labels.pluginReleaseNotesUnavailable;
      }
      summary.appendChild(releaseNotes);
      const progress = document.createElement("div");
      progress.dataset.codexLoaderSettings = "plugin-update-progress";
      progress.hidden = !active;
      progress.style.cssText = `height:3px;border-radius:99px;overflow:hidden;background:color-mix(in srgb,currentColor 10%,transparent);visibility:${active ? "visible" : "hidden"};`;
      progress.setAttribute("role", "progressbar");
      progress.setAttribute("aria-label", `${plugin.name || plugin.id}: ${stateText}`);
      progress.setAttribute("aria-hidden", active ? "false" : "true");
      progress.setAttribute("aria-valuemin", "0");
      progress.setAttribute("aria-valuemax", "100");
      const amount = typeof plugin.update?.progress === "number" ? Math.max(0, Math.min(100, Math.round(plugin.update.progress * 100))) : null;
      if (amount !== null) progress.setAttribute("aria-valuenow", String(amount));
      const fill = document.createElement("div");
      fill.style.cssText = `height:100%;border-radius:inherit;background:var(--color-accent-blue,#2f9bf4);width:${amount === null ? 100 : amount}%;opacity:${amount === null ? ".45" : "1"};`;
      progress.appendChild(fill);
      return { summary, progress, action: updateAction, openDetails, releaseNotes };
    }

    function pluginAutoUpdateStatus(plugin) {
      if (plugin.bundled) return labels.pluginBundledUpdate;
      if (!plugin.update?.supported) return labels.pluginUnsupportedUpdate;
      return plugin.update?.automatic === true ? labels.pluginAutoUpdateEnabled : labels.pluginAutoUpdateDisabled;
    }

    function renderPlugins() {
      const existingRows = new Map(Array.from(pluginsCard.children)
        .filter((row) => row instanceof HTMLElement && row.dataset.pluginId)
        .map((row) => [row.dataset.pluginId, row]));
      const renderedRows = [];
      if (!plugins.length) {
        const empty = document.createElement("div");
        empty.className = "px-4 py-6 text-sm text-secondary";
        empty.textContent = labels.noPlugins;
        pluginsCard.replaceChildren(empty);
        return;
      }
      for (const plugin of plugins) {
        const rowFingerprint = JSON.stringify([plugin, busy, connected, pluginOperationIds.has(plugin.id), openPluginMenuId]);
        const existingRow = existingRows.get(plugin.id);
        if (existingRow?.dataset.pluginFingerprint === rowFingerprint) {
          renderedRows.push(existingRow);
          continue;
        }
        const row = document.createElement("div");
        row.dataset.pluginId = plugin.id;
        row.dataset.pluginFingerprint = rowFingerprint;
        row.dataset.codexLoaderSettings = "plugin-market-row";
        row.setAttribute("role", "listitem");
        row.className = "group flex min-h-[68px] min-w-0 items-center gap-3 rounded-2xl p-2 hover:bg-token-list-hover-background";
        row.style.overflow = "visible";

        const info = document.createElement("div");
        info.className = "flex min-w-0 flex-1 flex-col gap-0.5";
        const titleRow = document.createElement("div");
        titleRow.className = "flex min-w-0 items-center gap-2";
        const title = document.createElement("div");
        title.className = "min-w-0 truncate text-sm font-medium text-token-text-primary";
        title.textContent = plugin.name || plugin.id;
        const documentationSummary = pluginDocumentationSummary(plugin);
        titleRow.appendChild(title);
        if (documentationSummary) titleRow.appendChild(pluginDocumentationHelp(plugin, documentationSummary, labels.documentation));
        const meta = document.createElement("div");
        meta.className = "min-w-0 break-words text-xs leading-5 text-secondary";
        const repository = pluginRepository(plugin);
        const author = pluginAuthor(plugin, repository);
        const repositoryAddress = repository ? `github.com/${repository}` : "—";
        meta.textContent = [author, repositoryAddress, `v${plugin.version}`, plugin.bundled ? labels.builtIn : "", plugin.enabled && plugin.status !== "running" ? labels.statusLabel(plugin.status) : "", plugin.legacy ? labels.legacy : ""].filter(Boolean).join(" · ");
        meta.title = `${author} · ${repositoryAddress}`;
        info.append(titleRow, meta);
        if (plugin.agentSkill && ["conflict", "unavailable"].includes(plugin.agentSkillStatus || "unavailable")) {
          const skillStatus = document.createElement("div");
          skillStatus.className = "truncate text-xs text-secondary";
          skillStatus.textContent = labels.skillState(plugin.agentSkill, plugin.agentSkillStatus || "unavailable");
          info.appendChild(skillStatus);
        }
        const updateView = pluginUpdatePanel(plugin);
        info.append(updateView.summary, updateView.progress);
        if (plugin.error) {
          const error = document.createElement("div");
          error.className = "truncate text-xs text-token-charts-red";
          error.textContent = plugin.error;
          error.title = plugin.error;
          info.appendChild(error);
        }

        const actions = document.createElement("div");
        actions.className = "flex shrink-0 items-center gap-2";
        if (updateView.action) actions.appendChild(updateView.action);
        actions.append(switchControl(plugin), pluginActionsMenu(plugin, updateView.openDetails, updateView.releaseNotes));
        row.append(info, actions);
        renderedRows.push(row);
      }
      pluginsCard.replaceChildren(...renderedRows);
    }

    const dismissPluginMenu = (event) => {
      if (!openPluginMenuId) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("[data-codex-loader-plugin-menu]")) return;
      openPluginMenuId = null;
      renderPlugins();
    };
    const dismissPluginMenuOnEscape = (event) => {
      if (event.key !== "Escape" || !openPluginMenuId) return;
      openPluginMenuId = null;
      renderPlugins();
    };
    document.addEventListener("click", dismissPluginMenu);
    document.addEventListener("keydown", dismissPluginMenuOnEscape);

    async function runPluginUpdateAction(plugin, action) {
      if (busy || pluginOperationIds.has(plugin.id) || plugin.bundled || !plugin.update?.supported) return;
      if (action === "update" && plugin.update?.state === "awaitingConfirmation") {
        const warnings = [
          `${plugin.name}: ${plugin.version} → ${plugin.update.availableVersion || labels.unknown}`,
          plugin.update.releaseUrl || "",
          Array.isArray(plugin.update.newPermissions) && plugin.update.newPermissions.length ? labels.pluginPermissionIncrease(plugin.update.newPermissions) : "",
          plugin.update.localChanges ? labels.pluginLocalChanges : "",
        ].filter(Boolean).join("\n\n");
        const choice = await showDialog({ title: labels.pluginUpdateConfirmTitle, body: warnings, buttons: [{ label: labels.cancel, value: "cancel" }, { label: labels.pluginUpdateConfirm, value: "confirm", primary: true }] });
        if (choice !== "confirm") return;
      }
      pluginOperationIds.add(plugin.id);
      try {
        if (action === "check-update") {
          plugin.update = { ...plugin.update, state: "checking", progress: null, error: null };
          renderPlugins();
          const snapshots = await requestBridge("check_plugin_updates", { ids: [plugin.id] });
          feedback.textContent = `${plugin.name}: ${pluginUpdateSummary(snapshots)}`;
        } else if (action === "cancel-update") {
          await requestBridge("cancel_plugin_update", { id: plugin.id });
        } else if (plugin.update?.state === "awaitingConfirmation") {
          plugin.update = { ...plugin.update, state: "installing", progress: null, error: null };
          renderPlugins();
          await requestBridge("confirm_plugin_update", { id: plugin.id, token: plugin.update.confirmationToken });
        } else {
          plugin.update = { ...plugin.update, state: "downloading", progress: 0, error: null };
          renderPlugins();
          await requestBridge("start_plugin_update", { id: plugin.id });
        }
        pluginUpdateRefreshGrace = 8;
        await refresh({ preserveFeedback: true });
      } catch (error) {
        plugin.update = { ...plugin.update, state: "failed", progress: null, error: String(error?.message || error) };
      } finally {
        pluginOperationIds.delete(plugin.id);
        if (!disposed) {
          renderPlugins();
          schedulePluginUpdateRefresh();
        }
      }
    }

    async function runPluginAction(plugin, action) {
      if (["check-update", "update", "cancel-update"].includes(action)) return runPluginUpdateAction(plugin, action);
      if (busy) return;
      if (action === "remove") {
        const choice = await showDialog({ title: labels.removeTitle, body: `${plugin.name}\n\n${labels.removeDescription}`, buttons: [{ label: labels.cancel, value: "cancel" }, { label: labels.remove, value: "remove", danger: true }] });
        if (choice !== "remove") return;
      }
      setBusy(true, action === "reload" ? labels.reloadingStatus : labels.checking);
      try {
        if (action === "toggle") await requestBridge("set_plugin_enabled", { id: plugin.id, enabled: !plugin.enabled });
        else if (action === "auto-update") await requestBridge("set_plugin_auto_update", { id: plugin.id, enabled: plugin.update?.automatic !== true });
        else if (action === "reload") {
          const result = await requestBridge("reload_plugins", { ids: [plugin.id] });
          if (Array.isArray(result?.failed) && result.failed.length) throw new Error(`${labels.reloadFailed}: ${result.failed.join(", ")}`);
          feedback.textContent = labels.reloadComplete(Number(result?.scriptCount || 0), Number(result?.targetCount || 0));
        } else if (action === "remove") await requestBridge("remove_plugin", { id: plugin.id });
        await refresh({ preserveFeedback: action === "reload" });
      } catch (error) {
        feedback.className = "text-token-charts-red";
        feedback.textContent = String(error?.message || error || labels.reloadFailed);
      } finally {
        if (!disposed) setBusy(false, feedback.textContent);
      }
    }

    async function previewGitHubPlugin() {
      const url = await showDialog({
        title: labels.addGitHub, body: labels.githubHelp,
        input: { label: labels.githubUrl, placeholder: "https://github.com/owner/repository" },
        buttons: [{ label: labels.cancel, value: null }, { label: labels.githubContinue, readInput: true, primary: true }],
      });
      if (!url || disposed) return null;
      feedback.textContent = labels.githubContinue + "…";
      let result = await requestBridge("preview_plugin_github", { url });
      if (!result.preview && !disposed) {
        const asset = await showDialog({
          title: labels.githubAsset, body: labels.githubAssetHelp,
          input: { label: labels.githubAsset, options: result.assets },
          buttons: [{ label: labels.cancel, value: null }, { label: labels.githubContinue, readInput: true, primary: true }],
        });
        if (!asset || disposed) return null;
        // Pin the selection to the displayed release even if latest changes meanwhile.
        result = await requestBridge("preview_plugin_github", { url: result.releaseUrl, asset });
      }
      return result.preview;
    }

    async function addPlugin(command) {
      if (busy) return;
      setBusy(true);
      try {
        const preview = command === "preview_plugin_github" ? await previewGitHubPlugin() : await requestBridge(command, {});
        if (!preview || preview.cancelled) { feedback.textContent = ""; return; }
        if (disposed) { await requestBridge("cancel_plugin_install", { token: preview.token }); return; }
        const settingsText = preview.settingsMode === "page" ? labels.settingsPage : preview.settingsMode === "none" ? labels.settingsNone : labels.settingsLegacy;
        const body = [preview.description || preview.id, `${labels.version}: ${preview.version}`, preview.sourceUrl ? `${labels.githubSource}: ${preview.sourceUrl}` : "", preview.archiveSha256 ? `SHA-256: ${preview.archiveSha256}` : "", preview.replacesVersion ? labels.replaceNotice(preview.replacesVersion) : "", `${labels.permissions}: ${(preview.permissions || []).join(", ") || labels.none}`, preview.agentSkill ? labels.bundledSkill(preview.agentSkill) : "", `${labels.settingsSupport}: ${settingsText}`, preview.documentationExcerpt || ""].filter(Boolean).join("\n\n");
        const buttons = preview.replacesVersion
          ? [{ label: labels.cancel, value: "cancel" }, { label: labels.replacePackage, value: "replace", primary: true }]
          : [{ label: labels.cancel, value: "cancel" }, { label: labels.installDisabled, value: "disabled" }, { label: labels.installEnabled, value: "enabled", primary: true }];
        const choice = await showDialog({ title: `${labels.installTitle}: ${preview.name}`, body, buttons });
        if (choice === "cancel" || !choice) {
          await requestBridge("cancel_plugin_install", { token: preview.token });
          feedback.textContent = "";
          return;
        }
        await requestBridge("install_plugin", { token: preview.token, enabled: choice === "enabled" });
        await refresh();
      } catch (error) {
        feedback.className = "text-token-charts-red";
        feedback.textContent = String(error?.message || error);
      } finally {
        if (!disposed) setBusy(false, feedback.textContent);
      }
    }

    function showDialog({ title, body, buttons, input }) {
      return new Promise((resolve) => {
        const previouslyFocused = document.activeElement;
        const overlay = document.createElement("div");
        overlay.dataset.codexLoaderSettings = "dialog";
        overlay.style.cssText = "position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;background:color-mix(in srgb,black 42%,transparent);";
        const dialog = document.createElement("div");
        dialog.setAttribute("role", "dialog");
        dialog.setAttribute("aria-modal", "true");
        dialog.style.cssText = "box-sizing:border-box;width:min(520px,100%);max-height:min(680px,calc(100vh - 48px));overflow:auto;padding:22px;border:1px solid var(--color-border-default,color-mix(in srgb,currentColor 14%,transparent));border-radius:16px;background:var(--color-background-primary,#fff);box-shadow:0 18px 60px color-mix(in srgb,black 28%,transparent);";
        const heading = document.createElement("h2");
        heading.id = `codex-loader-dialog-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        dialog.setAttribute("aria-labelledby", heading.id);
        heading.className = "text-token-text-primary";
        heading.style.cssText = "margin:0;font-size:18px;font-weight:600;line-height:1.35;";
        heading.textContent = title;
        const content = document.createElement("div");
        content.className = "text-token-description-foreground";
        content.style.cssText = "margin-top:12px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.55;";
        content.textContent = body;
        let field = null;
        let fieldLabel = null;
        if (input) {
          fieldLabel = document.createElement("label");
          fieldLabel.style.cssText = "display:block;margin-top:16px;font-size:13px;";
          fieldLabel.textContent = input.label;
          field = document.createElement(input.options ? "select" : "input");
          field.setAttribute("aria-label", input.label);
          field.style.cssText = "box-sizing:border-box;display:block;width:100%;margin-top:8px;padding:10px;border:1px solid var(--color-border-default,#888);border-radius:8px;color:var(--color-text-primary,inherit);background:var(--color-background-primary,#fff);";
          if (input.options) {
            for (const value of input.options) {
              const option = document.createElement("option");
              option.value = value; option.textContent = value;
              field.appendChild(option);
            }
          } else {
            field.type = "url";
            field.maxLength = 2048;
            field.placeholder = input.placeholder || "";
            field.autocomplete = "off";
            field.spellcheck = false;
          }
          fieldLabel.appendChild(field);
        }
        const actions = document.createElement("div");
        actions.className = "flex flex-wrap items-center justify-end gap-2";
        actions.style.marginTop = "22px";
        let finished = false;
        const finish = (value) => {
          if (finished) return;
          finished = true;
          openDialogs.delete(cancelDialog);
          overlay.remove();
          if (!disposed && previouslyFocused instanceof HTMLElement && previouslyFocused.isConnected) previouslyFocused.focus();
          resolve(value);
        };
        const cancelDialog = () => finish(null);
        openDialogs.add(cancelDialog);
        const onKeyDown = (event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          finish(null);
        };
        for (const spec of buttons) {
          const button = actionButton(spec.label, { danger: Boolean(spec.danger) });
          if (spec.primary) button.style.background = "var(--color-accent-blue,#2f9bf4)", button.style.color = "white";
          button.addEventListener("click", () => {
            if (spec.readInput && !field.value.trim()) { field.focus(); return; }
            finish(spec.readInput ? field.value.trim() : spec.value);
          });
          if (spec.readInput) field.addEventListener("keydown", (event) => {
            if (event.key === "Enter") { event.preventDefault(); button.click(); }
          });
          actions.appendChild(button);
        }
        dialog.append(heading, content);
        if (fieldLabel) dialog.appendChild(fieldLabel);
        dialog.appendChild(actions);
        overlay.appendChild(dialog);
        overlay.addEventListener("click", (event) => { if (event.target === overlay) finish(null); });
        overlay.addEventListener("keydown", onKeyDown, true);
        document.body.appendChild(overlay);
        (field || actions.lastElementChild)?.focus();
      });
    }

    async function refresh({ preserveFeedback = false } = {}) {
      try {
        const [status, nextPlugins] = await Promise.all([
          requestBridge("get_app_status", {}),
          requestBridge("list_plugins", {}),
        ]);
        let nextUpdateStatus = null;
        let updateStatusError = null;
        try { nextUpdateStatus = await requestBridge("get_update_status", {}); }
        catch (error) { updateStatusError = error; }
        if (disposed) return;
        connected = Boolean(status && status.loader === "healthy" && status.targetCount > 0 && status.cdp !== "stopped");
        plugins = Array.isArray(nextPlugins) ? nextPlugins : [];
        managedPlugins = plugins;
        updateStatus = nextUpdateStatus || updateStatus;
        connection.value.textContent = connected ? labels.connected : labels.unavailable;
        connection.value.className = connected ? "min-w-0 shrink-0 truncate text-right text-token-text-primary" : "min-w-0 shrink-0 truncate text-right text-token-charts-red";
        pluginCount.value.textContent = String(plugins.filter((plugin) => plugin.status === "running").length);
        lastReload.value.textContent = formatTime(status?.lastInjectionAt, labels);
        targets.value.textContent = String(status?.targetCount ?? 0);
        safeMode.value.textContent = status?.safeMode ? labels.active : labels.off;
        lastError.value.textContent = status?.lastError || labels.none;
        lastError.value.title = lastError.value.textContent;
        if (!preserveFeedback) feedback.textContent = connected ? "" : labels.noTarget;
        feedback.className = "text-token-description-foreground";
        renderPlugins();
        schedulePluginUpdateRefresh();
        if (updateStatusError) {
          updateState.row.hidden = false;
          updateError.row.hidden = false;
          updateState.value.textContent = labels.updateStatus("failed");
          updateState.value.className = "min-w-0 max-w-[46%] shrink-0 truncate text-right text-sm text-token-charts-red";
          const errorText = labels.updateError("networkOrPackage", String(updateStatusError?.message || updateStatusError));
          updateError.value.textContent = errorText;
          updateError.value.title = errorText;
          updateError.value.className = "min-w-0 max-w-[62%] shrink-0 truncate text-right text-sm text-token-charts-red";
        } else {
          renderUpdateStatus();
        }
        scheduleSync();
      } catch (error) {
        if (disposed) return;
        connected = false;
        connection.value.textContent = labels.disconnected;
        connection.value.className = "min-w-0 shrink-0 truncate text-right text-token-charts-red";
        feedback.className = "text-token-charts-red";
        feedback.textContent = String(error?.message || error || labels.sidecarUnavailable);
        renderPlugins();
      }
      for (const button of [checkPluginUpdatesButton, addArchiveButton, addGitHubButton, reloadAllButton, restartButton]) button.disabled = busy || !connected;
      checkPluginUpdatesButton.disabled ||= !plugins.some(plugin => !plugin.bundled && plugin.update?.supported) || pluginOperationIds.size > 0;
    }

    checkPluginUpdatesButton.addEventListener("click", async () => {
      if (busy || checkingPluginUpdates || pluginOperationIds.size > 0) return;
      const candidates = plugins.filter((plugin) => !plugin.bundled && plugin.update?.supported);
      if (!candidates.length) return;
      checkingPluginUpdates = true;
      checkPluginUpdatesButton.textContent = labels.pluginCheckingUpdate;
      checkPluginUpdatesButton.setAttribute("aria-busy", "true");
      for (const plugin of candidates) plugin.update = { ...plugin.update, state: "checking", progress: null, error: null };
      setBusy(true);
      try {
        const snapshots = await requestBridge("check_plugin_updates", {});
        feedback.textContent = pluginUpdateSummary(snapshots);
        checkPluginUpdatesButton.title = feedback.textContent;
        checkPluginUpdatesButton.textContent = snapshots.some(snapshot => ["failed", "rolledBack"].includes(snapshot.state)) ? labels.pluginCheckFailed : labels.pluginChecked;
        await refresh({ preserveFeedback: true });
      } catch (error) {
        checkPluginUpdatesButton.textContent = labels.pluginCheckFailed;
        feedback.textContent = String(error?.message || error);
        checkPluginUpdatesButton.title = String(error?.message || error);
        for (const plugin of candidates) plugin.update = { ...plugin.update, state: "failed", progress: null, error: String(error?.message || error) };
      } finally {
        checkingPluginUpdates = false;
        checkPluginUpdatesButton.setAttribute("aria-busy", "false");
        if (!disposed) setBusy(false, feedback.textContent);
      }
    });
    addArchiveButton.addEventListener("click", () => addPlugin("pick_plugin_archive"));
    addGitHubButton.addEventListener("click", () => addPlugin("preview_plugin_github"));
    reloadAllButton.addEventListener("click", async () => {
      if (busy) return;
      setBusy(true, labels.reloadingStatus);
      try {
        const result = await requestBridge("reload_plugins", {});
        if (Array.isArray(result?.failed) && result.failed.length) throw new Error(`${labels.reloadFailed}: ${result.failed.join(", ")}`);
        feedback.textContent = labels.reloadComplete(Number(result?.scriptCount || 0), Number(result?.targetCount || 0));
        await refresh({ preserveFeedback: true });
      } catch (error) {
        feedback.className = "text-token-charts-red";
        feedback.textContent = String(error?.message || error || labels.reloadFailed);
      } finally {
        if (!disposed) setBusy(false, feedback.textContent);
      }
    });
    restartButton.addEventListener("click", async () => {
      const choice = await showDialog({ title: labels.restartDialogTitle, body: labels.restartDescription, buttons: [{ label: labels.cancel, value: "cancel" }, { label: labels.restartConfirm, value: "restart", primary: true }] });
      if (choice !== "restart") return;
      restartButton.disabled = true;
      feedback.textContent = labels.restarting;
      try { await requestBridge("restart_codex", {}); }
      catch (error) { feedback.textContent = String(error?.message || error); restartButton.disabled = false; }
    });
    autoUpdateToggle.addEventListener("click", async () => {
      if (!connected || autoUpdateToggle.disabled) return;
      autoUpdateToggle.disabled = true;
      try {
        updateStatus = await requestBridge("set_auto_update", { enabled: updateStatus?.autoUpdate === false });
        renderedUpdateSnapshot = JSON.stringify(updateStatus || {});
        renderUpdateStatus();
      } catch (error) {
        showUpdateError(error);
      }
    });
    checkUpdateButton.addEventListener("click", async () => {
      updateStatus = { ...updateStatus, state: "checking", error: null, installerReady: false };
      renderUpdateStatus();
      try {
        updateStatus = await requestBridge("check_for_updates", {});
        renderedUpdateSnapshot = JSON.stringify(updateStatus || {});
        renderUpdateStatus();
      } catch (error) {
        updateStatus = { ...updateStatus, state: "failed", error: String(error?.message || error) };
        renderUpdateStatus();
        showUpdateError(error, updateStatus?.errorCode || "networkOrPackage");
      }
    });
    async function downloadInstaller() {
      const version = updateStatus?.availableVersion;
      updateStatus = { ...updateStatus, state: "downloading", progress: 0, requiresInstaller: true, installerReady: false, error: null };
      renderUpdateStatus();
      try { await requestBridge("prepare_installer_update", { version }); }
      catch (error) { updateStatus = { ...updateStatus, state: "failed" }; renderUpdateStatus(); showUpdateError(error); }
      scheduleUpdateRefresh(250);
    }
    installerDownloadButton.addEventListener("click", downloadInstaller);
    installUpdateButton.addEventListener("click", async () => {
      if (updateStatus?.requiresInstaller) {
        if (!updateStatus.installerReady) { await downloadInstaller(); return; }
        const version = updateStatus.availableVersion;
        const choice = await showDialog({ title: labels.installerInstall, body: labels.installerConfirm(version), buttons: [{ label: labels.cancel, value: "cancel" }, { label: labels.installerInstall, value: "install", primary: true }] });
        if (choice !== "install" || updateStatus.availableVersion !== version || !updateStatus.installerReady) return;
        updateStatus = { ...updateStatus, state: "switching", installerReady: false };
        renderUpdateStatus();
        try { await requestBridge("install_prepared_update", { version, confirmed: true }); }
        catch (error) { updateStatus = { ...updateStatus, state: "failed" }; renderUpdateStatus(); showUpdateError(error); }
        scheduleUpdateRefresh(250);
        return;
      }
      updateStatus = { ...updateStatus, state: "downloading", progress: 0, error: null };
      renderUpdateStatus();
      try {
        await requestBridge("start_update", {});
      } catch (error) {
        updateStatus = { ...updateStatus, state: "failed" };
        renderUpdateStatus();
        showUpdateError(error, updateStatus?.errorCode || "networkOrPackage");
      }
      scheduleUpdateRefresh(250);
    });
    cancelUpdateButton.addEventListener("click", async () => {
      cancelUpdateButton.disabled = true;
      try { await requestBridge("cancel_update", {}); }
      catch (error) { showUpdateError(error); }
      await refreshUpdateStatus();
    });

    void refresh();
    scheduleUpdateRefresh(1000);
    return () => {
      disposed = true;
      delete root.dataset.codexLoaderSettingsPage;
      for (const cancelDialog of openDialogs) cancelDialog();
      if (updateRefreshTimer) clearTimeout(updateRefreshTimer);
      updateRefreshTimer = 0;
      if (pluginUpdateRefreshTimer) clearTimeout(pluginUpdateRefreshTimer);
      pluginUpdateRefreshTimer = 0;
      document.removeEventListener("click", dismissPluginMenu);
      document.removeEventListener("keydown", dismissPluginMenuOnEscape);
      document.querySelectorAll('[data-codex-loader-settings="dialog"]').forEach((node) => node.remove());
    };
  }

  function createProjectFooter() {
    const labels = loaderLabels();
    const footer = document.createElement("section");
    footer.dataset.codexLoaderSettings = "project-footer";
    footer.setAttribute("aria-label", "Codex Script Loader");
    footer.className = "flex flex-col gap-5 border-t border-default pt-6";
    const heading = document.createElement("div");
    heading.className = "flex items-center gap-3";
    const icon = document.createElement("span");
    icon.className = "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-default text-default";
    icon.innerHTML = loaderIcon();
    const title = document.createElement("h2");
    title.className = "text-base font-medium text-default";
    title.textContent = "Codex Script Loader";
    const badge = document.createElement("span");
    badge.className = "rounded-md border border-default px-2 py-0.5 text-xs text-secondary";
    badge.textContent = `v${version}`;
    heading.append(icon, title, badge);
    const description = document.createElement("p");
    description.className = "text-sm text-secondary leading-relaxed";
    description.textContent = labels.aboutLoader;
    const author = document.createElement("p");
    author.className = "text-xs text-tertiary";
    author.textContent = labels.aboutAuthor;
    const link = (text, href) => {
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.className = "text-sm text-default underline underline-offset-4 rounded focus-visible:outline focus-visible:outline-2";
      anchor.textContent = text;
      return anchor;
    };
    const links = document.createElement("div");
    links.className = "flex flex-wrap gap-4";
    links.append(link(labels.aboutSource, "https://github.com/JHees/codex-script-loader"), link(labels.aboutFeedback, "https://github.com/JHees/codex-script-loader/issues"));
    const pluginHeading = document.createElement("h3");
    pluginHeading.className = "text-sm font-medium text-default pt-2";
    pluginHeading.textContent = labels.aboutPlugins;
    const plugins = document.createElement("div");
    plugins.className = "flex flex-wrap gap-3";
    // These are editorial links, independent of installed plugin state or lifecycle.
    for (const [name, summary, repository] of [
      ["Better UI Imropvement", labels.aboutBetterUi, "JHees/better-ui-improvements-for-codex"],
      ["Bridge", labels.aboutBridge, "JHees/chatgpt-codex-bridge"],
    ]) {
      const card = document.createElement("div");
      card.className = "flex min-w-0 flex-1 basis-60 flex-col gap-2 rounded-xl border border-default p-4";
      const nameLabel = document.createElement("h4");
      nameLabel.className = "text-sm font-medium text-default";
      nameLabel.textContent = name;
      const copy = document.createElement("p");
      copy.className = "flex-1 text-sm text-secondary leading-relaxed";
      copy.textContent = summary;
      const action = link(labels.viewRepository, `https://github.com/${repository}`);
      action.setAttribute("aria-label", `${name}: ${labels.viewRepository}`);
      card.append(nameLabel, copy, action);
      plugins.appendChild(card);
    }
    const supportRow = document.createElement("div");
    supportRow.className = "flex flex-wrap items-center gap-4";
    const support = document.createElement("p");
    support.className = "min-w-0 flex-1 text-xs text-secondary leading-relaxed";
    support.textContent = labels.aboutSupport;
    const star = link("☆ Star on GitHub", "https://github.com/JHees/codex-script-loader");
    star.className = "inline-flex shrink-0 items-center rounded-lg border border-default px-3 py-2 text-sm text-default hover:bg-token-list-hover-background focus-visible:outline focus-visible:outline-2";
    supportRow.append(support, star);
    footer.append(heading, description, author, links, pluginHeading, plugins, supportRow);
    return footer;
  }

  const loaderEntry = {
    id: "loader:runtime",
    ownerId: "loader",
    title: loaderLabels().settings,
    description: "",
    iconSvg: loaderIcon(),
    render: renderLoaderPage,
  };

  function combinedEntries() {
    loaderEntry.title = loaderLabels().settings;
    return [loaderEntry, ...pluginEntries()];
  }

  function sync() {
    if (stopped) return;
    const sidebar = findSidebar();
    if (!sidebar) {
      pendingActiveId = null;
      unmountSettingsUi();
      return;
    }
    if (sidebarRoot && sidebarRoot !== sidebar) {
      pendingActiveId = null;
      unmountSettingsUi();
    }
    if (activeId && !panelHost?.isConnected) {
      pendingActiveId = null;
      restoreNative();
    }
    const outer = sidebar;
    sidebarRoot = outer;
    const entries = combinedEntries();
    const activeEntryExists = !activeId || entries.some((entry) => entry.id === activeId);
    const mountedGroups = Array.from(document.querySelectorAll("[data-codex-loader-settings='pages-group']"));
    const existing = mountedGroups.find((node) => node.parentElement === outer) || null;
    for (const node of mountedGroups) {
      if (node !== existing) node.remove();
    }
    if (!entries.length) {
      existing?.remove();
      pagesGroup = null;
      return;
    }
    const desired = locale + "|" + entries.map((entry) => `${entry.id}|${entry.title}`).join("\n");
    if (existing?.dataset.fingerprint === desired) {
      pagesGroup = existing;
      return;
    }
    existing?.remove();
    const group = document.createElement("div");
    group.dataset.codexLoaderSettings = "pages-group";
    group.dataset.fingerprint = desired;
    group.lang = locale;
    group.className = "flex flex-col gap-1";
    const selectionStyle = document.createElement("style");
    selectionStyle.textContent = '[data-codex-loader-active] [data-settings-panel-slug] { background-color: transparent !important; }';
    group.appendChild(selectionStyle);
    const loaderGroup = document.createElement("div");
    loaderGroup.className = "flex flex-col gap-px";
    const groupLabels = loaderLabels();
    loaderGroup.appendChild(groupHeader(groupLabels.loaderGroup));
    for (const entry of entries) loaderGroup.appendChild(sidebarButton(entry));
    group.appendChild(loaderGroup);
    outer.appendChild(group);
    pagesGroup = group;
    applyActive();
    if (!activeEntryExists) setTimeout(() => activate(loaderEntry.id), 0);
  }

  function applyActive() {
    if (!pagesGroup) return;
    if (sidebarRoot) sidebarRoot.toggleAttribute("data-codex-loader-active", Boolean(activeId));
    for (const button of pagesGroup.querySelectorAll("button[data-codex-loader-settings]")) {
      const active = button.dataset.codexLoaderSettings === `nav:${activeId}`;
      button.classList.toggle("bg-token-list-hover-background", active);
      button.classList.toggle("hover:bg-token-list-hover-background", !active);
      button.classList.toggle("bg-primary-ghost-hover", active);
      button.classList.toggle("hover:bg-primary-ghost-hover", !active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
    if (activeId && sidebarRoot) {
      for (const button of sidebarRoot.querySelectorAll("button[aria-current='page']")) {
        if (!button.closest("[data-codex-loader-settings='pages-group']")) button.removeAttribute("aria-current");
      }
    }
  }

  function restoreNative() {
    try { activeTeardown?.(); } catch {}
    activeTeardown = null;
    activeId = null;
    if (panelHost) panelHost.style.display = "none";
    if (panelSurface?.isConnected) {
      for (const child of panelSurface.children) {
        if (!(child instanceof HTMLElement) || child === panelHost) continue;
        if (child.dataset.codexLoaderPreviousDisplay !== undefined) {
          child.style.display = child.dataset.codexLoaderPreviousDisplay;
          delete child.dataset.codexLoaderPreviousDisplay;
        }
      }
    }
    applyActive();
  }

  function unmountSettingsUi() {
    restoreNative();
    if (restoreHandler) sidebarRoot?.removeEventListener("click", restoreHandler, true);
    restoreHandler = null;
    sidebarRoot?.removeAttribute("data-codex-loader-active");
    pagesGroup?.remove();
    panelHost?.remove();
    sidebarRoot = null;
    pagesGroup = null;
    panelHost = null;
    panelSurface = null;
  }

  function activate(id, { languageChange = false } = {}) {
    const entry = combinedEntries().find((candidate) => candidate.id === id);
    if (stopped || !entry || !sidebarRoot || findSidebar() !== sidebarRoot) return;
    const content = findContentArea(sidebarRoot);
    if (!content) return;
    const surface = findNativePageSurface(content);
    if (!surface) return;
    try {
      if (languageChange) activeTeardown?.({ languageChange: true });
      else activeTeardown?.();
    } catch {}
    activeTeardown = null;
    activeId = id;
    pendingActiveId = null;
    const template = findNativePageTemplate(surface);
    panelSurface = surface;
    for (const child of surface.children) {
      if (!(child instanceof HTMLElement) || child === panelHost) continue;
      if (child.dataset.codexLoaderPreviousDisplay === undefined) child.dataset.codexLoaderPreviousDisplay = child.style.display || "";
      child.style.display = "none";
    }
    if (!panelHost || panelHost.parentElement !== surface) {
      panelHost?.remove();
      panelHost = document.createElement("div");
      panelHost.dataset.codexLoaderSettings = "panel-host";
      panelHost.className = template?.className || "mx-auto flex w-full flex-col max-w-3xl electron:min-w-[calc(320px*var(--codex-window-zoom))]";
      surface.appendChild(panelHost);
    }
    panelHost.lang = locale;
    panelHost.style.cssText = "";
    panelHost.style.display = "flex";
    panelHost.innerHTML = "";
    const shell = document.createElement("div");
    shell.dataset.codexLoaderSettings = "page-shell";
    shell.className = "flex w-full flex-col";
    const headerWrap = document.createElement("div");
    headerWrap.className = "pb-8";
    const header = document.createElement("header");
    header.className = "flex flex-col gap-4 px-[var(--detail-page-inline-inset,0px)]";
    const headerRow = document.createElement("div");
    headerRow.className = "flex min-w-0 items-start justify-between gap-4 flex-wrap";
    const titleStack = document.createElement("div");
    titleStack.className = "flex min-w-0 flex-1 basis-64 flex-col gap-1.5";
    const title = document.createElement("h1");
    title.className = "min-w-0 break-words text-default heading-lg font-normal";
    title.textContent = entry.title;
    titleStack.appendChild(title);
    if (entry.description) {
      const description = document.createElement("p");
      description.className = "text-sm text-secondary";
      description.textContent = entry.description;
      titleStack.appendChild(description);
    }
    headerRow.appendChild(titleStack);
    header.appendChild(headerRow);
    headerWrap.appendChild(header);
    const root = document.createElement("div");
    root.className = "flex flex-col gap-10";
    shell.append(headerWrap, root);
    panelHost.appendChild(shell);
    const cleanup = entry.render(root, { locale });
    if (typeof cleanup === "function") activeTeardown = cleanup;
    applyActive();
    if (!languageChange && restoredUiState?.activeId === id && Number.isFinite(restoredUiState.scrollTop)) {
      requestAnimationFrame(() => { if (panelSurface?.isConnected) panelSurface.scrollTop = restoredUiState.scrollTop; });
    }
    if (restoreHandler) sidebarRoot.removeEventListener("click", restoreHandler, true);
    restoreHandler = (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || target.closest("[data-codex-loader-settings='pages-group']")) return;
      pendingActiveId = null;
      restoreNative();
    };
    sidebarRoot.addEventListener("click", restoreHandler, true);
  }

  function scheduleSync() {
    if (stopped || scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      try { sync(); } catch (error) { console.warn("[codex-script-loader/settings] sync failed", error); }
    }, 80);
  }

  async function openNativeSettings() {
    const buses = new Set();
    for (const script of document.querySelectorAll('script[type="module"][src]')) {
      const url = new URL(script.src, document.baseURI);
      if (url.protocol !== "app:" || url.host !== "-") continue;
      const runtime = (await import(url.href)).__webpack_require__;
      if (!runtime?.c) continue;
      for (const entry of Object.values(runtime.c)) {
        for (const key of Object.keys(entry.exports ?? {})) {
          try {
            const value = entry.exports[key];
            if (!value || typeof value !== "object") continue;
            const handlers = Object.getOwnPropertyDescriptor(value, "handlers")?.value;
            if (handlers instanceof Map) {
              if (!handlers.has("navigate-to-route")) continue;
            } else {
              // Current desktop builds store listeners in a null-prototype dictionary.
              if (!handlers || Object.getPrototypeOf(handlers) !== null) continue;
              const listeners = Object.getOwnPropertyDescriptor(handlers, "navigate-to-route")?.value;
              if (!(listeners instanceof Set) || !listeners.size) continue;
            }
            if (typeof Object.getOwnPropertyDescriptor(Object.getPrototypeOf(value), "dispatchHostMessage")?.value === "function") buses.add(value);
          } catch {}
        }
      }
    }
    if (buses.size > 1) throw Object.assign(new Error("SETTINGS_NAVIGATION_AMBIGUOUS"), {code:"SETTINGS_NAVIGATION_AMBIGUOUS"});
    if (buses.size !== 1) return false;
    [...buses][0].dispatchHostMessage({type:"navigate-to-route", path:"/settings"});
    return true;
  }

  // A registered page handle can navigate only to itself, never to an arbitrary route.
  function openRegisteredPage(entry) {
    const failure = code => Object.assign(new Error(code), { code });
    if (stopped || pages.get(entry.id) !== entry) return Promise.reject(failure("SETTINGS_PAGE_UNREGISTERED"));
    if (openingPage) return openingPage.entry === entry ? openingPage.promise : Promise.reject(failure("SETTINGS_NAVIGATION_BUSY"));
    let timer = 0, settled = false, requestedSettings = false;
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    const finish = code => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (openingPage?.entry === entry) openingPage = null;
      if (code) reject(failure(code)); else resolve();
    };
    openingPage = { entry, promise, cancel: () => finish("SETTINGS_PAGE_UNREGISTERED") };
    const deadline = Date.now() + 5000;
    const tick = async () => {
      try {
        if (stopped || pages.get(entry.id) !== entry) { finish("SETTINGS_PAGE_UNREGISTERED"); return; }
        if (findSidebar()) {
          sync(); activate(entry.id);
          if (activeId === entry.id && panelHost?.isConnected) { finish(); return; }
        } else if (!requestedSettings) {
          requestedSettings = true;
          if (!await openNativeSettings()) { finish("SETTINGS_NAVIGATION_UNAVAILABLE"); return; }
          if (settled) return;
        }
        if (Date.now() >= deadline) { finish("SETTINGS_NAVIGATION_TIMEOUT"); return; }
        timer = setTimeout(tick, 80);
      } catch (error) { finish(/^SETTINGS_[A-Z_]+$/.test(error?.code) ? error.code : "SETTINGS_NAVIGATION_UNAVAILABLE"); }
    };
    tick();
    return promise;
  }

  const host = {
    version,
    implementationRevision,
    get locale() { return locale; },
    get composerLabels() {
      const { remove, showMore, showLess, savedInstructions } = loaderLabels();
      return { remove, showMore, showLess, savedInstructions };
    },
    subscribeLanguage(listener) {
      languageListeners.add(listener);
      return () => languageListeners.delete(listener);
    },
    start() {
      stopped = false;
      if (!languageObserver) {
        languageObserver = new MutationObserver(() => applyLanguage(preference));
        languageObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
        globalThis.addEventListener?.("storage", onLanguageStored);
      }
      if (!observer) {
        observer = new MutationObserver(scheduleSync);
        observer.observe(document.documentElement, {
          childList: true, subtree: true, attributes: true,
          attributeFilter: ["aria-label", "data-settings-panel-slug", "hidden"],
        });
      }
      scheduleSync();
      void refreshManagedPlugins();
      if (!managementRefreshTimer) managementRefreshTimer = setInterval(() => { void refreshManagedPlugins(); }, 4000);
      if (pendingActiveId === loaderEntry.id) setTimeout(() => activate(loaderEntry.id), 140);
    },
    registerPage(ownerId, manifest, page) {
      if (!page || typeof page.id !== "string" || !page.id || typeof page.title !== "string" || !page.title || typeof page.render !== "function") {
        throw new Error("settings page requires id, title and render(root)");
      }
      const id = `${ownerId}:${page.id}`;
      const entry = { ...page, id, ownerId, manifest };
      pages.set(id, entry);
      notifyLanguage(entry);
      scheduleSync();
      if (pendingActiveId === id) setTimeout(() => activate(id), 100);
      return { get locale() { return locale; }, open: () => openRegisteredPage(entry), unregister() {
        if (openingPage?.entry === entry) openingPage.cancel();
        if (pages.get(id) !== entry) return;
        pages.delete(id); if (activeId === id) { pendingActiveId = id; restoreNative(); } scheduleSync();
      } };
    },
    registerSection(ownerId, manifest, section) {
      if (!section || typeof section.id !== "string" || !section.id || typeof section.title !== "string" || !section.title || typeof section.render !== "function") {
        throw new Error("settings section requires id, title and render(root)");
      }
      const id = `${ownerId}:${section.id}`;
      const entry = { ...section, id, ownerId, manifest };
      sections.set(id, entry);
      notifyLanguage(entry);
      scheduleSync();
      return { get locale() { return locale; }, unregister() { sections.delete(id); if (activeId === `${ownerId}:sections`) restoreNative(); scheduleSync(); } };
    },
    snapshot() {
      return { version, locale, languagePreference: preference, builtinPageCount: 1, pageCount: pages.size, sectionCount: sections.size, activeId, mounted: Boolean(pagesGroup?.isConnected) };
    },
    stop() {
      stopped = true; openingPage?.cancel();
      languageObserver?.disconnect();
      languageObserver = null;
      globalThis.removeEventListener?.("storage", onLanguageStored);
      languageListeners.clear();
      runtime.settingsUiState = { activeId: activeId || pendingActiveId, scrollTop: panelSurface?.scrollTop || 0 };
      observer?.disconnect();
      observer = null;
      if (scanTimer) clearTimeout(scanTimer);
      scanTimer = 0;
      if (managementRefreshTimer) clearInterval(managementRefreshTimer);
      managementRefreshTimer = 0;
      unmountSettingsUi();
      document.querySelectorAll("[data-codex-loader-settings='pages-group']").forEach((node) => node.remove());
      pages.clear();
      sections.clear();
      pendingActiveId = null;
    },
  };
  runtime.settingsHost = host;
  host.start();
}

export function buildSettingsHostSource() {
  return `(${installSettingsHost.toString()})(${JSON.stringify(SETTINGS_HOST_VERSION)});`;
}

export { SETTINGS_HOST_VERSION };
