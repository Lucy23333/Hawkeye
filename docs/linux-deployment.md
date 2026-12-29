# Hawkeye v1.1.0｜Linux 独立部署与恢复操作手册

本指南使用独立的 Linux 实例和 MySQL 数据库。文中的目录和端口仅作示例，实例数据与备份应保存在源码目录之外。

## 1. 选择环境

- 选用受控的 Linux 主机。工具使用 Python 3.10 以上、Go 1.24 以上、Docker Engine 的本地系统套接字和支持 `up --wait` 的 Compose 插件。先确认 Docker 指向本机，使用有本机 Docker 权限的非 root 账户。该权限只给受信任的维护人员。
- 从已审查的代码目录构建。Go 使用仓库内 vendor，构建过程中需要 Docker 取得 Alpine 和 MySQL 基础镜像。构建上下文仅包含编译后的程序与专用 Dockerfile。不会使用仓库现有的 `config.json`、`.env`、`uploads` 或旧 Compose 项目。
- 将实例、备份分别放在仓库外。实例使用私有目录和随机项目编号。不要复制 `instance.json` 创建第二个运行实例。两个实例在同一主机时需分配不同回环端口。

从仓库根目录执行，以下变量只在当前 shell 有效。后续重新登录时重新设置路径。

```sh
cd hawkeye-backend
tool="$PWD/deploy/linux/hawkeye.py"
state="$HOME/service-data"
backups="$HOME/service-backups"
python3 --version
go version
docker compose version
docker --host unix:///var/run/docker.sock info --format '{{.ServerVersion}}'
umask 077
mkdir -p "$backups"
python3 "$tool" "$state" init --port 19080
python3 "$tool" "$state" build first
python3 "$tool" "$state" start first
python3 "$tool" "$state" status
```

`init` 仅可用于不存在的新目录。首次运行后，私有的 `app.env` 中包含管理员账号、初始密码、设备密钥和连接信息。`db.env` 存放数据库配置。请用受控的本地编辑器查看必要字段，避免在终端日志、工单或对话中粘贴。启动时管理员密码取自 `ADMIN_PASS`，网页中的密码变更可能在重启时被覆盖。初始环境采用全天布防，关闭云分析、钉钉、手机监听和自动留存清理。首次试用期间请勿配置外发地址。已有运行目录中的配置可能覆盖环境默认值。

在服务器浏览器访问 http://127.0.0.1:19080/login 。若服务器没有桌面，可从管理电脑通过已配置的 SSH 通道访问。将示例中的账号和主机名替换为实际值。

```sh
ssh -N -L 127.0.0.1:19080:127.0.0.1:19080 operator@server.example.org
```

在管理电脑浏览器打开相同地址。关闭隧道后服务器继续运行。尚未配置局域网采集、对公网的反向代理或 HTTPS 入口。请勿将本试用端口直接开放到公网。

## 2. 日常启停、健康与日志

```sh
python3 "$tool" "$state" status
python3 "$tool" "$state" logs
python3 "$tool" "$state" stop
python3 "$tool" "$state" start
```

| 检查项 | 正常结果或处置方式 |
|---|---|
| 健康 | `status` 显示 Compose 状态，并验证 `/health` 返回的状态、版本和云分析开关。新版期望 Healthy、v1.1.0、AI 禁用。兼容回退时核对旧版 v1.0。仅 HTTP 200 不足以判断数据库正常 |
| 异常退出 | 应用和数据库都配置 `unless-stopped`。崩溃退出后 Docker 尝试重启。进程仍活着但不健康时应先执行 status 和 logs 排查。健康检查本身不会强制重启 |
| 开机恢复 | 在使用 systemd 的服务器上用 `systemctl is-enabled docker` 和 `systemctl is-active docker` 核实 Docker 随系统启动并运行。若尚未启用，由主机管理员在核对影响后运行 `sudo systemctl enable --now docker`。计划重启主机前让服务保持运行。手工 stop 后需要再次 start |
| 日志 | logs 只取应用最近 80 行。两个容器分别配置每个日志文件 8 MiB、最多 3 个。日志会轮换，容器重建后旧日志可能不再可见。记录故障时间、版本和脱敏错误即可 |
| 磁盘 | 证据目录为 `$state/data/uploads`，MySQL 使用 Compose 专属数据卷。定期查 `df -h`、证据增量与备份存储。默认不会自动删除证据 |
| 卷丢失 | 已运行实例找不到预期卷时工具拒绝自动建空库。检查 Docker 主机、卷和实例编号。不要删除状态文件绕过检查 |

