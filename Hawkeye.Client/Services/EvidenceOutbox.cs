using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using Hawkeye.Client.Models;

namespace Hawkeye.Client.Services;

public sealed record QueueStatus(int Pending, int Held, long OldestMs, long FreeBytes, string? PauseReason);

// The request and original JPEG are one durable unit. No credential is serialized.
public sealed class EvidenceOutbox
{
    private const int MiB = 1024 * 1024;
    private const int MaxImage = 10 * MiB - 64 * 1024;
    private readonly string _directory;
    private readonly ClientSettings _settings;
    private readonly EvidenceUploadService _upload;
    private readonly Func<DateTimeOffset> _clock;
    private readonly Func<long> _freeSpace;
    private readonly Dictionary<string, (int Attempts, long Next)> _retry = new();
    private volatile string? _pause;
    private long _throttledUntil;

    public EvidenceOutbox(ClientSettings settings, EvidenceUploadService upload,
        string? root = null, Func<DateTimeOffset>? clock = null, Func<long>? freeSpace = null)
    {
        settings = settings.Snapshot();
        settings.Normalize();
        EvidenceUploadService.Validate(settings);
        if (!settings.ReliableUploads) throw new InvalidOperationException("兼容模式不能投递待传队列");
        _settings = settings;
        _upload = upload;
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
        var scope = SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(
            new[] { settings.ServerUrl, settings.DeviceId, settings.DeviceKey }));
        if (root == null)
        {
            var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!Path.IsPathFullyQualified(local)) throw new InvalidOperationException("无法定位用户数据目录");
            root = Path.Combine(local, "Hawkeye", "Outbox");
        }
        _directory = Path.Combine(root, Convert.ToHexString(scope));
        Directory.CreateDirectory(_directory);
        _freeSpace = freeSpace ?? (() => new DriveInfo(Path.GetPathRoot(_directory)!).AvailableFreeSpace);
        // Recover a flushed staging file left by a crash before rename. A partial
        // file is quarantined by the normal validation pass rather than uploaded.
        using var guard = Lock("write");
        foreach (var path in Directory.EnumerateFiles(_directory, "*.staging"))
            File.Move(path, Path.ChangeExtension(path, "capture"));
    }

    private FileStream Lock(string name) =>
        new(Path.Combine(_directory, name + ".lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);

    private FileInfo[] Items() => new DirectoryInfo(_directory).GetFiles("*.capture");

    public QueueStatus Status()
    {
        var files = Items();
        var held = files.Count(f => f.Name.Contains(".hold-"));
        var oldest = files.Select(f => long.TryParse(f.Name.Split('-')[0], out var ms) ? ms : 0)
            .Where(ms => ms > 0).DefaultIfEmpty().Min();
        return new(files.Length - held, held, oldest, _freeSpace(), _pause);
    }

    public void Enqueue(byte[] image, long capturedMs, int? personCount)
    {
        if (capturedMs <= 0 || personCount < 0)
            throw new InvalidOperationException("采集时间或人数无效");
        if (image.Length is 0 or > MaxImage)
            throw new InvalidOperationException("图片为空或过大，请调整分辨率");
        var requestId = Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
        var data = JsonSerializer.SerializeToUtf8Bytes(new Evidence(requestId, capturedMs, personCount, image));
        var name = capturedMs.ToString(CultureInfo.InvariantCulture) + "-" + requestId;
        var path = Path.Combine(_directory, name + ".capture");
        using var guard = Lock("write");
        var temp = Path.ChangeExtension(path, "staging");
        var files = Items();
        if (files.Length >= _settings.QueueMaxItems ||
            files.Sum(file => file.Length) + data.Length > (long)_settings.QueueMaxMiB * MiB)
            throw new InvalidOperationException("待传队列已满，恢复连接或核对待处理记录");
        if (_freeSpace() - data.Length < (long)_settings.QueueReserveMiB * MiB)
            throw new InvalidOperationException("磁盘空间不足，请释放空间");
        try
        {
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                stream.Write(data);
                stream.Flush(flushToDisk: true);
            }
            File.Move(temp, path);
        }
        finally { File.Delete(temp); }
    }

    public async Task DrainAsync(Action<string> report, CancellationToken token)
    {
        if (_pause != null || _clock().ToUnixTimeMilliseconds() < _throttledUntil) return;
        // Cross-process exclusion is separate from the short enqueue lock.
        using var guard = Lock("delivery");
        foreach (var file in Items().Where(f => !f.Name.Contains(".hold-")).OrderBy(f => f.Name))
        {
            token.ThrowIfCancellationRequested();
            try
            {
                await DeliverOneAsync(file, report, token);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                report("一条记录无法读写，请核对目录权限与剩余空间");
                continue;
            }
            if (_pause != null || _clock().ToUnixTimeMilliseconds() < _throttledUntil) return;
        }
    }

    private async Task DeliverOneAsync(FileInfo file, Action<string> report, CancellationToken token)
    {
        var now = _clock().ToUnixTimeMilliseconds();
        _retry.TryGetValue(file.Name, out var retry);
        if (now < retry.Next) return;
        var item = Read(file);
        if (item == null)
        {
            Hold(file, "invalid");
            report("记录损坏，请人工核对");
            return;
        }
        if (item.CapturedMs > now + 300000 || now - item.CapturedMs >= (long)TimeSpan.FromHours(_settings.QueueMaxHours).TotalMilliseconds)
        {
            Hold(file, "expired");
            report("记录已过期或时钟异常，请人工核对");
            return;
        }

        var result = await _upload.SendAsync(_settings, item, token);
        switch (result.State)
        {
            case DeliveryState.Saved:
                file.Delete();
                _retry.Remove(file.Name);
                break;
            case DeliveryState.Review:
                Hold(file, result.Code == 0 ? "receipt" : result.Code.ToString(CultureInfo.InvariantCulture));
                break;
            case DeliveryState.Pause:
                _pause = result.Message;
                report(result.Message);
                return;
            case DeliveryState.Retry:
                var delay = Math.Min(300, (2 << Math.Min(8, retry.Attempts)) + Random.Shared.NextDouble());
                if (result.Delay.HasValue) delay = Math.Clamp(result.Delay.Value.TotalSeconds, delay, 300);
                var next = _clock().ToUnixTimeMilliseconds() + (long)(1000 * delay);
                _retry[file.Name] = (retry.Attempts + 1, next);
                if (result.Code == 429) _throttledUntil = next;
                break;
        }
        report(result.Message);
    }

    private static Evidence? Read(FileInfo file)
    {
        if (file.Length > 14 * MiB) return null;
        try
        {
            var item = JsonSerializer.Deserialize<Evidence>(File.ReadAllBytes(file.FullName));
            if (item is not { RequestId.Length: 32, CapturedMs: > 0, Image.Length: > 0 and <= MaxImage }
                || item.PersonCount < 0 || !item.RequestId.All(char.IsAsciiHexDigitLower) ||
                file.Name != $"{item.CapturedMs}-{item.RequestId}.capture") return null;
            return item;
        }
        catch (JsonException) { return null; }
    }

    private void Hold(FileInfo file, string reason)
    {
        _retry.Remove(file.Name);
        File.Move(file.FullName, Path.ChangeExtension(file.FullName, $"hold-{reason}.capture"));
    }
}
