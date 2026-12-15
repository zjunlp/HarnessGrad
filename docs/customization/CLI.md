# 用命令行管理定制项目

CLI 和 Console 使用同一服务、项目历史和交付包。命令只通过当前用户的 Unix 套接字访问 `/api/customization`。已运行 Console 时，可直接使用同一用户和同一 `HG_CUSTOMIZATION_DIR` 执行 CLI。客户端无需模型密钥。

## 检查环境与启动

在仓库根目录按 [运行说明](README.md#run-locally) 安装 Linux 依赖，并为服务配置定制模型、答题模型、Pi SDK 和已安装的答题底座。使用 Node.js 26 或更新版本。

```sh
pnpm --dir customization install --frozen-lockfile --ignore-scripts
node customization/src/cli.ts doctor
node customization/src/main.ts --headless
```

`--headless` 只启动本地服务，不监听 TCP 端口。在另一个终端执行后续命令。需要浏览器时，按[本地运行指南](README.md#run-locally)启动 Console。每个数据目录只运行一个实例。

默认数据目录为 `~/.local/share/harnessgrad/customization`。自定义时在两个终端设置相同的绝对路径。数据目录和套接字所在目录使用权限 0700，服务写入的 `service.json` 使用 0600。CLI 会检查所有者、文件类型、目录权限和服务进程是否存在。不要把描述文件复制给其他用户。

服务运行时，`doctor` 读取服务报告的就绪状态。服务还没有生成描述文件时，它检查当前进程的配置并探测底座版本。预检不会向模型发请求，也无法确认上游凭据有效。启动、继续修改或恢复运行可能产生费用。

## 创建项目与跟踪

```sh
node customization/src/cli.ts status
node customization/src/cli.ts start --input - --follow <<'JSON'
{
  "goal": "按订单类型分流，补寄用 R，自取用 P，其余用 X。每行输出订单号和代码，用一个空格分隔。",
  "trial": "001 自取",
  "expected": "001 P",
  "exact": true,
  "policy": "specified",
  "validation": { "prompt": "002 补寄", "expected": "002 R", "exact": true }
}
JSON
```

也可以把上面的对象保存为仅自己可读的 UTF-8 文件，再用 `start --input request.json` 提交。完整字段见 [StartRequest](../../customization/contract.ts)，支持 `fileTask`、`additionalValidations`、`baselineId`、`reuseSkill`、`variant`、`omitSkill`、`pruneUnusedTools` 等。验收策略可选 `trial`、`specified`、`repair`、`independent`。用 `status` 查看本机底座版本，再通过 `--harness pi --version 1.10.0` 或 JSON 的 `harness` 和 `harnessVersion` 指定已安装的版本。

简短的公开内容可直接使用 `--goal`、`--trial`、`--expected`、`--exact`、`--reference`、`--policy`。命令行参数可能进入 shell 历史和进程列表。私有材料请通过文件或标准输入提交。不要在任务中填写凭据。

`start` 和 `continue` 在提交前将 `operationId=UUID` 写入标准错误。连接中断后，使用同一份输入并加上 `--operation-id 原UUID` 重试。也可以在 JSON 中预先指定 `operationId`。相同操作编号和请求会取回首次创建的运行，内容不一致会收到 HTTP 409。不同任务请使用新的编号。

## 管理已有版本

以下命令中的 `RUN` 是运行编号，`PROJECT` 是项目编号。通过 `list --json` 查看两者。

```sh
node customization/src/cli.ts list
node customization/src/cli.ts list --project "$PROJECT"
node customization/src/cli.ts show "$RUN" --json
node customization/src/cli.ts events "$RUN"
node customization/src/cli.ts pause "$RUN"
node customization/src/cli.ts resume "$RUN" --follow
node customization/src/cli.ts stop "$RUN"
node customization/src/cli.ts continue "$RUN" --trial "003 补寄" --expected "003 R" --exact
node customization/src/cli.ts select "$RUN"
node customization/src/cli.ts download "$RUN" ./plugin.zip
```

按当前状态选择命令。

- `events` 从已保存的最新快照开始，随后输出活动和阶段变化。Ctrl+C 只结束客户端跟踪。断线后可再次运行 `events`。创建、修改和恢复时可加 `--follow`。
- `pause` 保存进度，`resume` 使用相同编号恢复可继续的任务。中断前未保存的调用可能再次计费。`stop` 终止这次运行。
- `continue` 用指定版本创建同一项目下的新运行。默认沿用需求、参考资料和公开试用条件。明确传入新试用输入时，需重新提供对应的期望答案和文件。新的迭代请使用新的验收案例。
- 对于 `waiting`，可用 `continue "$RUN" --answer "缺少信息时用 X"` 补充规则，或通过 `--input` 传入带有 `answer` 的 JSON。此时保留原来的独立验收设置。
- `select` 将已完成的交付版或保留原版的结果记为选用版本，列表中以星号标记。它不会修改本地项目文件。只有已生成交付包的版本可下载。目标文件必须不存在。
- 加 `--json` 获取结构化结果。事件流每行一份完整快照，可能包含私有案例和原始答案，请保护重定向文件。命令成功返回 0。请求失败、预检未就绪、跟踪到失败或取消时返回 1。

## 单用户 systemd 部署

创建权限为 0600 的 `~/.config/harnessgrad/customization.env`，按[服务配置说明](README.md#run-locally)填写环境变量，每行使用 `KEY=value`。路径填写绝对路径，密钥只写入该文件。下面示例使用默认数据目录，仓库放在 `~/src/HarnessGrad`。按实际位置修改仓库和 Node 可执行文件的路径。

将以下内容保存为 `~/.config/systemd/user/harnessgrad-customization.service`。

```ini
[Unit]
Description=HarnessGrad customization service

[Service]
WorkingDirectory=%h/src/HarnessGrad
EnvironmentFile=%h/.config/harnessgrad/customization.env
Environment=TMPDIR=%t
ExecStart=/opt/node-v26/bin/node customization/src/main.ts --headless
UMask=0077
Restart=on-failure
KillMode=mixed

[Install]
WantedBy=default.target
```

`%t` 使用当前用户的运行时目录，CLI 可直接访问其中的私有套接字。先确认没有其他服务占用相同数据目录，再执行以下命令。

```sh
systemctl --user daemon-reload
systemctl --user enable --now harnessgrad-customization.service
systemctl --user status harnessgrad-customization.service
node customization/src/cli.ts doctor
```

使用 `journalctl --user -u harnessgrad-customization.service` 排查启动问题。用 `systemctl --user stop harnessgrad-customization.service` 停止服务。用户服务的可用时间由该主机的登录会话策略决定。服务重启后，查看 `list` 并对已暂停的运行显式执行 `resume`。异常退出时尚未领取的[排队任务](QUEUE.md)会自动继续，可能调用模型并计费。用 [组件对照](CONTRASTS.md) 在相同案例上试验其他组合。实际安装和卸载使用[部署命令](DELIVERY.md)。
