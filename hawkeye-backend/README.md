# Hawkeye 后端与 Web 界面

Go 服务负责接收抓拍、执行布防规则、维护事件时间线与处理后台任务。MySQL 保存业务记录，图片单独存储。浏览器端在采集设备上运行人员检测。

[使用指南](../docs/operations.md) · [事件规则与复核](../docs/event-rules.md) · [Linux 部署](../docs/linux-deployment.md) · [客户端接入](../Hawkeye.Client/README.md)

## 开发与测试

以下命令从本目录执行。日常检查可直接用 Go、Node.js 22 及以上和已安装的 Chrome，无需启动数据库或容器。

```sh
go test -mod=vendor ./...
go vet -mod=vendor ./...
node --test tests/vision.test.mjs tests/outbox-browser.mjs tests/health-browser.mjs tests/model-browser.mjs
```

浏览器测试在临时配置中打开回环页面，使用真实 IndexedDB 和模拟回执，检查普通网页及配对手机的队列。合成视频测试还会模拟推理超时、断流、切到后台、恢复、补传清零和摄像头断开。模型测试用仓库内的 WebAssembly 和 ONNX 对两张纯色图执行推理，仅检查运行时能加载并复用模型。上述测试不会下载浏览器、访问摄像头或写入演示库。macOS 默认使用应用程序目录中的 Google Chrome，其他位置可设置 `CHROME_BIN` 指向可执行文件。仅运行规则测试可用 `node --test tests/vision.test.mjs`。

### 逐人跟踪验证

相机设置中的[逐人跟踪](../docs/event-rules.md#逐人跟踪实验)默认关闭。前端规则测试用合成框对比整区与逐人模式，覆盖多人接力、交叉遮挡、重入和断流。若要测本机空画面推理速度，可运行下面的命令。每档先预热两帧，再运行约 5 秒，输出实际采样率、最大单帧处理时长和空画面误检数。这些数据不能用于评估真实人员检测准确率。

```sh
for rate in 2 5 10; do
  HAWKEYE_BENCH_FPS=$rate node --test tests/model-browser.mjs
done
```

`tests/mobile-ci.sh` 中的 `tests/tracking.cjs` 用合成视频和模拟检测框验证浏览器、离线队列、后端与复核页。只在隔离服务和一次性测试库运行。

### 行为与可选客户端

[行为规则](../docs/event-rules.md#行为规则实验)的合成反例覆盖边界抖动、穿过延长线、折返、排队、短时遮挡和持续聚集。浏览器决定抓拍时机，Go 独立复算。普通单帧上传无需新增字段。

[Windows 客户端](../Hawkeye.Client/README.md#按需接入和退出)可随时接入现有服务。集成脚本用 `tests/optional-client.cjs` 模拟设备密钥、心跳及回执协议，检查同编号请求在不同设备间隔离、重连去重和撤销后网页独立工作。设置 `HAWKEYE_TEST_DISCONNECT=1` 可增加 62 秒真实心跳超时检查。仅在上述临时测试服务中执行。WPF、原生模型、Edge 和进程重启单独在 Windows x64 上验证。

### 容器演示

使用支持 `--wait` 的 Docker Compose，确保开发 Web 和数据库的回环端口可用。以下演示会追加合成数据。

```sh
sh dev.sh demo
sh dev.sh status
curl -fsS http://127.0.0.1:18080/health
```

进入[开发环境](http://127.0.0.1:18080/)查看合成记录。开发服务禁用外发分析、通知和自动清理。测试结束后运行 `sh dev.sh stop`。避免将开发服务暴露到共享网络。

如需直接调试 Go 代码，安装与 `go.mod` 兼容的 Go 工具链，运行 `sh dev.sh db` 启动开发数据库，再执行 `go run -mod=vendor ./cmd/dev`。退出调试进程后再恢复 Compose 应用。

## 服务组件

| 目录 | 职责 |
|---|---|
| `cmd/dev` | 隔离开发环境、合成数据回放 |
| `cmd/server` | 运行服务、认证、上传与静态资源 |
| `cmd/relay` | 实验性单路 MJPEG 预览 |
| `cmd/gateway` | 可选的浏览器访问网关 |
| `internal` | 配置、数据库、任务、规则与 HTTP 处理 |
| `web` | 网页模板、浏览器推理与交互 |
| `deploy/linux` | 独立实例的部署与恢复工具 |

## 配置边界

独立部署优先使用[部署工具](../docs/linux-deployment.md)初始化新凭据。自行启动服务前需配置数据库连接、受限监听地址、独立管理员密码与设备密钥。切勿把示例值或开发凭据用于真实数据。

- `HAWKEYE_ARMED_HOURS` 控制布防时段，支持 `always`、`off` 和跨午夜时间段。布防按服务端接收时间以 UTC+8 判断。
- `HAWKEYE_AI_MODE` 控制可选的云分析。启用前核实服务地址、数据授权及访问密钥。基础人员预警可离线运行。
- `UPLOAD_RETENTION_DAYS` 影响抓拍留存。调整前先核实有效配置并验证备份。

配置、日志、运行数据和图片不应进入源码仓库。数据库和图片需一起备份。发布新版本前先确认迁移兼容性。
