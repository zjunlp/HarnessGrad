# 定制项目的离线备份与恢复

备份范围不包含[交付工作台](workbench.md)的 `workbenches/` 目录和[模拟业务试用](tryout.md)的 `tryouts/` 目录（两者的 `history.sqlite` 各自采用严格的 `PRAGMA user_version` 版本检查）。需要保留使用阶段的对话、文件和试用记录时，请停止服务并单独备份相应的完整目录。

备份也不包含 Python 依赖缓存 `wheel-cache/` 和外置的科学分析环境。需离线恢复时，请另行保存[交付锁所需的 wheel](delivery.md#在目标项目检查或安装)，按需准备[分析环境](research.md#preparing-a-scientific-python-environment)。

使用运行服务的同一 Linux 用户，在仓库根目录执行命令。需要 Node.js 26、已挂载的 `/proc`、`/usr/bin/python3` 的标准库和支持 `renameat2(RENAME_NOREPLACE)` 的本地文件系统。备份命令不依赖服务连接或模型凭据，也不会启动、停止服务或恢复任务执行。

备份、验证和恢复会核对[数据库格式](recovery.md#database-formats)。快照必须包含运行数据库。方法库和组件库按需创建，快照包含这些库时才核对其版本。已完成或复用的执行必须能核实封存回执。

运行详情按权限展示可读取的文件。库内单个文件丢失或内容校验失败时，Console 和 CLI 会标出受影响的位置，详情 JSON 的 `unavailableFiles` 列出相应的 JSON Pointer。缺失值不会显示为空文件。仍可查看不受影响的材料和答卷。依赖该文件的操作会停止，创建、验证和恢复备份仍逐一核对全部引用。

## 创建与核对

1. 等待工作结束或主动暂停，正常停止服务。前台运行可按 Ctrl+C。使用[用户级 systemd 服务](cli.md#单用户-systemd-部署)时执行 `systemctl --user stop harnessgrad-customization.service`。停止所有其他可能写入同一组件库的进程。
2. 备份工具与服务默认使用 `~/.local/share/harnessgrad/customization-v2`。若服务使用自定义路径，请为备份命令设置相同的 `HG_CUSTOMIZATION_DIR`。本工具与服务对数据目录使用相同的 Linux 抽象套接字锁。服务或另一备份在同一网络命名空间内持有锁时，创建命令会退出。
3. 在数据目录以外选择已有的可信父目录，指定一个尚不存在的备份路径。以下命令使用当前环境指定的数据目录，未设置时使用默认目录。

```sh
snapshot="$HOME/hg-customization-$(date +%Y%m%d-%H%M%S)"
node customization/src/backup.ts create "$snapshot"
node customization/src/backup.ts verify "$snapshot"
```

备份目录包含 `data/` 和 `manifest.json`（格式 `harnessgrad-customization-v2`，记录 `backupId`、`createdAt`、`sourceInstanceId`、实际包含范围、未包含项目及需另行恢复的外部依赖）。请整体复制并保留私有权限。验证时会检查文件清单、大小、SHA-256、全部 SQLite 数据库的 `PRAGMA integrity_check` 与 `PRAGMA foreign_key_check`，并执行整库记录完整性核对：包括 `runs` 间全部关联引用（`parentId`、`baselineId`、`conversation`、`researchGoalRunId`、`priorDeliveryReview` 及比较来源）、所有 `stage='ready'` 运行在 `delivery_archives` 中的交付包字节与 SHA-256 摘要、`execution_receipts`、`run_components` 与归档摘要的一致性、`planner_results` 的连续 1 基序号与 SHA-256 摘要，以及运行记录中的研究材料引用和文件摘要/大小。清单损坏、额外文件、缺失数据、外键异常、链接、交付包或摘要不符及异常权限都会导致校验失败。校验成功退出码为 0，失败为 1。

创建、验证和恢复时，工具还会核对[任务环境](environments.md)的操作日志、封存证据、答卷回执和对照实验中的执行回执。即使文件齐全，回执指向另一项目、操作、会话或版本也会导致校验失败。遇到这类错误，请保留原目录，另选一份完整快照。不要拼接不同快照中的数据库和证据文件。

## 恢复到新目录

恢复命令会创建目标目录并核验快照，不会触发队列执行。目标路径必须尚不存在，父目录须已存在。切换到恢复的数据前请停止原服务，避免两份队列同时执行。以下示例沿用创建备份时的终端。

```sh
new_home="$(realpath "$HOME/.local/share/harnessgrad")/customization-restored"
node customization/src/backup.ts restore "$snapshot" "$new_home" --mode snapshot
```

`restore` 支持 `--mode snapshot`（默认，历史时点快照）和 `--mode continuous`（连续迁移）：

- `snapshot` 模式保留原阶段和测量结果，将历史记录标为 `archived: true`，并清空 `pending_runs`。服务不会自动续跑、重试外部操作、召回归档材料或继承其为默认基线。有权用户可以查看报告、撤回材料、禁止发布或收紧外发许可。新委托明确要求复用时，服务重新核对许可和执行条件。
- `continuous` 模式用于确认无并行分叉的连续迁移，沿用已核实记录，但仍须另行核对外置项目库与配置。

恢复成功后，把服务和 CLI 的 `HG_CUSTOMIZATION_DIR` 指向恢复目录，核对外置组件库路径、答题底座、模型和其他配置。使用 systemd 时同步修改服务的环境文件。启动后用 `node customization/src/cli.ts list` 核对项目和记录，再抽查交付包与资料下载。只启动一份恢复目录。保留原数据目录以便切回，切换目录不会合并两份历史。

如果在封存后、写回运行记录前停机，快照会保留已封存的结果，供服务继续时核对。已发出但尚未确认结束的操作仍处于待核实状态。恢复目录不会重发操作，也不会撤销外部服务已经执行的动作。

## 范围与风险

- 包含 `customization.sqlite` 中的运行、选择和交付包，以及存在的 `knowledge.sqlite`、`library/library.sqlite`、`project-library/library.sqlite`、`sources/<运行编号>/<资料编号>/original` 和 `text.txt`。有 SQLite WAL 时，只在临时副本合并已提交页面。遇到回滚日志时会拒绝创建，请先让原服务完成恢复并正常停止。
- 独立定制任务的 [Pi 公开协作会话](planner.md) 保存在 `cooperation/<会话标识的 SHA-256>.sqlite`。这里保存主 Agent 和公开核查会话、待处理的问题和工具结果。恢复时与运行记录一起恢复，切勿作为交付物分享。
- 包含 `environments/<项目编号的 SHA-256>/journal.sqlite` 和同级 `objects/<证据的 SHA-256>`。这些文件可能包含私有操作记录、答卷和交付文件。创建时跳过尚未发布的 `objects/.tmp-*` 临时文件。外部服务、运行中的进程和临时工作区不在备份范围内。
- 仅覆盖数据目录内的默认存储位置。自定义的 `HG_CUSTOMIZATION_PROJECT_LIBRARY`、外置目录和已安装的底座需要单独保管。服务描述、主机配置与密钥文件、导入暂存、定制服务设置（`settings.json`）、Console 设置和实验运行目录不随包复制。
- 备份含用户提交的输入、答卷、评分依据、研究原件、方法以及可能执行的脚本。原始记录内已有的敏感内容会保留。请使用可信的加密存储。清单用于检测损坏，不能证明来源可信。仅恢复自己信任的快照。
- 目录使用 0700，文件使用 0600，研究原件和提取文本恢复为 0400。不要使用符号链接、硬链接、特殊文件或嵌套目标。请预留一份完整副本及 SQLite 操作所需的磁盘空间。
- 工具在目标的父目录内使用私有临时目录，完成检查后才一次性发布。遇到普通错误会清理临时目录。断电或强制结束可能留下以 `.hg-backup-` 开头的临时目录，这类目录不能视为成功的备份。
