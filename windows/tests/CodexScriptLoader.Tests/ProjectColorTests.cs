using System.Diagnostics;
using System.Text.Json;
using CodexScriptLoader.Core;
using CodexScriptLoader.Windows;

namespace CodexScriptLoader.Tests;

internal static partial class Program
{
    private static async Task TestProjectColorRestartAsync(string testRoot)
    {
        var paths = LoaderPaths.FromRoot(Path.Combine(testRoot, "project-colors"));
        await CreateTestPluginAsync(paths, ProjectColorStore.PluginId, permissions: ["local-storage"]);
        var script = await ScriptRegistry.LoadDescriptorAsync(Path.Combine(paths.ScriptsRoot, ProjectColorStore.PluginId));
        using var logger = new JsonlLogger(paths.LogsRoot);
        var file = Path.Combine(paths.StateRoot, "project-colors.json");
        var store = new ProjectColorStore(paths, logger);
        var edit = JsonSerializer.SerializeToElement(new { changes = new { sample = "purple" } });
        store.Authorize([script with { Permissions = [] }]);
        await ThrowsAsync<InvalidOperationException>(() => store.SaveAsync(edit, default), "No color access without permission");
        store.Authorize([script]);
        await ColorRendererAsync(store, """
            assert.equal(localStorage.getItem(primary), null);
            pick({ sample: 'red', 'id:1': 'red', '其他': 'none' });
            pick({ sample: 'purple', 'id:1': 'purple', '其他': 'none' });
            """);
        True(File.Exists(file), "Captured color edits persisted by host");

        // New store, new Node process, no shared localStorage. Both windows start
        // from the same snapshot, then each modifies a different project.
        var restarted = new ProjectColorStore(paths, logger);
        restarted.Authorize([script]);
        var stale = await restarted.PrepareAsync(default);
        await ColorRendererAsync(restarted, """
            assert.deepEqual(JSON.parse(localStorage.getItem(primary)), { sample:'purple', 'id:1':'purple', '其他':'none' });
            assert.equal(localStorage.getItem(primary), localStorage.getItem(legacy));
            pick({ sample:'green', 'id:1':'green', '其他':'none' });
            """);
        await ColorRendererAsync(restarted, "pick({ sample:'purple', 'id:1':'purple' });", stale);
        await ColorRendererAsync(restarted, """
            assert.deepEqual(JSON.parse(localStorage.getItem(primary)), { sample:'green', 'id:1':'green' });
            pick({});
            """);
        await ColorRendererAsync(restarted, """
            assert.deepEqual(JSON.parse(localStorage.getItem(primary)), {});
            assert.deepEqual(window.__codexppSidebarProjectColorPrefs, {});
            """, setup: "localStorage.setItem(legacy, JSON.stringify({sample:'yellow'}));");
        await ThrowsAsync<InvalidOperationException>(() => restarted.SaveAsync(
            JsonSerializer.SerializeToElement(new { changes = new { sample = "invalid" } }), default), "Invalid color rejected");
        restarted.Authorize([]);
        await ThrowsAsync<InvalidOperationException>(() => restarted.SaveAsync(edit, default), "Disabled plugin cannot change colors");
        await File.WriteAllTextAsync(file, "{broken");
        restarted.Authorize([script]);
        await ColorRendererAsync(restarted, "assert.equal(localStorage.getItem(primary), null);");
        await ThrowsAsync<InvalidOperationException>(() => restarted.SaveAsync(edit, default), "Corrupt backup cannot be overwritten");
        Equal("{broken", await File.ReadAllTextAsync(file), "Corrupt state left untouched");

        var imported = new ProjectColorStore(LoaderPaths.FromRoot(Path.Combine(testRoot, "import-colors")), logger);
        imported.Authorize([script]);
        await ColorRendererAsync(imported, "assert.equal(window.__codexppSidebarProjectColorPrefs['项目800'], 'pink');",
            setup: """
                localStorage.setItem(legacy, JSON.stringify(Object.fromEntries(
                  Array.from({length: 801}, (_, i) => ['项目'+i, 'pink']))));
                localStorage.setItem(primary, JSON.stringify({'项目0':'gray'}));
                """);
        await ColorRendererAsync(imported, """
            assert.equal(Object.keys(window.__codexppSidebarProjectColorPrefs).length, 801);
            assert.equal(window.__codexppSidebarProjectColorPrefs['项目0'], 'gray');
            """);
    }

    private static async Task ColorRendererAsync(ProjectColorStore store, string actions, string? prelude = null, string setup = "")
    {
        var start = new ProcessStartInfo("node")
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            StandardInputEncoding = new System.Text.UTF8Encoding(false), RedirectStandardOutput = true,
            StandardOutputEncoding = System.Text.Encoding.UTF8,
        };
        start.ArgumentList.Add("--input-type=commonjs");
        var source = """
            const assert = require('node:assert/strict');
            const window = globalThis.window = new EventTarget();
            window.top = window;
            const location = {origin:'app://-'};
            const data = new Map();
            const localStorage = { getItem:k=>data.get(k)??null, setItem:(k,v)=>data.set(k,v) };
            const suffix = 'sidebar-project-backgrounds:colors';
            const primary = 'codex-script-loader:io.github.jhees.better-ui-imropvement:' + suffix;
            const legacy = 'better-ui-imropvement-ui-improvements:' + suffix;
            globalThis.__codexScriptLoaderHostBridge = { request(command, payload) {
              assert.equal(command, 'save_project_colors');
              assert.ok(Buffer.byteLength(JSON.stringify({ version:1, id:'test', command, payload })) <= 16384);
              console.log(JSON.stringify(payload));
              return Promise.resolve();
            }};
            function pick(colors) {
              window.__codexppSidebarProjectColorPrefs = colors;
              localStorage.setItem(primary, JSON.stringify(colors));
              window.dispatchEvent(new Event('codexpp-sidebar-project-colors-changed'));
            }
            """ + "\n" + setup + "\n" + (prelude ?? await store.PrepareAsync(default)) + actions;
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Node fixture did not start.");
        var output = process.StandardOutput.ReadToEndAsync();
        await process.StandardInput.WriteAsync(source);
        process.StandardInput.Close();
        await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
        Equal(0, process.ExitCode, "Project color renderer fixture");
        var edits = (await output).Split('\n', StringSplitOptions.RemoveEmptyEntries);
        await Task.WhenAll(edits.Select(line => store.SaveAsync(JsonSerializer.Deserialize<JsonElement>(line), default)));
    }
}
