import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { buildSettingsHostSource } from "../src/settings-host.mjs";

const source = await readFile(new URL("../src/settings-host.mjs", import.meta.url), "utf8");
const key = "codex-script-loader:settings:language";

function fixture(lang, preference) {
  let observeLang = null, storageListener = null;
  const values = new Map([[key, preference]]);
  const context = vm.createContext({
    document: { documentElement: { lang }, querySelectorAll: () => [] },
    __codexScriptLoader: {}, localStorage: { getItem: k => values.get(k) },
    addEventListener(type, listener) { if (type === "storage") storageListener = listener; },
    removeEventListener(type, listener) { if (type === "storage" && listener === storageListener) storageListener = null; },
    MutationObserver: class {
      constructor(fn) { this.fn = fn; }
      observe(_, options) { if (options.attributeFilter.includes("lang")) observeLang = this.fn; }
      disconnect() { if (observeLang === this.fn) observeLang = null; }
    },
    setTimeout: () => 1, setInterval: () => 2, clearInterval() {}, clearTimeout() {},
  });
  vm.runInContext(buildSettingsHostSource(), context);
  const host = context.__codexScriptLoader.settingsHost;
  return {
    host,
    changeCodex(next) { context.document.documentElement.lang = next; observeLang?.(); },
    changeStored(next) { values.set(key, next); storageListener?.({ key }); },
    stopped() { return !observeLang && !storageListener; },
  };
}

test("settings pages and sections follow Codex, share overrides and stop receiving updates after cleanup", () => {
  const f = fixture("zh-CN", "invalid");
  const pages = [], sections = [];
  const spec = { id: "main", title: "Demo", render() {} };
  const handle = f.host.registerPage("example", {}, { ...spec, onLanguageChange: language => pages.push(language) });
  const section = f.host.registerSection("other", {}, { ...spec, onLanguageChange: language => sections.push(language) });
  assert.equal(f.host.snapshot().languagePreference, "auto");
  f.changeCodex("ko-KR");
  f.changeStored("de");
  f.changeCodex("fr-CA");
  assert.equal(handle.locale, "de");
  assert.equal(section.locale, "de");
  handle.unregister();
  f.changeStored(null);
  f.changeCodex("xx");
  assert.deepEqual(pages, ["zh", "ko", "de"]);
  assert.deepEqual(sections, ["zh", "ko", "de", "fr", "en"]);
  assert.equal(f.host.snapshot().locale, "en");
  f.host.stop();
  assert.ok(f.stopped());
  f.changeStored("es");
  assert.equal(sections.length, 5);
});

test("all supported languages cover management controls, updates, composer labels and dialogs", () => {
  const code = source.slice(source.indexOf("  function loaderLabels()"), source.indexOf("  function formatTime("));
  const keys = new Set([...source.matchAll(/(?:labels|loaderLabels\(\))\.(\w+)/g)].map(match => match[1]));
  const titles = { zh: "设置", en: "Settings", fr: "Paramètres", ja: "設定", ko: "설정", es: "Ajustes", de: "Einstellungen", pt: "Configurações" };
  for (const [locale, title] of Object.entries(titles)) {
    const labels = vm.runInNewContext(code + "\nloaderLabels()", { locale });
    assert.equal(labels.settings, title);
    for (const name of keys) assert.ok(labels[name], locale + " lacks " + name);
    assert.match(labels.installerConfirm("v123"), /v123/);
    assert.match(labels.pluginPermissionIncrease(["dom"]), /dom/);
    assert.ok(labels.pluginUpdateState("checking"));
    assert.ok(labels.updateStatus("downloading"));
    assert.ok(labels.showMore && labels.showLess && labels.savedInstructions);
  }
});

test("localized headings fall back to English, then to the original plugin strings", () => {
  const localize = vm.runInNewContext(source.slice(source.indexOf("  function localizedEntry("), source.indexOf("  function languagePicker(")) + "\nlocalizedEntry", { locale: "de" });
  const item = { title: "Demo", titles: { en: "English" }, descriptions: { de: "Deutsch" } };
  assert.equal(localize(item).title, "English");
  assert.equal(localize(item).description, "Deutsch");
  assert.equal(localize({ title: "Untranslated" }).title, "Untranslated");
  assert.equal(item.title, "Demo");
});
