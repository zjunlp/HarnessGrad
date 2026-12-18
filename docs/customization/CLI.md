# 用命令行管理定制项目

CLI 和 Console 使用同一服务、项目历史和交付包。命令只通过当前用户的 Unix 套接字访问 `/api/customization`。已运行 Console 时，可直接使用同一用户和同一 `HG_CUSTOMIZATION_DIR` 执行 CLI。客户端无需模型密钥。

**升级前先停服并做[离线备份](BACKUP.md)。** 新版首次打开运行库时会将其升级到[架构版本 8](RECOVERY.md#schema-upgrades)。[方法库](MEMORY.md)升级到版本 5 后，需重新指定共享项目，外部项目需重新试用脚本。需切回旧版时，在新目录恢复升级前的备份。

## 检查环境与启动

在仓库根目录按 [运行说明](README.md#run-locally) 安装 Linux 依赖，并为服务配置定制模型、答题模型、Pi SDK 和已安装的答题底座。使用 Node.js 26 或更新版本。

定制端需要单独安装的 Pi 1.10.0 npm SDK。答题底座可复用已安装的固定版，也可以通过 `harnessgrad harness install pi --runtime-only` 等命令安装。答题协议与定制端的 `HG_CUSTOMIZATION_PI_WIRE_API` 分开配置。

| 答题底座 | `--harness` | 默认流式协议 | 其他可选协议 |
|---|---|---|---|
| Codex | `codex` | `openai-responses` | 无 |
| Pi | `pi` | `openai-completions` | 无 |
| OpenCode | `opencode` | `openai-completions` | 无 |
| DeepSeek Harness | `deepseek-harness` | `openai-completions` | `openai-responses` |

可在服务环境中设置 `HG_CUSTOMIZATION_ACTOR_DEEPSEEK_HARNESS_WIRE_API=openai-responses`，或在定制设置中更改 DeepSeek Harness 的默认值。`status` 在有多个可选协议时列出全部选项，第一项为当前默认值。模型需支持所选协议、流式工具调用和所选思考强度。定制设置的模型测试会发出一次请求并检查返回的工具调用，不执行工具。测试可能计费。

使用自定义安装目录时，启动服务前将 `HG_HARNESS_INSTALL_ROOT` 设为安装时的 `--install-root`，命令打印的运行时目录在它的下层。迁移新版固定安装后，定制服务可直接探测兼容的原生程序。若还要用该版本做实验，请参阅[实验适配器准备和迁移](../getting-started.md#rebuild-an-experiment-adapter-offline)。

```sh
pnpm --dir customization install --frozen-lockfile --ignore-scripts
node customization/src/cli.ts doctor
node customization/src/main.ts --headless
```

`--headless` 只启动本地服务，不监听 TCP 端口。在另一个终端执行后续命令。需要浏览器时，按[本地运行指南](README.md#run-locally)启动 Console。每个数据目录只运行一个实例。

默认数据目录为 `~/.local/share/harnessgrad/customization`。自定义时在两个终端设置相同的绝对路径。数据目录和套接字所在目录使用权限 0700，服务写入的 `service.json` 使用 0600。CLI 会检查所有者、文件类型、目录权限和服务进程是否存在。不要把描述文件复制给其他用户。

服务运行时，`doctor` 读取服务报告的就绪状态。服务还没有生成描述文件时，它检查当前进程的配置并探测底座版本。预检不会向模型发请求，也无法确认上游凭据有效。启动、继续修改或恢复运行可能产生费用。

`doctor` 和 `status` 单独显示[浏览器任务](BROWSER.md)的环境检查结果，JSON 中对应 `browser.available`。检查只确认能找到驱动和可执行文件。可用性还取决于 Chromium 沙箱和系统依赖。缺少浏览器不会阻止其他任务。

## 选择任务环境

在启动服务前，将 `HG_CUSTOMIZATION_ENVIRONMENTS` 设为[组件注册表](ENVIRONMENTS.md)的绝对路径。用 `status --json` 查看 `environments` 中的公开名称和组件。创建项目时可以使用 `start --goal "项目目标" --trial "试用要求" --environment 任务环境ID`，也可以和 `--file-task` 组合。保留验收案例的环境由相应的 `fileTask.environment` 单独指定。配置和工具版本改变后，需要恢复原环境或新建运行。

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

也可以把上面的对象保存为仅自己可读的 UTF-8 文件，再用 `start --input request.json` 提交。完整字段见 [StartRequest](../../customization/contract.ts)，支持 `fileTask`、`additionalValidations`、`baselineId`、`reuseSkill`、`variant`、`omitSkill`、`pruneUnusedTools` 等。验收策略可选 `trial`、`specified`、`repair`、`independent`。

用 `status` 查看服务可用的底座和版本。可在 `start` 时指定 `--harness pi --version 1.10.0` 或 `--harness opencode --version 2.5.1`，也可以在 JSON 中添加 `"harness": "opencode", "harnessVersion": "2.5.1"`。请按实际列表替换版本号。试用、独立验收和交付复跑使用同一底座版本。以已有交付为对照时，底座和版本需与该交付一致。

`start` 和 `continue` 可指定 `--harness deepseek-harness --actor-wire-api openai-responses`，对应 JSON 字段为 `"harness": "deepseek-harness", "actorWireApi": "openai-responses"`。同底座继续时省略协议会沿用上个版本的协议。切换底座后使用新底座的默认协议。运行记录会保存实际协议，暂停恢复和组件对照保持原协议。服务不会在协议不兼容或请求失败时切换协议重试。

四个底座都可以使用[本地 Python stdio MCP 组件](LIBRARY.md#使用本地-mcp-服务)。若要在另一个底座上复用同一组件，请选用未限定 `runtime.harness` 的版本，按目标底座另开运行。`download` 取得的完整交付包只含该次运行所需的原生配置。请按[交付说明](DELIVERY.md#安装本地-mcp-服务)核对配置和项目权限。

简短的公开内容可直接使用 `--goal`、`--trial`、`--expected`、`--exact`、`--reference`、`--policy`。命令行参数可能进入 shell 历史和进程列表。私有材料请通过文件或标准输入提交。不要在任务中填写凭据。

`start` 和 `continue` 可用 `--scoring plan.json` 指定公开试用的评分方案。文件内容为下方示例中 `scoring` 的值。也可以在请求 JSON 中为试用、`validation` 和每条 `additionalValidations` 分别提供 `scoring`。每项都要有对应的 `trial` 或 `prompt`。采用评分方案时，外层 `expected` 可省略，不能再启用 `exact`。请求和方案文件各自支持用 `-` 读取标准输入，一次只能有一个使用标准输入。

`start` 和 `continue` 在提交前将 `operationId=UUID` 写入标准错误。连接中断后，使用同一份输入并加上 `--operation-id 原UUID` 重试。也可以在 JSON 中预先指定 `operationId`。相同操作编号和请求会取回首次创建的运行，内容不一致会收到 HTTP 409。不同任务请使用新的编号。

## 运行中提问或补充要求

把 `RUN` 设为运行编号。每条新消息使用新的 UUID，断线重发同一条消息时保留编号和原文。

```sh
op="$(node -p 'crypto.randomUUID()')"
node customization/src/cli.ts message "$RUN" '订单号必须保留开头的零。' --operation-id "$op"
node customization/src/cli.ts show "$RUN" --json
```

查看 `conversation.messages` 中的处理状态。询问进展时可在原版本查看回复。补充要求或回答澄清问题后，按 `conversation.nextRunId` 查看后续版本。如果旧预期可能与新要求冲突，先核对并编辑原任务、预期和验收案例。暂停期间发送消息不会唤醒运行。

运行编号对应一次工作，`conversation.revision` 对应一版用户要求。沿用同一要求重新运行或比较不同组件时，运行编号不同，需求版本号可以相同。用户未指定试用输入时，改需求后可重新构建案例。

## 查看评测计划

默认的独立验收模式下，主 Agent 安排公开试用，验收 Agent 另行安排独立检查。用 `show "$RUN" --json` 查看 `trialPlan` 和 `acceptance.casePlan`。计划尚未建立或旧记录没有计划时，对应字段可能缺失。独立检查未公开前，计划仅显示汇总进度。

每份计划的 `progress` 分开统计输入数和答题次数。

- `measured` 和 `planned` 按不同输入计数。一次请求含多条记录仍算一题，已测包括未通过的题。`remaining` 表示还缺几题。
- `plannedCalls` 估算答题次数。选中候选版时，配对对照 `paired` 每题两版各答一次，仅测选定版 `selected` 每题答一次。
- `plannedRepeats` 和 `measuredRepeats` 单列同一输入在选定版上的额外复测。复测计入调用量，不增加独立题数。

计划的 `items` 列出每组要检验的能力、目的、判定依据和输入数量。追加组的 `reason` 解释为何补测，计划的 `stopReason` 说明为何停止。完成计划仍需核对每项要求的结果。只测选定版无法判断相对改进。

需要调整范围或数量时，用 `message` 说明要求，例如“请增加颠倒两个标记顺序的用例，核对优先级”。变更生效后查看新运行。`--scoring` 用于确定每题怎样评分。计划的题量和分组由 Agent 根据要求安排。详见[评测计划](PROCESS.md#read-the-case-plans)。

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

用 `show "$RUN" --json` 查看结果。运行中的 `nextAction` 说明下一步由谁做什么。评测完成后，`assessment.fulfillment` 和 `assessment.baseline` 分别说明受测版本和起始版本是否达标。`assessment.comparison` 说明同题表现的变化。`decision` 给出[选版建议](DELIVERY.md#如何决定是否采用)，`assessment.next` 说明后续行动。

按当前状态选择命令。

- `events` 从已保存的最新快照开始，随后输出活动和阶段变化。Ctrl+C 只结束客户端跟踪。断线后可再次运行 `events`。创建、修改和恢复时可加 `--follow`。
- `pause` 保存进度，`resume` 使用相同编号恢复可继续的任务。若[交付失败](DELIVERY.md#交付失败后继续)且已保存完整验收结果，恢复时只重试交付。中断前未保存的调用可能再次计费。`stop` 终止这次运行。
- `continue` 用指定版本创建同一项目下的新运行。默认沿用需求、参考资料和公开试用条件。明确传入新试用输入时，需重新提供对应的期望答案和文件。新的迭代请使用新的验收案例。
- 对于 `waiting`，可用 `continue "$RUN" --answer "缺少信息时用 X"` 补充规则，或通过 `--input` 传入带有 `answer` 的 JSON。此时保留原来的独立验收设置。
- `select` 将已完成的交付版或保留原版的结果记为选用版本，列表中以星号标记。它不会修改本地项目文件。只有已生成交付包的版本可下载。目标文件必须不存在。
- 加 `--json` 获取结构化结果。事件流每行一份完整快照，可能包含私有案例和原始答案，请保护重定向文件。命令成功返回 0。请求失败、预检未就绪、跟踪到失败或取消时返回 1。

运行快照用 `hasScoring: true` 标记已有评分方案。评分脚本和检查样本留在服务端。`continue` 沿用公开试用且未指定新判据时，会请求沿用上次的方案。用 JSON 直接提交续作时，在相应试用或验收项内传 `reuseScoring: true`，并保持输入、文件和期望答案与父版本一致。要换方案，请改传新的 `scoring`。消融对照自动沿用原评分条件。

## 手动复评公开案例

先用 `show "$RUN" --json` 查看 `comparisons`。仅可复评 `ready` 或 `unchanged` 运行中 `kind` 为 `development` 的案例。编号从完整列表的第 1 项算起。以下示例沿用上面的分流任务。

```sh
op="$(node -p 'crypto.randomUUID()')"
node customization/src/cli.ts regrade "$RUN" --operation-id "$op" --input - --json <<'JSON'
{
  "comparison": 1,
  "reason": "核对订单号前导零和分流码之间的空格",
  "scoring": {
    "criteria": [
      { "id": "line", "kind": "text", "requirement": "保留前导零并用单空格分隔", "expected": "001 P" }
    ],
    "tests": [
      { "name": "保留前导零", "output": "001 P", "expected": { "line": "pass" } },
      { "name": "缺少前导零", "output": "1 P", "expected": { "line": "fail" } }
    ]
  }
}
JSON
```

同一 JSON 可提交给 `POST /api/customization/runs/{id}/regrade`。服务只对保存的答卷应用新方案，不重新调用答题底座。模型判据使用当前定制模型，可能计费。成功后返回复评后的对照副本和本次 `manualRegrade`。用 `show "$RUN" --json` 或 `GET /api/customization/runs/{id}` 查看 `manualRegrades` 历史。原分数、验收结论、选用状态和交付包均保持不变。连接中断后用 `node customization/src/cli.ts regrade "$RUN" --operation-id "$op" --json` 查询。用同一编号和相同输入重发能取回成功报告。进行中、已失败或结果不明的操作不会按原编号重新派发。换用新编号可能再次计费。详细行为见[复评与恢复](RECOVERY.md#manual-regrades)。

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
