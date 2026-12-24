# Hawkeye Windows 客户端

该客户端使用 WPF 显示摄像头或视频画面，在本地运行人员检测，再将抓拍发送到指定的 Hawkeye 后端。仅试用浏览器功能时，可直接使用[网页端](../README.md)。

## 从源码运行

在 Windows x64 上安装 .NET 8 SDK，在仓库根目录运行以下命令。

```powershell
dotnet restore Hawkeye.Client/Hawkeye.Client.csproj
dotnet run --project Hawkeye.Client/Hawkeye.Client.csproj
```

## 配置与验证

1. 先启动[开发服务](../hawkeye-backend/README.md)。仅当两端运行在同一台电脑上时，可将测试上传地址设为 `http://127.0.0.1:18080/upload`。开发服务的固定测试密钥为 `local-replay-only`，禁止用于正式部署。
2. 使用独立实例时填写该实例的上传地址与专用设备密钥。传输真实画面时使用受保护的连接。明确填写目标与密钥，避免程序读入上级目录的其他配置。
3. 设置唯一设备编号，点击「保存配置」，选择摄像头或有权使用的视频。**视频演示也会上传抓拍**。切换目标前先停止采集。
4. 点击「测试上传当前帧」，在网页端按设备与时间核对。接着让测试人员进入画面，检查自动预警的触发原因。

## 常见问题

- 摄像头打不开时，检查相机权限、`CameraIndex` 和是否有其他程序占用设备。
- 无检测结果时，检查输出目录的 ONNX 模型和原生依赖，再调整置信度与检测帧间隔。
- 本地已有图片但网页无记录时，核对服务地址、设备密钥和上传响应。本地保存成功不代表后端已接收。

## 发布

```powershell
dotnet publish Hawkeye.Client/Hawkeye.Client.csproj -c Release -r win-x64 --self-contained true
```

保留发布目录内的运行库和模型。`clientsettings.json`、`Snapshots` 和个人发布配置仅在受控环境保存，不随源码或安装包分发。