## 3. 一致性备份

```sh
snapshot="$backups/run-$(date -u +%Y%m%dT%H%M%SZ)"
python3 "$tool" "$state" backup "$snapshot"
python3 "$tool" "$state" status
```

安排短暂停写窗口，先暂停采集，确认没有其他程序写入同一库。工具停止应用，保持数据库可用，核对每条事件的关联图片，逻辑导出数据库，复制证据，计算 SHA-256 清单。完成后恢复原先运行的应用。目录已存在时拒绝覆盖。遇到缺图、空文件、链接、表结构不符或备份中断时检查错误并再次核对服务状态。

- 备份工具兼容原有四张业务表，另按实际启用情况纳入 `capture_receipts`、手机授权与回执两表、设备凭据与用户授权两表。拒绝未知表和不完整表组。快照可能含密码校验值和设备授权记录，需限制访问，恢复后先核对授权开关及凭据，再开放采集。
- 快照包含 `database.sql`、`uploads/` 和 `manifest.json`。它不包含镜像、配置、数据库账号、管理员密码和设备密钥。另行受控保管运行配置、凭证及对应 Git 提交。数据文件本身可能包含敏感信息。快照没有加密，使用受保护的存储和传输通道。清单用于文件一致性校验，只恢复来源可信、保管链完整的快照。
- 备份期间新抓拍可能失败。升级后的普通网页和 WPF 仅在可靠上传模式下支持有限待传。客户端本机队列不在服务端快照内。

## 4. 在另一台 Linux 主机恢复

先将整个快照经受控通道复制到目标机，保留空的 uploads 子目录。目标机准备同一份程序源码，进入 `hawkeye-backend` 后运行。示例目录均为目标机上的路径。

```sh
tool="$PWD/deploy/linux/hawkeye.py"
target="$HOME/hawkeye-restore"
snapshot="$HOME/incoming/verified-snapshot"
python3 "$tool" "$target" init --port 19081
python3 "$tool" "$target" build restored
python3 "$tool" "$target" restore "$snapshot"
python3 "$tool" "$target" start restored
python3 "$tool" "$target" status
```

导入前校验清单和目标目录。缺少 `uploads/`、SQL 文件为空、表组残缺、行数格式错误或文件哈希不符，工具会在创建数据库卷前拒绝恢复。若 `instance.json` 的 `phase` 仍为 `new`，可重新取得完整可信的快照，在同一空目标重试。若已进入 `restoring`，保留失败实例排查，另选全新目录和卷重试，不要手改状态或向旧库二次导入。

导入后核对所有备份表的行数、证据哈希和事件关联。通过后才允许启动。使用目标机新生成的账号和设备密钥验证登录、已关闭的记录、图片、时间线与新增抓拍。隔离演练时，可用同一设备重发带原编号、采集时间和相同内容的合成抓拍，确认返回原事件 ID 和 `duplicate: true`。同编号改内容应返回 409，已删除事件原样重试应返回 410。正式切换前保持原实例只读，避免重复写入。

## 5. 兼容版本升级与回退

在新版本的 `hawkeye-backend` 目录重新设置 tool，沿用原 state 与 backups。请用新版工具完成升级和回退，旧工具仅识别 v1.0 健康响应。每次构建需使用尚未占用的标签。升级前暂停采集，核对待传清零和原图送达。先阅读[回退限制](../CHANGELOG.md#升级与回退)，特别是新版账号权限和行为规则的兼容问题。

```sh
tool="$PWD/deploy/linux/hawkeye.py"
tag="git-$(git rev-parse --short=12 HEAD)"
python3 "$tool" "$state" build "$tag"
python3 "$tool" "$state" upgrade "$tag" "$backups/before-$tag"
python3 "$tool" "$state" status
```

升级停止写入并保存快照，检查新应用的容器健康与主机健康接口。启动失败时尝试恢复原应用。若业务核对失败，手动执行 `python3 "$tool" "$state" rollback`，再检查状态、抽查原图并验证新事件。回退会交换当前和上一镜像，保留当前数据库。仅用于数据库及配置向后兼容的版本。遇到不兼容迁移应在另一实例按第 4 节恢复升级前快照，核对增量后再切换。不要清理仍用于回退的镜像、数据库卷或唯一快照。
