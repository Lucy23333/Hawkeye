using System.Globalization;
using System.IO;
using System.Windows;
using Hawkeye.Client.Models;
using Hawkeye.Client.Services;
using Microsoft.Win32;
using OpenCvSharp;
using OpenCvSharp.WpfExtensions;

namespace Hawkeye.Client;

public partial class MainWindow : System.Windows.Window
{
    private readonly ClientSettingsStore _settingsStore = new();
    private readonly EvidenceUploadService _uploadService = new();
    private readonly YoloDetectionService? _detector;
    private readonly object _latestFrameLock = new();

    private ClientSettings _settings;
    private VideoCapture? _capture;
    private Mat? _latestFrame;
    private CancellationTokenSource? _captureCts;
    private CancellationTokenSource? _deliveryCts;
    private Task _delivery = Task.CompletedTask;
    private EvidenceOutbox? _outbox;
    private long _lastFrameMs;
    private long _lastInferenceMs;
    private volatile string _state = "idle";
    private Task? _captureTask;
    private bool _isRunning;
    private DateTime _lastCaptureTime = DateTime.MinValue;
    private int _snapshotCount;
    private int _notSaved;

    public MainWindow()
    {
        InitializeComponent();

        _settings = _settingsStore.Load();
        LoadSettingsToUi();
        TxtConfigPath.Text = $"配置文件：{_settingsStore.SettingsPath}";

        try
        {
            _detector = new YoloDetectionService();
            TxtModelStatus.Text = _detector.IsReady
                ? $"模型：{_detector.ModelPath}"
                : "模型：未找到 yolov8s.onnx 或 yolov8n.onnx";
        }
        catch (Exception ex)
        {
            TxtModelStatus.Text = $"模型：初始化失败 - {ex.Message}";
        }

        UpdateButtons();
        ConfigureDelivery();
    }

    private void LoadSettingsToUi()
    {
        TxtServerUrl.Text = _settings.ServerUrl;
        TxtDeviceId.Text = _settings.DeviceId;
        TxtDeviceKey.Password = _settings.DeviceKey;
        ChkReliable.IsChecked = _settings.ReliableUploads;
        TxtConfidence.Text = _settings.Confidence.ToString("0.00", CultureInfo.InvariantCulture);
        TxtFrameInterval.Text = _settings.DetectionFrameInterval.ToString(CultureInfo.InvariantCulture);
        TxtCaptureInterval.Text = _settings.CaptureIntervalSeconds.ToString(CultureInfo.InvariantCulture);
        TxtCameraIndex.Text = _settings.CameraIndex.ToString(CultureInfo.InvariantCulture);
    }

    private ClientSettings ReadSettingsFromUi()
    {
        var settings = new ClientSettings
        {
            ServerUrl = TxtServerUrl.Text,
            DeviceId = TxtDeviceId.Text,
            DeviceKey = TxtDeviceKey.Password,
            Confidence = ParseDouble(TxtConfidence.Text, _settings.Confidence),
            DetectionFrameInterval = ParseInt(TxtFrameInterval.Text, _settings.DetectionFrameInterval),
            CaptureIntervalSeconds = ParseInt(TxtCaptureInterval.Text, _settings.CaptureIntervalSeconds),
            CameraIndex = ParseInt(TxtCameraIndex.Text, _settings.CameraIndex),
            UploadTimeoutSeconds = _settings.UploadTimeoutSeconds,
            ReliableUploads = ChkReliable.IsChecked == true,
            QueueMaxItems = _settings.QueueMaxItems,
            QueueMaxMiB = _settings.QueueMaxMiB,
            QueueMaxHours = _settings.QueueMaxHours,
            QueueReserveMiB = _settings.QueueReserveMiB
        };
        settings.Normalize();
        return settings;
    }

    private static int ParseInt(string value, int fallback)
        => int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : fallback;

