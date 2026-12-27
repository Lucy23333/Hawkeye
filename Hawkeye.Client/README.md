# Hawkeye Windows 客户端

该客户端使用 WPF 显示摄像头或视频画面，在本地运行人员检测，再将抓拍发送到指定的 Hawkeye 后端。仅试用浏览器功能时，可直接使用[网页端](../README.md)。

## 按需接入和退出

Go 服务和网页相机可以独立运行。使用浏览器开发或值守时，无需安装 .NET、运行 Windows 客户端或等待它上线。已启用[分设备授权](../docs/operations.md#分设备授权)的服务可在运行中接入客户端。

1. 为客户端分配独立设备编号和专用凭据，不和网页相机共用编号。使用现有 `/upload` 和 `/api/heartbeat`，无需更改服务地址或重启服务端。客户端可只报人数，Web 行为规则依赖的轨迹字段可省略。
2. 临时不用时，停止采集，核对待传项后退出程序。超过 60 秒无心跳时该设备显示心跳中断，其他相机继续工作。断开期间该设备无法提供新画面。
3. 重新接入时保持目标地址、编号和有效密钥一致，核对心跳、原回执及剩余队列。暂时退出无需撤销或重新签发密钥。永久移除时先处理待传项，再撤销专用凭据，保留既有证据。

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

## 断网和重启

先升级后端。可靠上传默认开启，先持久化再投递。启动客户端时会恢复当前目标的待传项，并可能上报心跳。程序只读取自身目录的 `clientsettings.json`，请限制文件访问权限。旧服务器需关闭 `ReliableUploads`，此时只支持在线上传。

本机队列在 `%LOCALAPPDATA%\Hawkeye\Outbox`，按服务地址、设备号和密钥组合隔离。记录包含原图，使用独立 Windows 账号保管。默认上限为 200 条、256 MiB、168 小时，保留 128 MiB 磁盘空间。对应设置为 `QueueMaxItems`、`QueueMaxMiB`、`QueueMaxHours`、`QueueReserveMiB`。过期、冲突、回执异常和已删除项会保留待处理。更换目标或轮换密钥前先核对原队列，旧队列不会自动转交给新身份。

从仓库根目录执行 `dotnet run --project Hawkeye.Client.Tests` 可用合成图片测试上传和重启恢复。Windows 上还需单独验证界面、模型加载和真实进程重启。
