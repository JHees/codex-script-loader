using System.Text.Json;
using CodexScriptLoader.Core;

namespace CodexScriptLoader.Windows;

// Better UI reads localStorage directly during module evaluation. Both of its
// compatibility keys can be absent in a fresh Codex process.
internal sealed class ProjectColorStore(LoaderPaths paths, JsonlLogger logger)
{
    internal const string PluginId = "io.github.jhees.better-ui-imropvement";
    private const int MaxEntries = 4096;
    private const int MaxBytes = 1024 * 1024;
    private readonly string file = Path.Combine(paths.StateRoot, "project-colors.json");
    private readonly SemaphoreSlim writes = new(1, 1);
    private volatile bool enabled;

    internal static bool Supports(ScriptDescriptor script) =>
        script.Id == PluginId && script.Permissions.Contains("local-storage");

    public void Authorize(IReadOnlyList<ScriptDescriptor> scripts) => enabled = scripts.Any(Supports);

    private static bool ValidKey(string key) =>
        key.Length is > 0 and <= 1024 && !key.Any(char.IsControl) && key != "__proto__";

    private static bool ValidColor(string? color) =>
        color is "blue" or "green" or "yellow" or "red" or "pink" or "purple" or "gray" or "none";

    private async Task<Dictionary<string, string>?> ReadAsync(CancellationToken token)
    {
        if (!File.Exists(file)) return null;
        if (new FileInfo(file).Length > MaxBytes) throw new InvalidDataException("Oversized project color file.");
        var colors = await AtomicJsonFile.ReadAsync<Dictionary<string, string>>(file, token).ConfigureAwait(false);
        if (colors is null || colors.Count > MaxEntries || colors.Any(kv => !ValidKey(kv.Key) || !ValidColor(kv.Value)))
            throw new InvalidDataException("Invalid project color file.");
        return colors;
    }

    public async Task SaveAsync(JsonElement payload, CancellationToken token)
    {
        if (!enabled || !payload.TryGetProperty("changes", out var changes) || changes.ValueKind != JsonValueKind.Object)
            throw new InvalidOperationException("Project color changes unavailable.");

        await writes.WaitAsync(token).ConfigureAwait(false);
        try
        {
            var colors = await ReadAsync(token).ConfigureAwait(false) ?? new Dictionary<string, string>();
            var changed = false;
            foreach (var entry in changes.EnumerateObject())
            {
                if (!ValidKey(entry.Name)) throw new InvalidDataException("Invalid project color key.");
                if (entry.Value.ValueKind == JsonValueKind.Null)
                {
                    changed |= colors.Remove(entry.Name);
                    continue;
                }
                if (entry.Value.ValueKind != JsonValueKind.String || !ValidColor(entry.Value.GetString()))
                    throw new InvalidDataException("Invalid project color.");
                var color = entry.Value.GetString()!;
                changed |= !colors.TryGetValue(entry.Name, out var previous) || previous != color;
                colors[entry.Name] = color;
            }
            if (!changed) return;
            if (colors.Count > MaxEntries || JsonSerializer.SerializeToUtf8Bytes(colors, AtomicJsonFile.Options).Length > MaxBytes)
                throw new InvalidDataException("Too many project colors.");
            // An empty map after an explicit reset must override legacy colors on the next launch.
            await AtomicJsonFile.WriteAsync(file, colors, token).ConfigureAwait(false);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or InvalidDataException)
        {
            logger.Warn("project-colors-save-failed", new { type = error.GetType().Name });
            throw new InvalidOperationException("Could not save project colors.");
        }
        finally { writes.Release(); }
    }

    public async Task DrainAsync()
    {
        await writes.WaitAsync().ConfigureAwait(false);
        writes.Release();
    }

    public async Task<string> PrepareAsync(CancellationToken token)
    {
        if (!enabled) return Cleanup;
        await writes.WaitAsync(token).ConfigureAwait(false);
        try
        {
            var colors = await ReadAsync(token).ConfigureAwait(false);
            return Cleanup + Bootstrap + "(" + JsonSerializer.Serialize(colors) + ");\n";
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or InvalidDataException)
        {
            logger.Warn("project-colors-load-failed", new { type = error.GetType().Name });
            // Keep the renderer functional. SaveAsync also validates the file before replacing it.
            return Cleanup + Bootstrap + "(null);\n";
        }
        finally { writes.Release(); }
    }

    private const string Cleanup = "globalThis.__codexLoaderProjectColors?.abort?.();\n";

    private const string Bootstrap = """
    ((saved) => {
      if (window !== window.top || location.origin !== "app://-") return;
      const controller = globalThis.__codexLoaderProjectColors = new AbortController();
      const suffix = "sidebar-project-backgrounds:colors";
      const primary = "codex-script-loader:io.github.jhees.better-ui-imropvement:" + suffix;
      const legacy = "better-ui-imropvement-ui-improvements:" + suffix;
      const oldLoader = "codex-script-loader:co.bennett.ui-improvements:" + suffix;
      const cache = "__codexppSidebarProjectColorPrefs";
      const read = key => {
        try {
          const value = JSON.parse(localStorage.getItem(key));
          if (value && typeof value === "object" && !Array.isArray(value)) return value;
        } catch {}
        return null;
      };
      const send = changes => {
        const bridge = globalThis.__codexScriptLoaderHostBridge;
        // Leave room for the bridge envelope within its 16 KiB UTF-8 limit.
        const entries = Object.entries(changes);
        if (entries.length > 1 && JSON.stringify(changes).length > 5000) {
          const mid = Math.floor(entries.length / 2);
          send(Object.fromEntries(entries.slice(0, mid)));
          send(Object.fromEntries(entries.slice(mid)));
          return;
        }
        bridge?.request("save_project_colors", { changes }).catch(() => console.warn("Could not save project colors"));
      };
      let previous = saved ?? { ...read(legacy), ...read(oldLoader), ...read(primary), ...window[cache] };
      if (saved === null && Object.keys(previous).length) send(previous);
      if (saved !== null || Object.keys(previous).length) {
        window[cache] = { ...previous };
        try {
          const data = JSON.stringify(previous);
          localStorage.setItem(primary, data);
          localStorage.setItem(legacy, data);
          if (localStorage.getItem(oldLoader) !== null) localStorage.setItem(oldLoader, data);
        } catch {}
      }
      // Better UI also writes its whole map during reads. Only genuine color events
      // carry edits. Diff against this window's prior map so stale windows cannot
      // revert unrelated projects. A null entry means "Automatic".
      window.addEventListener("codexpp-sidebar-project-colors-changed", () => {
        const next = window[cache];
        if (!next || typeof next !== "object" || Array.isArray(next)) return;
        const changes = Object.create(null);
        for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
          if (previous[key] !== next[key]) changes[key] = Object.hasOwn(next, key) ? next[key] : null;
        }
        previous = { ...next };
        if (Object.keys(changes).length) {
          send(changes);
          // The conversation color handler reads this older namespace again
          // during the same event. Do not let it resurrect a removed choice.
          try {
            if (localStorage.getItem(oldLoader) !== null) localStorage.setItem(oldLoader, JSON.stringify(next));
          } catch {}
        }
      }, { signal: controller.signal });
    })
    """;
}