    private static double ParseDouble(string value, double fallback)
        => double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed) ? parsed : fallback;

    private void BtnSaveSettings_Click(object sender, RoutedEventArgs e)
    {
        if (ApplySettings()) TxtRuntimeStatus.Text = "配置已保存";
    }

    private void BtnCamera_Click(object sender, RoutedEventArgs e)
    {
        StartHawkeye(useFile: false);
    }

    private void BtnVideo_Click(object sender, RoutedEventArgs e)
    {
        var openFileDialog = new OpenFileDialog
        {
            Filter = "视频文件|*.mp4;*.avi;*.mkv|所有文件|*.*"
        };

        if (openFileDialog.ShowDialog() == true)
        {
            StartHawkeye(useFile: true, filePath: openFileDialog.FileName);
        }
    }

    private async void BtnStop_Click(object sender, RoutedEventArgs e)
    {
        await StopAsync();
    }

    private async void BtnTestUpload_Click(object sender, RoutedEventArgs e)
    {
        await UploadCurrentFrameAsync();
    }

    private void StartHawkeye(bool useFile, string filePath = "")
    {
        if (_isRunning)
        {
            return;
        }

        if (!ApplySettings()) return;
        try
        {
            var capture = useFile
                ? new VideoCapture(filePath)
                : new VideoCapture(_settings.CameraIndex, VideoCaptureAPIs.DSHOW);

            if (!capture.IsOpened())
            {
                capture.Dispose();
                MessageBox.Show("无法打开视频源。");
                return;
            }

            _capture = capture;
            _captureCts = new CancellationTokenSource();
            _state = "active";
            Interlocked.Exchange(ref _lastFrameMs, 0);
            Interlocked.Exchange(ref _lastInferenceMs, 0);
            _isRunning = true;
            _lastCaptureTime = DateTime.MinValue;

            TxtRuntimeStatus.Text = useFile ? "视频演示运行中" : "摄像头运行中";
            TxtDetectionStatus.Text = "检测：等待画面";
            UpdateButtons();

            var runSettings = _settings;
            var token = _captureCts.Token;
            _captureTask = Task.Run(() => CaptureLoopAsync(capture, runSettings, useFile, token));
        }
        catch (Exception ex)
        {
            MessageBox.Show($"启动出错: {ex.Message}");
            _isRunning = false;
            UpdateButtons();
        }
    }

    private async Task StopAsync()
    {
        if (!_isRunning && _captureTask == null)
        {
            CameraView.Source = null;
            return;
        }

        _isRunning = false;
        _captureCts?.Cancel();

        var task = _captureTask;
        if (task != null)
        {
            try
            {
                await task;
            }
            catch (OperationCanceledException)
            {
            }
        }

        _captureTask = null;
        _captureCts?.Dispose();
        _captureCts = null;
        CameraView.Source = null;
        lock (_latestFrameLock)
        {
            _latestFrame?.Dispose();
            _latestFrame = null;
        }
        TxtRuntimeStatus.Text = "已停止";
        UpdateButtons();
    }

    private async Task CaptureLoopAsync(VideoCapture capture, ClientSettings settings, bool useFile, CancellationToken token)
    {
        string? sourceError = null;
        using var frame = new Mat();
        var frameCount = 0L;
        var lastResults = new List<DetectionResult>();

        try
        {
            while (!token.IsCancellationRequested)
            {
                if (!capture.Read(frame) || frame.Empty())
                {
                    if (!useFile) sourceError = "摄像头采集中断，请检查设备后重启采集";
                    break;
                }

                var capturedMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                Interlocked.Exchange(ref _lastFrameMs, capturedMs);
                frameCount++;
                StoreLatestFrame(frame);
                var personCount = 0;
                var snapshotTaken = false;
                var freshDetection = false;

                if (frameCount % settings.DetectionFrameInterval == 0 && _detector?.IsReady == true)
                {
                    try
                    {
                        lastResults = _detector.Detect(frame, settings.Confidence);
                        freshDetection = true;
                        Interlocked.Exchange(ref _lastInferenceMs, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                        _state = "active";
                    }
                    catch (Exception)
                    {
                        _state = "degraded";
                        lastResults.Clear();
                    }
                }

                if (_detector?.IsReady != true) _state = "degraded";
                foreach (var item in lastResults)
                {
                    if (!string.Equals(item.Label, "person", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    personCount++;
                    Cv2.Rectangle(frame, item.BoundingBox, Scalar.Red, 2);
                }

                if (freshDetection && personCount > 0 && DateTime.Now - _lastCaptureTime > TimeSpan.FromSeconds(settings.CaptureIntervalSeconds))
                {
                    _lastCaptureTime = DateTime.Now;
                    snapshotTaken = await QueueSnapshotAsync(frame, settings, capturedMs, personCount, token);
                }

                DrawOverlay(frame, personCount, snapshotTaken);
                await Dispatcher.InvokeAsync(() =>
                {
                    CameraView.Source = frame.ToWriteableBitmap();
                    TxtDetectionStatus.Text = _state == "degraded" ? "检测不可用，请检查模型" :
                        _lastInferenceMs == 0 ? "等待首次推理" : $"检测：person={personCount} frame={frameCount}";
                    BtnTestUpload.IsEnabled = true;
                });

                await Task.Delay(1, token);
            }
        }
        catch (OpenCVException)
        {
            sourceError = "视频源读取失败，请检查设备后重启采集";
        }
        finally
        {
            _state = sourceError != null && !token.IsCancellationRequested ? "stalled" : "idle";
            capture.Release();
            capture.Dispose();
            await Dispatcher.InvokeAsync(() =>
            {
                if (ReferenceEquals(_capture, capture))
                {
                    _capture = null;
                }

                _isRunning = false;
                TxtRuntimeStatus.Text = token.IsCancellationRequested ? "已停止" : sourceError ?? "视频源已结束";
                TxtDetectionStatus.Text = _state == "stalled" ? "检测中断" : "检测停止";
                UpdateButtons();
            });
        }
    }

    private bool ApplySettings()
    {
        var next = ReadSettingsFromUi();
        try
        {
            _settingsStore.Save(next);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            TxtRuntimeStatus.Text = "无法保存配置，请检查目录权限与磁盘空间";
            return false;
        }
        if (next.DeviceId != _settings.DeviceId || next.ServerUrl != _settings.ServerUrl ||
            next.DeviceKey != _settings.DeviceKey)
        {
            Interlocked.Exchange(ref _lastFrameMs, 0);
            Interlocked.Exchange(ref _lastInferenceMs, 0);
            _state = "idle";
        }
        _settings = next;
        LoadSettingsToUi();
        ConfigureDelivery();
        return true;
    }

    private void ConfigureDelivery()
    {
        _deliveryCts?.Cancel();
        _deliveryCts?.Dispose();
        _deliveryCts = new CancellationTokenSource();
        var token = _deliveryCts.Token;
        var settings = _settings;
        _outbox = null;
        TxtQueueStatus.Text = "";
        TxtHealth.Text = "";
        if (!settings.ReliableUploads)
        {
            TxtUploadStatus.Text = "兼容模式，未自动补传，原队列保留";
            return;
        }
        try
        {
            var queue = new EvidenceOutbox(settings, _uploadService);
            _outbox = queue;
            TxtUploadStatus.Text = "可靠补传已启用";
            _delivery = Task.WhenAll(
                Task.Run(() => DeliverAsync(queue, token)),
                Task.Run(() => MonitorAsync(queue, settings, token)));
        }
        catch (InvalidOperationException ex) { TxtUploadStatus.Text = ex.Message; }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            TxtUploadStatus.Text = "无法打开待传队列，请检查本机存储";
        }
    }

    private async Task DeliverAsync(EvidenceOutbox queue, CancellationToken token)
    {
        void Report(string message) => Dispatcher.InvokeAsync(() =>
        {
            if (!token.IsCancellationRequested) TxtUploadStatus.Text = message;
        });
        while (!token.IsCancellationRequested)
        {
            try { await queue.DrainAsync(Report, token); }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                Report("队列被占用或存储异常，请检查目录权限与剩余空间");
            }
            await Task.Delay(1000, token);
        }
    }

    private async Task MonitorAsync(EvidenceOutbox queue, ClientSettings settings, CancellationToken token)
    {
        var heartbeatAt = DateTimeOffset.MinValue;
        var heartbeatOk = false;
        while (!token.IsCancellationRequested)
        {
            try
            {
                var status = queue.Status();
                var now = DateTimeOffset.UtcNow;
                var frame = Interlocked.Read(ref _lastFrameMs);
                var inference = Interlocked.Read(ref _lastInferenceMs);
                var state = _state;
                if (state is "active" or "degraded" && frame > 0 && now.ToUnixTimeMilliseconds() - frame > 10000)
                    state = "stalled";
                if (now >= heartbeatAt)
                {
                    heartbeatOk = await _uploadService.HeartbeatAsync(settings, state, frame, inference, status, token);
                    heartbeatAt = now.AddSeconds(10);
                }
                var oldest = status.OldestMs > 0 ? $"，最早 {LocalTime(status.OldestMs)}" : "";
                await Dispatcher.InvokeAsync(() =>
                {
                    if (token.IsCancellationRequested) return;
                    TxtQueueStatus.Text = $"待上传 {status.Pending}，需处理 {status.Held}{oldest}" +
                        (status.PauseReason == null ? "" : $"，已暂停：{status.PauseReason}");
                    TxtHealth.Text = $"{(heartbeatOk ? "心跳正常" : "心跳未确认")}，磁盘余量 {status.FreeBytes >> 20} MiB" +
                        $"\n最近画面 {LocalTime(frame)}，推理成功 {LocalTime(inference)}";
                });
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                await Dispatcher.InvokeAsync(() => { if (!token.IsCancellationRequested) TxtHealth.Text = "队列状态不可用"; });
            }
            await Task.Delay(1000, token);
        }
    }

    private static string LocalTime(long ms) => ms is > 0 and <= 253402300799999
        ? DateTimeOffset.FromUnixTimeMilliseconds(ms).ToLocalTime().ToString("MM-dd HH:mm:ss") : "无";

    private async Task<bool> QueueSnapshotAsync(Mat frame, ClientSettings settings, long capturedMs,
        int? count, CancellationToken token)
    {
        var queue = _outbox;
        var saved = false;
        string message;
        try
        {
            var image = frame.ToBytes(".jpg");
            if (settings.ReliableUploads)
            {
                if (queue == null) throw new InvalidOperationException("待传队列不可用，请先核对配置");
                queue.Enqueue(image, capturedMs, count);
                saved = true;
                message = "抓拍已入队，等待服务端确认";
            }
            else
            {
                var folder = Path.Combine(AppContext.BaseDirectory, "Snapshots");
                Directory.CreateDirectory(folder);
                var name = $"{(count.HasValue ? "Evidence" : "Manual")}_{capturedMs}_{Guid.NewGuid():N}.jpg";
                await File.WriteAllBytesAsync(Path.Combine(folder, name), image, token);
                saved = true;
                var result = await _uploadService.SendAsync(settings, new Evidence("", capturedMs, count, image), token);
                message = result.Message;
            }
        }
        catch (InvalidOperationException ex) { message = ex.Message; }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or OpenCVException)
        {
            message = "抓拍写入失败，请检查图像和磁盘空间";
        }
        await Dispatcher.InvokeAsync(() =>
        {
            if (saved) _snapshotCount++; else _notSaved++;
            TxtSnapshotStatus.Text = $"已抓拍 {_snapshotCount}，未保存 {_notSaved}";
            TxtUploadStatus.Text = message;
        });
        return saved;
    }

    private static void DrawOverlay(Mat frame, int personCount, bool snapshotTaken)
    {
        var statusText = $"CROWD: {personCount}";
        Cv2.Rectangle(frame, new OpenCvSharp.Rect(0, 0, 400, 60), Scalar.Black, -1);
        Cv2.PutText(
            frame,
            statusText,
            new OpenCvSharp.Point(10, 45),
            HersheyFonts.HersheyComplex,
            1.2,
            personCount > 0 ? Scalar.Red : Scalar.Green,
            2);

        if (!snapshotTaken)
        {
            return;
        }

        Cv2.Circle(frame, new OpenCvSharp.Point(380, 30), 15, Scalar.Red, -1);
        Cv2.PutText(frame, "UPLOADING...", new OpenCvSharp.Point(410, 45), HersheyFonts.HersheyComplex, 0.7, Scalar.Red, 2);
    }

    private void UpdateButtons()
    {
        BtnCamera.IsEnabled = !_isRunning;
        BtnVideo.IsEnabled = !_isRunning;
        BtnSaveSettings.IsEnabled = !_isRunning;
        SettingsPanel.IsEnabled = !_isRunning;
        BtnStop.IsEnabled = _isRunning;
        BtnTestUpload.IsEnabled = _isRunning && _latestFrame != null;
    }

    private void StoreLatestFrame(Mat frame)
    {
        lock (_latestFrameLock)
        {
            _latestFrame?.Dispose();
            _latestFrame = frame.Clone();
        }
    }

    private async Task UploadCurrentFrameAsync()
    {
        Mat? snapshot;
        lock (_latestFrameLock)
        {
            snapshot = _latestFrame?.Clone();
        }

        if (snapshot == null || snapshot.Empty())
        {
            TxtUploadStatus.Text = "上传：当前没有可上传画面";
            snapshot?.Dispose();
            return;
        }

        try
        {
            var capturedMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var settings = _settings;
            var token = _captureCts?.Token ?? CancellationToken.None;
            BtnTestUpload.IsEnabled = false;
            await QueueSnapshotAsync(snapshot, settings, capturedMs, null, token);
        }
        catch (OperationCanceledException) { }
        finally
        {
            snapshot.Dispose();
        }
    }

    protected override async void OnClosed(EventArgs e)
    {
        _deliveryCts?.Cancel();
        await StopAsync();
        try { await _delivery; }
        catch (OperationCanceledException) { }
        _deliveryCts?.Dispose();
        base.OnClosed(e);
    }
}
