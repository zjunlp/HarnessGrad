# 定制项目的离线备份与恢复

使用运行服务的同一 Linux 用户，在仓库根目录执行命令。需要 Node.js 26、已挂载的 `/proc`、`/usr/bin/python3` 的标准库和支持 `renameat2(RENAME_NOREPLACE)` 的本地文件系统。备份命令不依赖服务连接或模型凭据，也不会启动、停止服务或恢复任务执行。

## 创建与核对

1. 等待工作结束或主动暂停，正常停止服务。前台运行可按 Ctrl+C。使用[用户级 systemd 服务](CLI.md#单用户-systemd-部署)时执行 `systemctl --user stop harnessgrad-customization.service`。停止所有其他可能写入同一组件库的进程。
2. 确认 `HG_CUSTOMIZATION_DIR` 指向实际数据目录。默认值为 `~/.local/share/harnessgrad/customization`。本工具与服务对数据目录使用相同的 Linux 抽象套接字锁。服务或另一备份在同一网络命名空间内持有锁时，创建命令会退出。
3. 在数据目录以外选择已有的可信父目录，为每次备份使用新名称。以下命令使用默认数据目录。

```sh
snapshot="$HOME/hg-customization-$(date +%Y%m%d-%H%M%S)"
node customization/src/backup.ts create "$snapshot"
node customization/src/backup.ts verify "$snapshot"
```

备份目录包含 `data/` 和 `manifest.json`。请整体复制并保留私有权限。验证时会检查文件清单、大小、SHA-256、SQLite 完整性和运行记录中的研究材料引用。已有的研究文件摘要和大小也会核对。清单损坏、额外文件、缺失数据、链接或异常权限都会导致校验失败。校验成功退出码为 0，失败为 1。

创建、验证和恢复时，工具还会核对[任务环境](ENVIRONMENTS.md)的操作日志、封存证据、答卷回执和对照实验中的执行回执。即使文件齐全，回执指向另一项目、操作、会话或版本也会导致校验失败。遇到这类错误，请保留原目录，另选一份完整快照。不要拼接不同快照中的数据库和证据文件。旧版没有环境回执的记录会原样保留。

## 恢复到新目录

保持服务停止。选择已有父目录下尚不存在的目标，例如在上面的同一个终端执行以下命令。

```sh
new_home="$(realpath "$HOME/.local/share/harnessgrad")/customization-restored"
node customization/src/backup.ts restore "$snapshot" "$new_home"
```

恢复时自动核验内容，不会覆盖任何已有目录或文件。确认成功后再把启动环境的 `HG_CUSTOMIZATION_DIR` 改成新路径，核对外置组件库路径、答题底座、模型和其他配置。使用 systemd 时同步修改服务的环境文件。启动后用 `node customization/src/cli.ts list` 核对项目和记录，再抽查交付包与资料下载。暂停的工作需要[显式继续](RECOVERY.md)。若意外停机时快照里有未领取的[排队任务](QUEUE.md)，启动恢复后的服务会自动执行这些任务，可能产生费用。只启动一份恢复目录。保留原数据目录以便切回，切换目录不会合并两份历史。

如果在封存后、写回运行记录前停机，快照会保留已封存的结果，供服务继续时核对。已发出但尚未确认结束的操作仍处于待核实状态。恢复目录不会重发操作，也不会撤销外部服务已经执行的动作。

## 范围与风险

- 包含 `customization.sqlite` 中的运行、选择和交付包，以及存在的 `knowledge.sqlite`、`library/library.sqlite`、`project-library/library.sqlite`、`sources/<运行编号>/<资料编号>/original` 和 `text.txt`。有 SQLite WAL 时，只在临时副本合并已提交页面。遇到回滚日志时会拒绝创建，请先让原服务完成恢复并正常停止。
- 包含 `environments/<项目编号的 SHA-256>/journal.sqlite` 和同级 `objects/<证据的 SHA-256>`。这些文件可能包含私有操作记录、答卷和交付文件。创建时跳过尚未发布的 `objects/.tmp-*` 临时文件。外部服务、运行中的进程和临时工作区不在备份范围内。
- 仅覆盖数据目录内的默认存储位置。自定义的 `HG_CUSTOMIZATION_PROJECT_LIBRARY`、外置目录和已安装的底座需要单独保管。服务描述、主机配置与密钥文件、导入暂存、定制服务设置（`settings.json`）、Console 设置和旧版实验目录不随包复制。
- 备份含用户提交的输入、私有验收资料、答案、研究原件、方法以及可能执行的脚本。原始记录内已有的敏感内容会保留。请使用可信的加密存储。清单用于检测损坏，不能证明来源可信。仅恢复自己信任的快照。
- 目录使用 0700，文件使用 0600，研究原件和提取文本恢复为 0400。不要使用符号链接、硬链接、特殊文件或嵌套目标。请预留一份完整副本及 SQLite 操作所需的磁盘空间。
- 工具在目标的父目录内使用私有临时目录，完成检查后才一次性发布。遇到普通错误会清理临时目录。断电或强制结束可能留下以 `.hg-backup-` 开头的临时目录，这类目录不能视为成功的备份。
