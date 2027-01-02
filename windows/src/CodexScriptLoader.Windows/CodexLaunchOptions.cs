using System.Text.Json;
using System.Text.Json.Serialization;
using CodexScriptLoader.Core;

namespace CodexScriptLoader.Windows;

internal sealed record CodexLaunchOptions([property: JsonPropertyName("userDataDir")] string? UserDataDir = null)
{
    public static CodexLaunchOptions Read(LoaderPaths paths)
    {
        CodexLaunchOptions options;
        try
        {
            using var stream = File.OpenRead(paths.LaunchOptionsPath);
            options = JsonSerializer.Deserialize<CodexLaunchOptions>(stream, JsonSerializerOptions.Strict)
                ?? throw new JsonException();
        }
        catch (FileNotFoundException)
        {
            return new();
        }
        catch (JsonException)
        {
            throw new InvalidDataException("Invalid launch-options.json. Expected a JSON object with an optional userDataDir string.");
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            throw new InvalidDataException("Cannot read launch-options.json. Check file permissions and whether another program has locked it.");
        }

        if (string.IsNullOrWhiteSpace(options.UserDataDir)) return new();
        options.ValidateDirectory();
        return options;
    }

    private void ValidateDirectory()
    {
        if (UserDataDir is null) return;
        if (!Path.IsPathFullyQualified(UserDataDir) || UserDataDir.IndexOfAny(Path.GetInvalidPathChars()) >= 0 ||
            !Directory.Exists(UserDataDir))
        {
            throw new InvalidDataException("In launch-options.json, userDataDir must be an absolute path to an existing directory.");
        }
    }

    public IReadOnlyList<string> BuildArguments(int port)
    {
        // The directory may have disappeared while waiting for the previous process to exit.
        ValidateDirectory();
        var arguments = new List<string>
        {
            "--remote-debugging-address=127.0.0.1",
            $"--remote-debugging-port={port}",
            $"--remote-allow-origins=http://127.0.0.1:{port}",
        };
        if (UserDataDir is not null) arguments.Add($"--user-data-dir={UserDataDir}");
        return arguments;
    }
}
