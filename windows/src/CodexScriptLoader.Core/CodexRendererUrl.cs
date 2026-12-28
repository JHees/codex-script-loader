using System.Text.RegularExpressions;

namespace CodexScriptLoader.Core;

public enum CodexRendererKind { Unknown, Main, Detached, Project, Local }

public static partial class CodexRendererUrl
{
    [GeneratedRegex(@"\A/(?:local|g/g-p-[0-9a-fA-F]{32}/c)/[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}\z")]
    private static partial Regex ConversationRoute();

    public static bool IsAllowed(string value) => Classify(value) != CodexRendererKind.Unknown;

    public static CodexRendererKind Classify(string value)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) || uri.Scheme != "app" || uri.Host != "-" ||
            uri.UserInfo.Length != 0 || !uri.IsDefaultPort || uri.Fragment.Length != 0 ||
            uri.AbsolutePath is not ("/index.html" or "/detached-window.html")) return CodexRendererKind.Unknown;
        var detached = uri.AbsolutePath == "/detached-window.html";
        if (uri.Query.Length == 0) return detached ? CodexRendererKind.Detached : CodexRendererKind.Main;

        const string queryKey = "?initialRoute=";
        if (!uri.Query.StartsWith(queryKey, StringComparison.Ordinal) || uri.Query.Contains('&')) return CodexRendererKind.Unknown;
        var route = Uri.UnescapeDataString(uri.Query[queryKey.Length..]).Replace('+', ' ');
        if (!route.StartsWith('/') || route.StartsWith("//") || route.Contains('\\')) return CodexRendererKind.Unknown;
        var path = route.Split('?', '#')[0];
        if (detached) return path == "/detached-window" ? CodexRendererKind.Detached : CodexRendererKind.Unknown;
        if (path == "/") return CodexRendererKind.Main;
        // Uri normalizes paths and unescapes query keys, so verify the original prefix too.
        if (!value.StartsWith("app://-/index.html" + queryKey, StringComparison.Ordinal) ||
            value.AsSpan().ContainsAnyInRange('\0', ' ') || !ConversationRoute().IsMatch(route))
            return CodexRendererKind.Unknown;
        return route.StartsWith("/local/", StringComparison.Ordinal) ? CodexRendererKind.Local : CodexRendererKind.Project;
    }
}
