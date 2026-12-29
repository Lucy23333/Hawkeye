# Hawkeye 鹰眼 · v1.1.0

Hawkeye 是一个支持本地人员检测的监控与预警项目。浏览器或 Windows 客户端识别画面中的人员，Go 服务按布防时段判断是否预警，值守人员可以查看抓拍、核对原因并关闭事件。基础预警无需云端 AI 密钥。

[操作指南](docs/operations.md) · [后端开发](hawkeye-backend/README.md) · [Windows 客户端](Hawkeye.Client/README.md) · [Linux 部署](docs/linux-deployment.md)

本版增加断网补传、分设备授权、事件复核和可选的[行为规则](docs/event-rules.md)。升级前请阅读[变更与兼容性说明](CHANGELOG.md)。身份核验、片段复核和可视化规则管理仅供模拟，默认关闭。

在 Mac 上可以使用已有的 Chrome 和 MySQL 工具运行[六段模拟演示与内部验收](docs/internal-acceptance.md)。演示使用临时空库，结束后自动清理。

开发阶段 0.12 增加[多人跟踪与误报漏报分析](docs/tracking-analysis.md)。在仓库根目录运行 `node hawkeye-backend/tests/formation.mjs` 即可比较两种跟踪方案。尺寸辅助只用于模拟对照，值守继续沿用原有匹配逻辑。

开发阶段 0.11 支持[离线实验与数据标注](hawkeye-backend/tests/offline/README.md)。在仓库根目录运行 `node hawkeye-backend/tests/offline/build.mjs`，用 Chrome 打开输出的 HTML，即可回放合成场景、标记应报区间并比较四种预警方案。无需数据库、摄像头或网络。

想自己画警戒线、试跑入区停留或多人聚集时，在 `hawkeye-backend` 下运行 `bash tests/mac-acceptance.sh --rules`，按终端提示进入[可视化规则管理](docs/event-rules.md#可视化规则管理)。只使用模拟数据。

## 不接摄像头也能试用

准备 Docker、支持 `docker compose up --wait` 的 Compose 插件和 POSIX shell。在仓库根目录执行以下命令。首次运行需要下载基础镜像。

```sh
cd hawkeye-backend
sh dev.sh demo
```

看到 `PASS 5/5  alerts=3` 后，在运行 Docker 的电脑上打开 [本地演示页](http://127.0.0.1:18080/)，点击「进入开发环境」。在「总览」中选择一条待处理预警，查看「时间线」并点击「确认关闭」。切换到「已关闭」可以再次查看原图。

每次执行 `demo` 都会追加五条合成记录。下次只启动服务用 `sh dev.sh up`，结束时用 `sh dev.sh stop`。开发环境使用固定测试凭据，只适合在受信任的本机运行。

## 选择采集方式

| 方式 | 适用场景 | 限制 |
|---|---|---|
| 浏览器自动值守 | 利用摄像头检测人员，可设置检测区域和停留时间 | 需要相机权限，页面应保持在前台 |
| Windows 客户端 | 使用摄像头或本地视频测试检测和上传 | 需要 Windows x64 和可用的上传服务 |
| MJPEG 中继 | 检查单路画面与断流恢复 | 仅用于预览，不触发人员预警 |

## 项目结构

- [后端与网页](hawkeye-backend/)包含 Go 服务、MySQL 迁移、浏览器界面和本地推理资源。
- [桌面客户端](Hawkeye.Client/)使用 .NET、WPF、OpenCvSharp 和 ONNX 模型。
- [独立部署工具](hawkeye-backend/deploy/linux/)负责构建、启停、升级和恢复。

采集与服务可以独立运行。停止采集后仍能查询历史记录。检测结果可能受遮挡、光照和拍摄角度影响，重要预警需要人工复核。请只处理获授权的画面，提交问题时使用合成数据。
