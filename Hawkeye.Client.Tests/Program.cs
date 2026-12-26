using System.Net;
using System.Text.Json;
using Hawkeye.Client.Models;
using Hawkeye.Client.Services;

var root = Directory.CreateTempSubdirectory("hawk-outbox-");
try
{
    var now = DateTimeOffset.UtcNow;
    var settings = new ClientSettings { DeviceKey = "synthetic-device-credential" };
    var server = new SyntheticServer();
    using var http = new HttpClient(server);
    var upload = new EvidenceUploadService(http);
    EvidenceOutbox Open() => new(settings, upload, root.FullName, () => now);
    var queue = Open();
    byte[] sample = [10, 20, 30];
    var capture = now.ToUnixTimeMilliseconds();
    var messages = new List<string>();
    Task Flush() => queue.DrainAsync(messages.Add, CancellationToken.None);

    server.Reply = (_, _) => throw new HttpRequestException("response lost");
    queue.Enqueue(sample, capture, 2);
    await Flush();
    Check(queue.Status().Pending == 1 && server.Requests.Count == 1, "lost response retained");
    var first = server.Requests.Single();
    Check(first.Request.Length == 32 && first.Request.All(char.IsAsciiHexDigitLower) &&
          first.Image.SequenceEqual(sample) && first.Captured == capture.ToString() &&
          first is { Source: "detector", Count: "2" }, "multipart metadata");
    await Flush();
    Check(server.Requests.Count == 1, "backoff");
    Check(!Directory.GetFiles(root.FullName, "*", SearchOption.AllDirectories)
        .Any(path => File.ReadAllText(path).Contains(settings.DeviceKey)), "credential not stored");

    settings.DeviceId = "CAM-02";
    Check(Open().Status().Pending == 0, "device scope");
    settings.DeviceId = "CAM-01";
    settings.DeviceKey += "-rotated";
    Check(Open().Status().Pending == 0, "credential scope");
    settings.DeviceKey = "synthetic-device-credential";
    var url = settings.ServerUrl;
    settings.ServerUrl = "https://example.invalid/upload";
    Check(Open().Status().Pending == 0, "server scope");
    settings.ServerUrl = url;

    now = now.AddMinutes(10);
    queue = Open();
    server.Reply = Confirm;
    await Flush();
    Check(server.Requests.Last().Request == first.Request &&
          server.Requests.Last().Image.SequenceEqual(sample) && queue.Status().Pending == 0 &&
          messages.Last().Contains("47"), "restart recovers same ID and bytes");
    queue = Open();
    await Flush();
    Check(server.Requests.Count == 2, "no resend after restart");

    queue.Enqueue([1], capture, null);
    queue.Enqueue([2], capture + 1, null);
    server.Reply = (id, bytes) => bytes[0] == 1 ? new(HttpStatusCode.Conflict) : Confirm(id, bytes);
    await Flush();
    Check(queue.Status() is { Pending: 0, Held: 1 } &&
          server.Requests.Last() is { Source: "manual", Count: null }, "409 does not block next item");
    queue.Enqueue([3], capture, null);
    server.Reply = (_, _) => new(HttpStatusCode.Gone);
    await Flush();
    Check(queue.Status().Held == 2, "410 held without resurrection");
    queue.Enqueue([4], capture, null);
    server.Reply = (_, _) => Confirm("mismatched", []);
    await Flush();
    Check(queue.Status().Held == 3, "incorrect receipt requires review");

    queue.Enqueue([5], capture, null);
    server.Reply = (_, _) => new(HttpStatusCode.Forbidden);
    await Flush();
    var before = server.Requests.Count;
    await Flush();
    Check(server.Requests.Count == before && queue.Status().Pending == 1, "authorization paused");
    queue = Open();
    server.Reply = (_, _) => new(HttpStatusCode.TooManyRequests);
    await Flush();
    await Flush();
    Check(server.Requests.Count == before + 1 && queue.Status().Pending == 1, "429 throttled");
    now = now.AddDays(8);
    await Flush();
    Check(queue.Status() is { Pending: 0, Held: 4 }, "expired requests isolated");
    settings.QueueMaxItems = 4;
    ExpectLimit(Open(), sample, now, "count");
    settings.QueueMaxItems = 10;
    ExpectLimit(new EvidenceOutbox(settings, upload, root.FullName, () => now, () => 0), sample, now, "disk");
    settings.QueueMaxMiB = 1;
    ExpectLimit(Open(), new byte[1024 * 1024], now, "bytes");

    settings.ReliableUploads = false;
    server.Reply = (_, _) => new(HttpStatusCode.OK) { Content = new StringContent("OK") };
    var legacy = await upload.SendAsync(settings, new Evidence("", capture, null, sample), CancellationToken.None);
    Check(legacy.State == DeliveryState.Saved && server.Requests.Last().Request == "", "legacy protocol");
    Console.WriteLine("Hawkeye Client queue checks passed");
}
finally
{
    root.Delete(true);
}

static HttpResponseMessage Confirm(string id, byte[] _) =>
    new(HttpStatusCode.OK) { Content = new StringContent(JsonSerializer.Serialize(new { id = 47, request_id = id })) };

static void ExpectLimit(EvidenceOutbox queue, byte[] sample, DateTimeOffset now, string limit)
{
    try { queue.Enqueue(sample, now.ToUnixTimeMilliseconds(), null); }
    catch (InvalidOperationException) { return; }
    throw new Exception("Missing limit: " + limit);
}

static void Check(bool ok, string name)
{
    if (!ok) throw new Exception(name);
    Console.WriteLine("PASS " + name);
}

sealed record Recorded(string Request, string? Captured, byte[] Image, string Source, string? Count);

sealed class SyntheticServer : HttpMessageHandler
{
    public readonly List<Recorded> Requests = [];
    public Func<string, byte[], HttpResponseMessage> Reply = (_, _) => throw new Exception("Unexpected upload");
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        if (request.Headers.GetValues("X-Device-Key").Single() != "synthetic-device-credential") throw new Exception("Auth");
        var fields = ((MultipartFormDataContent)request.Content!).ToDictionary(c => c.Headers.ContentDisposition!.Name!.Trim('"'));
        var id = fields.TryGetValue("request_id", out var rid) ? await rid.ReadAsStringAsync(ct) : "";
        var bytes = await fields["image"].ReadAsByteArrayAsync(ct);
        Requests.Add(new(id, fields.TryGetValue("captured_ms", out var time) ? await time.ReadAsStringAsync(ct) : null,
            bytes, await fields["capture_source"].ReadAsStringAsync(ct),
            fields.TryGetValue("person_count", out var count) ? await count.ReadAsStringAsync(ct) : null));
        return Reply(id, bytes);
    }
}
