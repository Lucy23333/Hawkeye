# 0.14.3 固定逐帧检测结果

用仓库中的 YOLOv8n 和浏览器推理模块，给[已核验的原片](video-import.md)生成一份可重复读取的检测序列。核对序列无需再跑模型。工具不读[人工标注](annotations.md)，不做区域判断、跟踪、采样降频或预警。标注人员在独立标注结束前应避免查看检测结果。

## 在 Mac 上试用

在 hawkeye-backend 目录，沿用本机 Node.js 22 及以上、Swift 命令行工具、AVFoundation、已有的 Chrome 与可由 Node 加载的 playwright-core。可用 CHROME_BIN 指定已有 Chrome。下例只生成合成色块，选择从未使用过的目录。每次运行都会清理自己的编译目录。首次编译和逐帧识别需要等待。

```sh
mkdir -p ../local/materials
dir=../local/materials/freeze-example
id=$(node tests/offline/annotation-example.mjs "$dir") &&
node tests/offline/freeze.mjs freeze "$dir/trace.json" "$id" "$dir/fixture.mp4" "$dir/manifest.json" &&
node tests/offline/freeze.mjs check "$dir/trace.json" "$id" "$dir/fixture.mp4" "$dir/manifest.json"
```

- freeze 只写新文件。check 重新导入当前视频，核对索引、时间轴、模型和处理代码摘要、参数、每帧结构和序列摘要。使用生成时的同版代码与模型。check 读取生成时的 Chrome 版本，无需启动 Chrome。两条命令的汇总应一致。需要确认再次推理结果时，用同一环境和原片另存一份，比较完整文件。
- 每个原片分别运行。最后传入本次实验的全部清单，调参与独立测试一起校验。使用本机私有目录，不在同步盘或网络卷操作。生成前后保持清单、代码和原片不变。遵守[授权和清理约定](materials.md)，到 nextDeleteAt 前清理全部副本。程序会复查清单和最早期限，无法实时感知外部撤回，撤回时须立即停用并按约定清理。
- 命令成功退出 0，失败退出 1，参数错误退出 2。即使成功也要检查 missing。保存失败、模型启动失败、全部推理失败、解码不完整、时间错位或过期时不发布新序列。示例给出 150 个时刻，色块没有人形，不能据此评价真实识别率。
- 专项验收运行 `node --test tests/offline/detections.test.mjs tests/offline/freeze.test.mjs`。实际模型做合成空场回归。另用受控输出验证框和故障恢复，该测试不生成可用作模型实测的文件。

## 记录与复核

hawkeye.detections.1 的 body 包含视频索引 index、处理配置 detector、生成时的 chrome 版本和 samples。外层 sha256 是对 JSON.stringify(body) 的 UTF-8 字节计算的摘要。它能发现意外修改，不能证明来源。保留独立的实验记录和版本。不要重排字段或重新保存浮点数。

1. 使用 Swift 按显示顺序二次解码。第一个过程取得已核对的索引与完整时间轴。第二个过程只将选段内的解码像素和对应帧号、时刻交给本机程序，逐一与第一次比对。通过 Playwright 在离线浏览器内拦截请求，直接提供画面和固定模块，不开启端口，不把图像存入序列。
2. 每条记录保留从零开始的原片 frame 和显示时刻 ms，允许小数。每段对应 index.clips 的 firstFrame 到 firstFrame + frameCount 之前，按原片顺序连续存放。边界按原始时间分数左闭右开。段间空隙不送推理，不补帧、不重排、不按平均帧率推算。
3. 解码 BGRA 转不透明 RGBA，长边最多 1280，按比例居中放入 640 × 640、灰度 114 的输入。使用单线程 WASM，RGB 通道分开并除以 255。保留推理模块原始人员框，左上角 x、y 和宽高 w、h 以模型输入像素为单位，跨边框也不裁剪。geometry 记录缩放后的宽高和补边 dx、dy。映射到原图归一化横坐标用 (x − dx) / (640 − 2dx)，纵坐标同理。
4. 非极大值抑制的交并比阈值为 0.45。boxes 是 score ≥ 0.5 的框，weak 为 0.2 ≤ score < 0.5 的前 32 个框。两者均按置信度降序排列。empty 只计两组都为空的成功推理。只有弱框的帧单独保留。单帧推理失败仅记 frame、ms 和 missing 为 inference，下一帧重新加载。缺测不能用于判定无人或离场。
5. 仅支持无旋转、无镜像变换的单视频轨，解码像素数不超过 4096 × 2160，单份序列上限 64 MiB。输入限于[导入工具支持范围](video-import.md)。已测本机合成 H.264，未验证其他设备、色彩空间或不同运行环境逐位一致。离线处理耗时不代表摄像头可持续帧率。
