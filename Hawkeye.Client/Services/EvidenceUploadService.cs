using System.Globalization;
using System.Net.Http;
using System.Net.Http.Json;
using System.Text.Json;
using Hawkeye.Client.Models;

namespace Hawkeye.Client.Services;

public sealed record Evidence(string RequestId, long CapturedMs, int? PersonCount, byte[] Image);
public enum DeliveryState { Saved, Retry, Pause, Review }
public sealed record Delivery(DeliveryState State, string Message, int Code = 0, TimeSpan? Delay = null);

public sealed class EvidenceUploadService(HttpClient? client = null)
{
    // A redirect must never forward X-Device-Key or a capture to another origin.
    private static readonly HttpClient Shared = new(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
    {
        Timeout = Timeout.InfiniteTimeSpan, MaxResponseContentBufferSize = 64 * 1024
    };
    private readonly HttpClient _client = client ?? Shared;

    public static void Validate(ClientSettings settings)
    {
        if (!Uri.TryCreate(settings.ServerUrl, UriKind.Absolute, out var uri) ||
            uri.Scheme is not ("http" or "https") || uri.UserInfo != "" || uri.Query != "" || uri.Fragment != "" ||
            !uri.AbsolutePath.EndsWith("/upload", StringComparison.Ordinal))
            throw new InvalidOperationException("请填写以 /upload 结尾且不含凭据的 HTTP(S) 地址");
        if (string.IsNullOrWhiteSpace(settings.DeviceKey) || settings.DeviceKey.Any(c => c < ' ' || c > '~'))
            throw new InvalidOperationException("请设置有效的设备密钥");
        if (settings.DeviceId.Length is 0 or > 50 ||
            settings.DeviceId.StartsWith("MOB-", StringComparison.OrdinalIgnoreCase) ||
            settings.DeviceId.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('-' or '_' or ':')))
            throw new InvalidOperationException("请设置合法且非手机保留编号的设备 ID");
    }

    public async Task<Delivery> SendAsync(ClientSettings settings, Evidence evidence, CancellationToken token)
    {
        Validate(settings);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(settings.UploadTimeoutSeconds));
        using var request = new HttpRequestMessage(HttpMethod.Post, settings.ServerUrl);
        request.Headers.Add("X-Device-Key", settings.DeviceKey);
        using var content = new MultipartFormDataContent();
        content.Add(new ByteArrayContent(evidence.Image), "image", "capture.jpg");
        content.Add(new StringContent(settings.DeviceId), "device_id");
        content.Add(new StringContent(evidence.PersonCount.HasValue ? "detector" : "manual"), "capture_source");
        if (evidence.PersonCount is int count)
            content.Add(new StringContent(count.ToString(CultureInfo.InvariantCulture)), "person_count");
        if (settings.ReliableUploads)
        {
            content.Add(new StringContent(evidence.RequestId), "request_id");
            content.Add(new StringContent(evidence.CapturedMs.ToString(CultureInfo.InvariantCulture)), "captured_ms");
        }
        request.Content = content;
        try
        {
            using var response = await _client.SendAsync(request, timeout.Token);
            var code = (int)response.StatusCode;
            if (code is 401 or 403)
                return new(DeliveryState.Pause, $"HTTP {code}，请核对授权后重新保存配置", code);
            if (code is 408 or 429 or >= 500)
                return new(DeliveryState.Retry, $"HTTP {code}，尚未确认", code, response.Headers.RetryAfter?.Delta);
            if (!response.IsSuccessStatusCode)
                return new(DeliveryState.Review, code switch {
                    409 => "请求编号冲突", 410 => "事件已删除", _ => $"HTTP {code}"
                }, code);
            if (!settings.ReliableUploads) return new(DeliveryState.Saved, "兼容模式上传成功");
            try
            {
                using var receipt = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync(timeout.Token));
                var body = receipt.RootElement;
                if (body.ValueKind == JsonValueKind.Object &&
                    body.TryGetProperty("request_id", out var rid) && rid.ValueKind == JsonValueKind.String &&
                    rid.GetString() == evidence.RequestId && body.TryGetProperty("id", out var id) &&
                    id.ValueKind == JsonValueKind.Number && id.TryGetInt64(out var eventId) && eventId > 0)
                    return new(DeliveryState.Saved, $"已保存事件 #{eventId}");
            }
            catch (JsonException) { }
            // Older servers may have accepted the upload without writing a receipt.
            return new(DeliveryState.Review, "回执无效，请核对服务版本与历史记录");
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested)
        {
            return new(DeliveryState.Retry, "请求超时，尚未确认");
        }
        catch (HttpRequestException)
        {
            return new(DeliveryState.Retry, "连接失败，尚未确认");
        }
    }

    public async Task<bool> HeartbeatAsync(ClientSettings settings, string state, long lastFrame,
        long lastInference, QueueStatus queue, CancellationToken token)
    {
        Validate(settings);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(4));
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(new Uri(settings.ServerUrl), "api/heartbeat"));
        request.Headers.Add("X-Device-Key", settings.DeviceKey);
        request.Content = JsonContent.Create(new {
            device_id = settings.DeviceId, state, last_frame_ms = lastFrame, last_inference_ms = lastInference,
            queue_length = queue.Pending + queue.Held, oldest_ms = queue.OldestMs
        });
        try
        {
            using var response = await _client.SendAsync(request, timeout.Token);
            return response.StatusCode == System.Net.HttpStatusCode.NoContent;
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested) { return false; }
        catch (HttpRequestException) { return false; }
    }
}
