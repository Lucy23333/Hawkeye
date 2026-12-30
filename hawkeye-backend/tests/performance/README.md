# 合成性能基线 synthetic-1

从 hawkeye-backend 目录运行。以 stage/0.12 为参照，完整提交、模型 SHA-256 和参数见 [baseline.mjs](baseline.mjs)。修改输入、指标分母或执行方式时更新基线编号。使用同一台机器、相同浏览器版本、供电和前台负载，分轮保留结果。短测只验证记录与测量范围，不设跨硬件的速度门槛。

```sh
node --test tests/performance/baseline.test.mjs
node tests/comparison.mjs
node tests/formation.mjs
```

1. 固定规则回归用模拟时间和已给定的框。右半区、连续 3 次、停留 3000 ms、空场 5000 ms 复位。50 段 eval 批 D 应匹配 27/30，重复 0、区间外 1、漏报 3。逐人另表核对原 90 段 166/180、新 84 段默认 120/180。尺寸辅助仅限对照实验。
2. 采样用 Chrome 前台合成灰画面，1280×720，源目标 24 Hz，模型输入补边到 640×640，单线程 WASM，人员高分阈值 0.5。整区按右半区规则测 2 Hz。5、10 Hz 是逐人模式的负载对照，分开报告。每档独立起页，预热两次，随后观察 6000 ms。关闭低负载、行为模式和预览。不能据空场推断识别精度。
3. 送达用另一次实验。20 个模拟机位错开进入，约 2 Hz，使用相同区域与停留条件。生成 640×640 示意 JPEG，先发一次预览，再发抓拍。全天布防，分析与外部通知关闭。以请求、事件和页面提示一一对应为成功条件。失败必须单列，不能只挑成功的耗时。

## 指标

- 同页用 performance.now() 计毫秒。窗口左闭右开，按开始取样时刻归组，允许末次在窗后返回。实际采样率为发起次数除以完整窗口秒数，含空等。有效率以同窗送入规则的次数每秒计。两者都不等于源视频帧率。相邻取样间隔仅用窗内相邻两次，首尾空档不算间隔。
- 每次取样只记一种结果，采用、过期、被暂停或停止打断、失败。保留最近取样对应的帧时刻和最近采用结果时刻，不能据此推断没取样期间的画面。预处理从取样到调用检测器，检测器往返包含 Worker 通信、转换、模型执行和后处理，模型执行单测 model.run。未返回结果的请求不填成功耗时。
- 时延用最近秩，升序取第 ceil(p × n) 项。每段单列 n、P50、P95；缺测不补零，空序列分位数为 null。端到端对每次观测直接相减后再求分位数。分段可能重叠，不能相加。不同进程只比较各自的持续时间。
- 分开报告抓拍与预览请求体字节数，图片和观测 JSON 已包含在对应请求体内。不含头部、传输开销和 SSE。重试与云端流量未在本轮测量。真实设备、真实素材、跨机时钟、离线队列、后台中断和连续运行需另验。

## 在 Chrome 测量采样与推理

执行 `node tests/performance/sampling.mjs`。使用已有 Chrome 和临时回环页，替换媒体源、登录和心跳，实际运行采集循环、Worker 和仓库内的 ONNX 模型。只有合成画布进入视频元素。出现人员框、意外请求、未采用结果或不可用模型时本轮未通过。

每档独立的 performance.timeOrigin 见 summary.json。metrics.csv 的 frameMs 是取样所用的最近一次新帧回调，sampleMs 是开始取样，detectMs 是开始调用检测器，finishedMs 包含失败或停止的结束时刻，resultMs 仅在有返回结果时填写。时间相对各自页面起点。warmup 和 after 行只用来核对窗口边界，汇总仅用 window。普通页面只在本地派发 sample 事件，不保留记录，不增加网络上报。

成功的实验在仓库根目录 local/performance 下各建独立目录，包含 experiment.json、明细 CSV 和 summary.json。使用已提交且工作树干净的版本复验。临时开发中的 trackedChanges 只检查已跟踪文件，不能代替核对未跟踪文件。原始记录不提交。

## 分段计时与请求体

按 [Mac 环境准备](../../../docs/internal-acceptance.md#mac-从空库开始)配置依赖。运行 `bash tests/mac-acceptance.sh --timing` 启动临时空库和本机服务。完整的 `--demo` 在第六段执行同一脚本，此时已有其他合成记录。两种负载分轮比较。脚本退出自动清理数据库、上传目录和服务，保留本机实验目录。

| events.csv 列 | 起止点或边界 |
| --- | --- |
| entry、trigger、send、sse、notice | 同页首次入区、触发采样、抓拍 fetch 前、SSE 消息回调、提示文字变动回调。相对页面 timeOrigin，毫秒 |
| ruleMs、linkMs、totalMs | trigger − entry、notice − trigger、notice − entry。规则等待含采样和调度，触发后依次绘图、编码、发送预览与抓拍 |
| previewEncodeMs、captureEncodeMs | 两次独立的 JPEG toBlob 调用到回调 |
| previewMs、uploadAckMs | 各自从 fetch 前到读完响应，抓拍含 JSON 解析。包含本机服务处理 |
| transactionMs、persistMs、commitMs | Go 从开始事务、查询已有预警前、调用 Commit 前分别计到提交成功。事务含回执占位和暂存图片，persist 含事件写入、任务、历史、回执关联与提交，均非纯 SQL 执行时间 |
| uploadToSseMs、pageMs | 抓拍 fetch 到 SSE 消息、SSE 消息到 DOM 提示变化。覆盖本机消息派发和回调，未测屏幕绘制。提示可能先于 HTTP 回执 |
| previewBytes、captureBytes | 服务端取得的 multipart 请求体 Content-Length。另列 JPEG 和观测 JSON 字节数 |

只在 Mac 隔离脚本的指定回环服务、回环来源、显式计时请求同时满足时返回实验头。普通上传与心跳字段不变。按 visit 和 id 核查每条回执、唯一 SSE 和提示，数据库另查 20 个事件与对应回执。任何缺失或不一致都使验收失败。成功样本可用 events.csv 各耗时列单独排序，取第 10 和第 19 项复算。该实验跳过实际采集、模型推理、离线队列及屏幕绘制，不代表摄像头到人眼的时延。
