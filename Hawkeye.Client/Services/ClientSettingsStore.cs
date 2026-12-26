using System.IO;
using System.Text.Json;
using Hawkeye.Client.Models;

namespace Hawkeye.Client.Services;

public sealed class ClientSettingsStore
{
    private readonly JsonSerializerOptions _jsonOptions = new() { WriteIndented = true };
    public string SettingsPath => Path.Combine(AppContext.BaseDirectory, "clientsettings.json");

    public ClientSettings Load()
    {
        // Startup can now send heartbeats and previously queued captures. Never pick up
        // a credential implicitly from a backend config in an ancestor directory.
        if (!File.Exists(SettingsPath)) return new ClientSettings();
        var settings = JsonSerializer.Deserialize<ClientSettings>(File.ReadAllText(SettingsPath))
            ?? throw new JsonException();
        settings.Normalize();
        return settings;
    }

    public void Save(ClientSettings settings)
    {
        settings.Normalize();
        var temp = SettingsPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temp, JsonSerializer.Serialize(settings, _jsonOptions));
            File.Move(temp, SettingsPath, overwrite: true);
        }
        finally { File.Delete(temp); }
    }
}
