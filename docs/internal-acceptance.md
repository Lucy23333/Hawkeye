# 内部验收与演示 · v1.1.0

## 合并前核对

针对同一候选提交在 PR 中记录平台、版本、测试结果和未覆盖项。若候选提交变化，核对差异并重跑受影响的测试。

- [ ] Mac 完成下方六段模拟验收，启动参数和规则预览共 4 项，浏览器原有套件 39 项。核对退出后测试端口和临时目录。
- [ ] GitHub Actions 的 unit、mobile、linux、restore 均通过。Linux 以 `52e3c24` 为旧版，验证 v1.0 → v1.1.0 → v1.0 → v1.1.0。新版新增和删除抓拍后再切换一次，核对原图、复核历史、重复回执和 409、410。另在新环境恢复快照。
- [ ] Windows x64 按[下方步骤](#windows-复验)验证 Edge。客户端版本元数据和窗口标题已更新，另用 .NET 8 执行 `dotnet build Hawkeye.Client/Hawkeye.Client.csproj -c Release -r win-x64` 和 `dotnet run --project Hawkeye.Client.Tests -c Release`，核对构建和队列测试。
- [ ] 核对[升级和回退限制](../CHANGELOG.md#升级与回退)，确认接受的范围及候选提交，再合并。合成数据的结果不涵盖真实环境。

演示从一张合成抓拍出发，检查断网和重启后的原图与回执，再展示多人跟踪的局限、人工复核和无云预警。浏览器模拟采集端，Go 与 MySQL 在本机提供现场服务，外部分析和通知只在故障演练中由回环服务模拟。整个流程无需 Windows、Docker、摄像头或云端账号。

**现场讲解**可直接用 Chrome 打开本地 [synthetic-demo.html](synthetic-demo.html)。用顶部六个按钮或左右方向键翻页，第 1、2 段可拖动滑块，第 2、6 段可切换记录，第 5 段可切换案例。离线页展示预设示意和 Mac、Windows 各一次 0.9.9 合成验收记录。它不连接服务，也不会读取新结果。重新验收以脚本当次输出为准。

**验收进度**　[v1.1.0 候选](https://github.com/Lucy23333/Hawkeye/pull/1) 已在 Windows x64 上通过 WPF 构建、队列测试和 [Edge 复验](#windows-复验)。以下 Mac 命令不运行 Windows 客户端。

## Mac 从空库开始

从仓库根目录执行。建议先完整跑一遍，预留约 6～10 分钟。脚本通过无头 Chrome 操作真实页面，终端打印阶段编号和检查结果。演示结束后不会保留可登录的服务。

```sh
git status -sb
git rev-parse HEAD
cd hawkeye-backend
node -p "require('playwright-core/package.json').version"
bash tests/mac-acceptance.sh --demo
```

- 使用已安装的 Go 1.24 或更高版本及竞态测试所需的编译工具、Node.js 22 或更高版本、可供 Node 加载的 playwright-core、Google Chrome、Python 3、OpenSSL 3 或更高版本、MySQL 8.4 服务端和客户端工具。Go 使用仓库 vendor。脚本不安装软件。
- 默认从应用程序目录使用 Chrome，从 `/opt/homebrew/opt/mysql@8.4` 读取 MySQL。非默认路径通过 `CHROME_BIN` 指定可执行文件、`MYSQL_HOME_TEST` 指定安装根目录。若 Node 找不到已安装的 playwright-core，将 `NODE_PATH` 指向包含该包的 node_modules 目录。
- 保持本机 TCP 18081 和 18443 空闲。临时 MySQL 只使用 Unix 套接字。脚本自行准备临时凭据、证书、数据库和上传目录。无需启动既有开发库，也不要把子脚本单独指向运行中的服务。
- 只想看固定样本时，在后端目录运行 `node tests/comparison.mjs` 和 `node tests/crossing.mjs`。它们不启动浏览器或服务，无法证明上传、恢复或页面操作通过。

## 0.12 多目标跟踪专项

从后端目录运行 `node tests/formation.mjs`。按[离线分析说明](tracking-analysis.md)导出明细。使用合成检测框，采集页面没有新增选项。

- □ 84 段新增样本，三种检测顺序逐帧一致。现行匹配 120/180，尺寸辅助 144/180。原 90 段均为 166/180，逐帧摘要未变。
- □ 核对 `pair-2-left-fixed` 与 `resize-2-left-fixed`，两段观测完全相同。尺寸辅助在前者恢复乙的首报，在后者漏掉丙，保持默认关闭。
- □ 完整模拟验收第 4 段检查临时设备 `SHIFT-CI`。Chrome 使用实验参数产生两条轨迹，读回末帧时刻为 3000 和 4000 毫秒，第二条脚点横坐标为 0.5438。核对上传前后证据一致。

## 0.11 离线实验与标注专项

在后端目录运行 `node --test tests/offline/lab.test.mjs` 和 `node tests/offline/browser.cjs`。后者使用现有 Playwright Core 和 Chrome，在断网的浏览器上下文中打开临时 HTML。两项均已纳入开发分支的 `--demo` 预检和移动端 CI 脚本。原 v1.1.0 的验收结果单独保留。

- □ 按[离线实验说明](../hawkeye-backend/tests/offline/README.md)打开页面。两批各 50 段，测试集锁定停留参数。默认 D 方案的异常段共 4 段，逐段核对误检、漏检和两次快速重入。
- □ 独立标注时隐藏检测框和答案。为重入标两段，为空场标无事件。拒绝重叠区间，未标注段不参与人工汇总。
- □ 导入错误文件后原标注不变。保存项目，重新打开并导入，核对两批数据。页面和命令行导出的同一批 CSV 一致，参考结果不受修改影响。

## 0.10 规则管理专项

在后端目录运行 `bash tests/mac-acceptance.sh --rules` 可单独[打开模拟规则页](event-rules.md#可视化规则管理)。它与整套验收使用相同端口，须分开运行。原六段离线讲解页保留 0.9.9 的记录。

完整的 `--demo` 在第 4 段加入 [规则页浏览器测试](../hawkeye-backend/tests/rule-studio.cjs)。核对权限、草稿、回退和导出后，继续原来的断连与复核测试。

## 六段讲解

开场先说明所有人员框和姿态均为合成数据。下面的时长是讲解建议。方括号对应 Mac 终端输出。讲解页可切换预设样本，值守页点击、断网、重启等操作由脚本在隔离环境完成。

| 顺序 | 台上操作与讲解 | 当场核对 |
|---|---|---|
| [1/6] 抓拍与复核 · 40 秒 | 看五帧的时间与人数。第三帧故意重发一次，随后值守页打开这条记录，点击“开始复核”和“有效并关闭”。 | 0、1、1、1、0 个框依次得到空场、预警、预警、预警、空场。五张图逐字节一致，第三帧沿用事件编号，只关闭一条。 |
| [2/6] 断网补传 · 60 秒 | 选“模拟手机”，滑到离线和重连，对照 `offline, 20 pending` 和 `20 drained`。再选“Windows 客户端”，滑回离线，说明强退后保留哪些抓拍。 | 两台模拟手机离线超过 60 秒，20 张补传后清零，两套回执各自关联 22 条事件和 22 张图。Windows 客户端另用空库，首张已确认，离线两张重启后沿用原编号送达，共 3 条事件。两组与开场分别计数。 |
| [3/6] 数据恢复 · 50 秒 | 先看恢复到新库的 JPEG 摘要，再看强制退出后服务恢复与积压清零的两个时刻。 | 22 张图片摘要一致，事件、历史、任务和两套回执表一致。150 项全部处理，中断历史恰好一条，故意缺图的旧记录被隔离。服务健康时仍可能有任务在等待租约。 |
| [4/6] 逐人预警 · 90 秒 | 甲先进入，乙晚一秒进入，分别满三秒时抓拍。再对照警戒线方向。展开“复核与时间线”里的目标轨迹，按“跳到长间隔”，用左方向键退一帧。 | TIE-CI 在 3000、4000 ms 各触发一次。BEHAVIOR-CI 正侧到负侧同时命中越线和逆行，同次只抓一张。GAP-CI 的第 13 帧与第 12 帧相隔 1101 ms，恰好 1100 ms 不提示。网页在模拟桌面端离线 62 秒后仍能上传。 |
| [5/6] 授权与拒判 · 60 秒 | 演示对象 A 同意登记，候选检索需单独同意。比较清晰 A、B、重叠和轨迹切换。演示撤销。切到“片段复核”，比较倒地后起身与遮挡，并模拟摘要超时。 | 区分“匹配”“未匹配”“无法核验”。候选需人工复核，匹配后仍检查区域和时段。21 帧合成姿态可回看，摘要仅含勾选字段。超时仍保留现场结论。两类实验均不改业务事件列表。 |
| [6/6] 关闭云分析 · 40 秒 | 切换“Mac · Chrome”和“Windows · Edge”，对照 `rule`、`link`、`total` 三行。指出总时延包含三秒停留要求，现场预警可独立工作。 | 两端各 20 次模拟入区均有独立回执和对应页面提示。历史与任务无孤立记录。单轮样本不用于平台排名。复测记录本次 P50/P95，各分位数不能直接相加。 |

开场使用 [example.json](../hawkeye-backend/cmd/dev/example.json) 的时间和检测框，由 [demo-replay.cjs](../hawkeye-backend/tests/demo-replay.cjs) 绘制 JPEG，按普通 detector 协议上传。测试直接提供人数，未对画面运行人员检测。这里的三次预警来自单帧规则。独立的整区对照才使用连续命中、停留和去重。

## Mac 内部验收清单

每次复验另存一份记录，填写提交号、系统与工具版本、日期、执行人、每项结果和首个失败步骤。只有相应断言实际执行且通过时才勾选。脚本退出为零且末尾出现 `Mac 模拟验收 PASS` 只覆盖下列模拟项。

| 复验 | 范围 | 可复查的证据与条件 |
|---|---|---|
| □ | 基础回归 | Go 常规与临时库竞态测试、vet、[浏览器启动参数测试](../hawkeye-backend/tests/chrome.test.mjs)、Node 和 Chrome 测试均无失败。参数测试模拟平台和路径，纯色图仅检查本地模型加载。 |
| □ | 开场回放 | 独立演示库五帧上传，原图逐字节一致。第三帧重试沿用原编号，三次预警中只关闭一条。 |
| □ | 整区对照 | [comparison.mjs](../hawkeye-backend/tests/comparison.mjs) 的 eval 批五类各十段。D 在 30 个应报区间中匹配 27，重复 0，区间外 1，漏报 3。展示 eval-empty-07 的误检及 eval-return-05 的快速重入漏报。 |
| □ | 跟踪对照 | [各批样本与统计方法](../hawkeye-backend/README.md#mac-内部联调与模拟验收)分别核对。短时漏检 48 段、低分关联 60 段、双人交叉 90 段。双人 178 条报警里 36 条带长间隔提示，12 条混合证据都在其中，其余 24 条前后为同一目标。提示不能自动判错。 |
| □ | 传输与恢复 | [手机补传](../hawkeye-backend/tests/mobile.cjs)、[快照核对](../hawkeye-backend/tests/restored.py)、[重启演练](../hawkeye-backend/tests/recovery.py)达到第 2、3 段的条件。记录队列峰值、字节数、清零和恢复时间。 |
| □ | 角色与处置 | [权限](../hawkeye-backend/tests/access.py)与[复核](../hawkeye-backend/tests/incidents.cjs)检查值守员设备范围、只读脱敏、撤销、旧会话失效、并发复核冲突和重新打开。删除取消与失败都保留原图，确认删除后无法读取。 |
| □ | 轨迹与规则 | [tracking.cjs](../hawkeye-backend/tests/tracking.cjs)检查多人独立计时、方向、聚集、画幅不符和长间隔跳转。复核前后原始轨迹相同。低帧率、折返和遮挡仍会误连或漏报。 |
| □ | 可视化规则管理 | 管理员拖动画框和画线，核对单向、双向、停留、徘徊和人数阈值。禁用项不再命中且从导出文件中排除。过期草稿被拒绝，历史版本回退后配置一致。值守及只读账号无权访问，业务事件列表保持不变。 |
| □ | 模拟核验与片段 | [核验](../hawkeye-backend/tests/verification.cjs)和[片段](../hawkeye-backend/tests/clips.cjs)检查拒判、撤销、超时、删除和到期。无真实身份、视频或门禁。 |
| □ | 现场提示与资源 | [latency.cjs](../hawkeye-backend/tests/latency.cjs)检查 20 次回执与页面提示。记录主服务采样跨度和 CPU、RSS 峰值。时延不含真实采集、推理、离线等待及屏幕绘制。 |
| □ | 退出清理 | 临时服务、浏览器配置、数据库、日志及专用缓存已清除。保留脱敏汇总、现有实例和用户资料。 |

**出现异常时**，先记录第一个失败的命令、样本编号与预期差异。服务刚启动时可能短暂拒绝连接，以重试结果为准。若端口占用，先查明归属，不自动停止已有进程。可用 Ctrl+C 中止脚本并让其退出清理，再从空库重跑。不要将含临时标识的原始日志、配置、证书或图片提交入库。

## Windows 合成专项记录

Windows x64 使用合成视频、临时数据库和隔离队列。两个版本分别验收，原标签保持不变。

| 范围 | 已完成 | 结果与边界 |
|---|---|---|
| `stage/0.1-0.3` 和 `stage/0.9.9` | WPF Release、16 项队列测试、ONNX 原生推理、离线强退、原版 EXE 重启、密钥轮换隔离 | 每版各 3 次成功上传，图片摘要和请求编号一致，已确认项不重发。旧凭据失效后原队列仍暂停。 |
| 基础版追加 | 模型缺失、合成视频断流与恢复、凭据过期暂停 | 状态与推理时间符合预期。未测试机身断电或物理摄像头拔插。 |
| 两版 Edge 159 | 原脚本因启动进程提前退出或配置目录被锁，分别通过 16/19、35/39。仅临时添加 `--edge-skip-compat-layer-relaunch` 后重跑 | 基础版 19/19、0.9.9 版 39/39。 |
| `stage/1.1.0-rc.1` | WPF Release 构建、队列 16/16、规则预览 2/2、离线演示第 2、6 段通过 | Edge 未使用临时适配，启动参数 2/2、串行套件 39/39，无跳过和残留。 |

## Windows 复验

在 Windows x64 上使用包含修复的干净开发提交，撤掉旧的临时适配。用新 PowerShell 窗口从仓库根目录运行，按本机安装位置调整 Edge 路径。无需数据库、WPF 或摄像头。

```powershell
git rev-parse HEAD
git status -sb
cd hawkeye-backend
$env:CHROME_BIN = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
(Get-Item -LiteralPath $env:CHROME_BIN -ErrorAction Stop).VersionInfo.ProductVersion
node --version
$started = Get-Date
node --test tests/chrome.test.mjs
node --test --test-concurrency=1 tests/vision.test.mjs tests/outbox-browser.mjs tests/health-browser.mjs tests/model-browser.mjs
Get-ChildItem -LiteralPath ([IO.Path]::GetTempPath()) -Directory -Filter 'hawkeye-chrome-*' |
    Where-Object CreationTime -ge $started
Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe'" |
    Where-Object { $_.CreationDate -ge $started -and $_.CommandLine -like '*hawkeye-chrome-*' } |
    Select-Object ProcessId
```

- □ 记录提交号、Edge 和 Node 版本。启动参数测试 2/2，原有套件 39/39，无跳过。Windows 上只有可执行文件名为 `msedge.exe` 时，[测试启动器](../hawkeye-backend/tests/chrome.mjs) 才会自动添加参数。
- □ 无提前退出、超时或 `EBUSY`。最后两项查询应成功且无输出。若有结果，核对是否为本轮遗留的测试目录或进程。保留原有浏览器进程和用户配置。
- □ 离线打开演示页，核对第 2 段待传峰值分别为 20 和 2，重连均归零。第 6 段两份历史记录的总时延 P50 分别为 3055.1 和 3063.9 毫秒。

## 单独待验

- 后续另测授权视频的真实效果、实体摄像头与手机、真实设备连续 24 小时资源曲线、断电和目标环境恢复。当前 24 小时只推进了规则时钟。
- 开启真实外部分析、通知或采集前另行确认授权和范围。托管 CI、正式部署、合并与发布分别记录，阶段标签只用于复现。
