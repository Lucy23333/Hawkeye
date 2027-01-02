# 0.14.8 合成回放的请求体与送达时延

在 hawkeye-backend 目录按 [Mac 验收说明](../../../docs/internal-acceptance.md#mac-从空库开始)准备已有 Chrome、playwright-core、Node.js 22 以上、Go 与 MySQL。第一行只跑单测。第二行在独立空库执行 traffic-1 实测，使用回环地址、临时凭据、全天布防，关闭云分析和外部通知。不要和其他验收脚本同时运行。

```sh
node --test tests/offline/traffic.test.mjs tests/offline/replay.test.mjs
bash tests/mac-acceptance.sh --traffic
```

## 对照方法

- 使用[统一回放](replay.md)的 4 段预设框，共 150 帧，模拟间隔 100 毫秒。A 有框即报，B 限右半区，C 再要求连续 3 次且满 3 秒，D 再去重，连续空场 5 秒复位。按段重新开始。右半区只用于生成触发清单，隔离服务给每次新抓拍独立编号，逐个显示提示。
- 每种方案每 500 毫秒发一张预览，空场也发送。遇到同帧抓拍先完成预览，再编码抓拍。共用 [0.13 送达实验](../performance/README.md) 的 640×640 画布与 JPEG 质量 0.55、0.9。图片由预设框和移动色块生成。每次触发只发一张，四种方案都在第 110 帧收到回执后，用相同图片、请求编号、采集时间及观测再发一次。它用于核对重试成本与幂等性，不能据此推断故障概率。
- 共 392 次请求。按现有上传限额分五批，批间等 61 秒，重新打开值守页。发送按序进行，模拟帧时刻只决定请求顺序和评分，不按视频原速压测。上传失败、缺提示、重复回执指向其他事件、数据库多记或少记均使本轮失败。每批结束再观察 250 毫秒，核对期间收到的预警次数。
- 实验只支持内置预设框。未读取真实素材、使用摄像头或执行模型。实际推理用独立的采样实验测量。网络重连与本地待传另见队列实验。

| 方案 | 首次抓拍 | 首次匹配 / 应报 | 重复触发 | 区间外 | 漏报 | 预览 | 重试 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 140 | 3 / 3 | 91 | 46 | 0 | 30 | 1 |
| B | 123 | 3 / 3 | 91 | 29 | 0 | 30 | 1 |
| C | 4 | 2 / 3 | 2 | 0 | 1 | 30 | 1 |
| D | 1 | 1 / 3 | 0 | 0 | 2 | 30 | 1 |

## 复算与解释

成功时在仓库 local/performance/traffic-开头的独立目录保存 experiment.json、requests.json 和 summary.json。原始记录只留本机。替换下面的目录名，使用同一提交重建汇总。复算检查帧号、排序、触发归类、重试关联、字节数与时序。重新运行 Chrome 会采集新耗时。

```sh
run=../local/performance/traffic-本轮编号
node tests/offline/traffic.mjs "$run/requests.json" | cmp "$run/summary.json" -
```

- 每行对应一次实际请求。batch 从 1 起算，frame 从 0 起算，ms 为模拟原片时间。capture、preview、retry 的 bytes 分别合计服务端解析成功的 multipart 请求体 Content-Length。jpeg 已包含在 bytes 内。totalBytes 是三者之和，captureSavedVsA 和 totalSavedVsA 分别用 A 的首次抓拍或合计减去本方案对应字节。未计 HTTP 头、响应、SSE、其他请求、传输层及云端流量。预览固定存在，不能把触发降幅直接当成总流量降幅。
- ruleMs 只统计匹配首报距入区的模拟等待。与现实时间分开。页面时钟按批独立，encode 到 encoded 为编码，send 到 ack 为发起请求至读完响应，含服务处理。重试复用 JPEG，无重新编码。transactionMs、persistMs、commitMs 为服务端从事务开始、开始写库、开始提交到提交结束的嵌套耗时。
- uploadToSseMs 从抓拍发送至接收预警，pageMs 从接收至提示文字变动，encodeToNoticeMs 从首次抓拍开始编码至提示。以每条请求实际时间差统计，允许预警先于回执。每项保留样本数 n 和最近秩 P50、P95，无样本填 null。各段分位数不能相加。D 只有一个送达样本，不能据此比较速度或推断现场端到端时延。
