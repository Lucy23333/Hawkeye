# 0.14.0 离线实验素材清单

先按录制批次划分调参集和独立测试集，检查授权、时间和场景数量，再开始离线实验。此版本只校验本机 JSON 声明，不打开录像、调用摄像头、上传、删除文件或生成标注。清单通过不能证明实际授权、文件内容、拍摄条件或清理完成。核对实际文件请另用 [0.14.1 本地视频导入](video-import.md)。独立标注留给后续阶段。

## 用合成样例练习

从 hawkeye-backend 使用 Node.js 22 或更高版本运行。下面的命令创建独立示例目录，路径在公开仓库忽略的 local/ 下。清单和摘要只留本机。示例中虚构的原片摘要、授权、时间和编号不得沿用到实录。

```sh
node --test tests/offline/materials.test.mjs
mkdir -p ../local/materials
sample=$(mktemp -d ../local/materials/example.XXXXXXXX)
node tests/offline/material-check.mjs example > "$sample/manifest.json"
node tests/offline/material-check.mjs check --require-eval "$sample/manifest.json"
```

示例使用相对当前时间的虚构日期，六天后触发到期检查。实际期限由授权决定。预期 origin 为 synthetic，dev 共 5 段，eval 共 50 段，五类场景各 10 段，missing 全部为 0，recordedEvalClips 为 0。练习完可清理该示例目录。

**日常检查。** 将同一实验的所有批次一次传入，文件顺序不限。下面的文件名代表本机自行保管的清单。

```sh
node tests/offline/material-check.mjs check ../local/materials/dev.json ../local/materials/eval.json
```

- 普通检查允许未收齐，分别输出组内批次、原片、片段数、选段总时长和场景计数。missing 只根据 eval 计算。nextDeleteAt 是本次所有批次最早的清理期限。
- 冻结测试集前用 `check --require-eval`。五类中任一类不足 10 段时仍输出缺额并返回 1。evalQuotaMet 仅表示这份清单的场景数量达标。合成和实录分开校验，实录片段数也仅按声明统计。
- 成功返回 0。无效清单返回 1，不输出部分统计。用法错误返回 2。错误中的清单编号从 1 开始，数组下标从 0 开始。不会打印原字段值或输入路径。只读取 UTF-8 的 .json 普通文件，每份至多 2 MiB，合计至多 8 MiB。

## 录制前与授权变化

1. 先确认机位、取景边界、参与者、用途、可接触人员、本地存储位置和到期日。学校场地按场地要求确认。选受控室内，避免拍到公共通道、邻居住宅或无关人员。关闭音频和非必要预览。真实采集和真实视频使用需独立授权。
2. 将授权凭据与身份映射分开保管，使用随机编号引用。清单中不放姓名、位置、原文件名、路径、网址、设备凭据、检测结果或标注。编号使用固定小写前缀、连字符和 16 个随机小写十六进制字符。可用 `node -p "require('node:crypto').randomBytes(8).toString('hex')"` 为每个新对象生成后缀。相同机位、批次和原片持续使用原编号。
3. 录制前分配用途。一次连续录制、同次拍摄的相邻文件和所有裁切片段归入同一批。多机位同步拍摄同一动作时保持各机位批次在同一组。每条原片保留完整来源和原时间，不按裁切、转码或循环播放次数增加样本。
4. 授权撤回时立即停止使用受影响的所有批次，将对应 status 置为 revoked，按约定隔离、清理并登记。授权材料、原片、片段、清单、标注、检测框、导出报告、缓存及备份分别核查。可识别副本和衍生材料的清理期限不得晚于对应授权。涉及多批的结果执行最早期限。登记清理范围、时间和是否还有待处理副本，核对备份恢复不会重新纳入已撤回素材。

## 字段约定

采用生成示例所示的完整结构。对象字段必须齐全且唯一，额外字段会被拒绝。数组非空。时间为带三位毫秒和 Z 的 UTC 字符串，例如 `2027-01-01T08:00:00.000Z`。检查时使用本机时钟。

| 层级 | 字段与取值 |
| --- | --- |
| 根 | schema 固定为 hawkeye.materials.1，origin 取 synthetic 或 recorded，batches 为录制批次数组 |
| batches[] | id 前缀 b，camera 前缀 m，split 为 dev 或 eval，包含 authorization 和 sources |
| authorization | ref 在合成样例中为 synthetic，实录用前缀 a 的授权引用。仅接受 status 为 active，purpose 为 offline-evaluation，controlledView 和 participantsCleared 均为 true，audio 和 external 均为 false，storage 为 local-only |
| authorization 时间 | validFrom 不晚于录制开始，录制必须已经结束。当前时间须早于 deleteAt，deleteAt 不晚于 validUntil。到达清理时刻立即拒绝 |
| sources[] | id 前缀 v，sha256 为完整未裁切原片字节的 SHA-256 摘要，64 个小写十六进制字符。recordedAt 为原片开始时间，durationMs 为正整数毫秒。clips 使用原片时间轴 |
| clips[] | id 前缀 c，scene 表示计划场景。startMs 和 endMs 为整数毫秒，左闭右开，允许相邻，满足 0 ≤ startMs < endMs ≤ durationMs。每条原片内按时间排序且互不重叠 |

| scene | empty | outside | brief | stay | return | other |
| --- | --- | --- | --- | --- | --- | --- |
| 计划场景 | 空场 | 区外经过 | 区内短停 | 持续停留 | 离场重入 | 补充难例 |
| 独立测试最低段数 | 10 | 10 | 10 | 10 | 10 | 不抵扣 |

**防止测试数据参与调参。** 录制批次、原片、片段编号和原片摘要在全部输入清单中各自唯一。若两组共用机位且原片时间重叠，即使摘要不同也拒绝。未提供的清单、误填的机位和时间、重编码后改变全部标识的副本无法自动识别，冻结前仍须复查来源。调参只用 dev。冻结后保留提交号、清单版本、批次及摘要，不因测试结果回调参数或改组。

**独立标注。** scene 只用于检查录制计划。标注时隐藏场景、分组、检测框和预警，用独立标准确定入区、离区与应报区间。统计时区分原片、片段、应报区间和实际提醒。此清单不能导入 [0.11 合成标注页](README.md)，其帧号区间规则也不能用于此处的毫秒选段。
