# 用命令行管理定制项目

CLI 和 Console 共用定制服务、项目历史和交付包。CLI 通过当前用户的 Unix 套接字访问 `/api/customization`，连接服务无需模型密钥。

服务和 CLI 默认使用 `~/.local/share/harnessgrad/customization-v2`。服务启动时会创建缺失的目录，重启时可继续使用原目录。如需自定义路径，请为两者设置相同的 `HG_CUSTOMIZATION_DIR`。服务打开数据库时会核对[格式版本](recovery.md#database-formats)，CLI 连接 `service.json` 时也会核对服务端数据格式版本，目录中可以保留匹配格式的已有项目和设置。

## 检查环境与启动

在仓库根目录按 [运行说明](README.md#run-locally) 安装 Linux 依赖，并为服务配置定制模型、答题模型、Pi SDK 和已安装的答题底座。使用 Node.js 26 或更新版本。

定制端需要单独安装的 Pi 1.12.0 npm SDK。答题底座可复用已安装的固定版，也可以通过 `harnessgrad harness install pi --runtime-only` 等命令安装。答题协议与定制端的 `HG_CUSTOMIZATION_PI_WIRE_API` 分开配置。

| 答题底座 | `--harness` | 默认流式协议 | 其他可选协议 |
|---|---|---|---|
| Codex | `codex` | `openai-responses` | 无 |
| Pi | `pi` | `openai-completions` | 无 |
| OpenCode | `opencode` | `openai-completions` | 无 |
| DeepSeek Harness | `deepseek-harness` | `openai-completions` | `openai-responses` |

可在服务环境中设置 `HG_CUSTOMIZATION_ACTOR_DEEPSEEK_HARNESS_WIRE_API=openai-responses`，或在定制设置中更改 DeepSeek Harness 的默认值。`status` 在有多个可选协议时列出全部选项，第一项为当前默认值。模型需支持所选协议、流式工具调用和所选思考强度。定制设置的模型测试会发出一次请求并检查返回的工具调用，不执行工具。测试可能计费。

使用自定义安装目录时，启动服务前将 `HG_HARNESS_INSTALL_ROOT` 设为安装时的 `--install-root`，命令打印的运行时目录在它的下层。定制服务可直接探测兼容的原生程序。若还要用该版本做实验，请参阅[实验适配器准备和迁移](../getting-started.md#rebuild-an-experiment-adapter-offline)。

```sh
pnpm --dir customization install --frozen-lockfile --ignore-scripts
node customization/src/cli.ts doctor
node customization/src/main.ts --headless
```

`--headless` 只启动本地服务，不监听 TCP 端口。在另一个终端执行后续命令。需要浏览器时，按[本地运行指南](README.md#run-locally)启动 Console。每个数据目录只运行一个实例。

数据目录和套接字所在目录使用权限 0700，服务写入的 `service.json` 使用 0600。CLI 会检查所有者、文件类型、目录权限和服务进程是否存在。不要把描述文件复制给其他用户。

服务运行时，`doctor` 读取服务报告的就绪状态。服务还没有生成描述文件时，它检查当前进程的配置并探测底座版本。预检不会向模型发请求，也无法确认上游凭据有效。启动、继续修改或恢复运行可能产生费用。

`doctor` 和 `status` 单独显示[浏览器任务](browser.md)的环境检查结果，JSON 中对应 `browser.available`。检查只确认能找到驱动和可执行文件。可用性还取决于 Chromium 沙箱和系统依赖。缺少浏览器不会阻止其他任务。

## 选择任务环境

在启动服务前，将 `HG_CUSTOMIZATION_ENVIRONMENTS` 设为[组件注册表](environments.md)的绝对路径。用 `status --json` 查看 `environments` 中的公开名称和组件。创建项目时可以使用 `start --goal "项目目标" --trial "试用要求" --environment 任务环境ID`，也可以和 `--file-task` 组合。补充案例可在各自的 `fileTask.environment` 中指定环境。配置和工具版本改变后，需要恢复原环境或新建运行。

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
  "materialGroups": [{
    "purpose": "development",
    "label": "补寄订单",
    "mandatory": true,
    "cases": [{ "prompt": "002 补寄", "expected": "002 R", "exact": true }]
  }]
}
JSON
```

也可以把上面的对象保存为仅自己可读的 UTF-8 文件，再用 `start --input request.json` 提交。完整字段见 [StartRequest](../../customization/contract.ts)，支持 `fileTask`、`materialGroups`、`deliveryReview`、`research`、`goalAllowOutboundSearch`、`outboundPolicy`、`baselineId`、`reuseSkill`、`variant`、`omitSkill`、`pruneUnusedTools` 等。验收策略可选 `trial`、`specified`、`repair`、`independent`。

技术验装默认不要求业务作答。可在 `start` 或 `continue` 的 JSON 输入中填 `installationTrials`，也可用 `--installation-trials 文件` 提交 UTF-8 JSON 数组。传 `[{"samples":2}]` 要求主试用在安装后作答两次，传 `[]` 禁止装后额外作答。省略时主 Agent 可为核实装后效果选择公开案例。详见[实测范围、来源与限制](delivery.md#如何判断交付检查结果)。

补充案例放在 `materialGroups` 中，每组指定 `"purpose": "development"`。主 Agent 和验收 Agent 按授权阅读、讨论和实测。提交后查看 `materialReceipt`，核对各组获准的接收方。

整组 `allowOutboundSearch: true` 也会授权将预期答案、参考输出和判据用于检索。若只授权目标，请使用 `--clue goal` 或 JSON `goalAllowOutboundSearch`。

通过 `POST /api/customization/runs` 提交时，新建填写 `goal`，续作用 `parentId` 引用已有目标，省略未改字段。新增组可省略编号。再次编辑时使用返回的组和案例编号，提交同组的 `cases` 替换该组，传 `cases: []` 清空。清空后退出自动回归，查看历史仍按授权处理。显式沿用判据需匹配组、用途、输入和期望结果。

`--policy` 是委托快捷选项。可单独指定以下约定，在 JSON 中也可直接填写对应字段。

- `--recommendation-request none|optional|required` 对应 `recommendationRequest`，分别表示不要求建议、可给建议和要求给建议。独立复核由 `--delivery-review` 单独委托。
- `--trial-mode observe|grade` 对应 `trialMode`。观察只保留作答，计分需要判据。`--trial-side selected|original|candidate|both` 对应 `trialSide`，选择受测版、起始版、候选版或两版。`--trial-repeats 2` 对应 `trialRepeats: 2`，表示首答后再作答两次。
- 主试用由 `trialId` 标识，`trialMandatory` 控制是否必测。补充案例可逐题填写 `mode`、`side`、`repeats`，单题 `mandatory` 可覆盖所在组的默认值。主动续作时请明确列出还要使用的可选组。
- `--repair-target-case-id` 对应 `repairTargetCaseId`，指定主试用或补充案例中需要修复的故障。核实修复需要该题两版同测。续办同一修复任务时，省略或重复指定 `--policy repair` 均沿用原故障。换题或移除原故障后，需明确指定新的故障案例或换用其他委托方式。

### 联网研究

新建和续作都可选择关闭联网研究、仅用选定线索或一次选中列明的全部研发内容。只关闭检索仍允许已获准的远程模型和依赖下载。全面禁网使用 `--no-network`。公开查询可含原文，上传整个文件需要另行授权。

```sh
node customization/src/cli.ts start --input request.json --research off
node customization/src/cli.ts start --input request.json --research selected --clue trial --clue input:guide.txt
node customization/src/cli.ts start --input request.json --research all
node customization/src/cli.ts continue "$RUN" --research selected --clue reference
```

`--clue` 可重复。可选 `goal`、`dailyRequest`、`reference`、`trial`、`expected`、`scoring`、`service`、`input:路径` 和 `output:路径`。单独提交的案例和文本选段可用文件里的 [`materialGroups[].searchInputs`](research.md#network-and-data-boundaries) 指定。续作省略研究选项和未改字段时保留仍有效的原件许可。重新提交的材料须重新选择。显式 `selected` 会替换原选择。

用 `show "$RUN"` 或 HTTP 返回的 `researchScope` 核对可用线索、渠道和限制。会话读过内部内容后，独立研究会话只能从获准原件取得线索。检索、下载及模型请求可能产生费用。已发出的请求无法撤回。

### 选择对照和委托独立复核

只答复或确认原设置时沿用原对照。主动续作省略 `baselineId` 时解析项目当前选用，传 `null` 明确使用裸底座，传运行编号指定版本。对照选择不改变项目选用。

主 Agent 可在研发中按需通过 `request_review` 咨询验收 Agent。需要对最终版本另做独立复核时，请传 `--delivery-review`（JSON 为 `"deliveryReview": true`）。验收 Agent 在独立会话中核对已有答卷，按需补测，直接把意见和未决问题交给用户。复核不会自动触发返工。

- 普通研发中，选版建议由主 Agent 答复。无法判断时可明确说明不选版及原因。
- 固定整包复测（`reuseSkill: true`）没有主 Agent。显式要求建议（`recommendationRequest: "required"`）时须同时委托独立复核，由验收 Agent 给出建议或说明为何暂缓。可选建议不会自动增开会话。新建固定复测时，父版本的 `required` 不会自动沿用。
- 组件对照（`variant` 或一键移除 `omitSkill`）沿用约定范围。不能同时委托独立复核或要求必须给出建议。

用 `show` 查看生效的材料用途回执（`materialReceipt`）、联网与外发策略，以及旧版独立意见的适用范围（`priorDeliveryReview`）。

用 `status` 查看服务可用的底座和版本。可在 `start` 时指定 `--harness pi --version 1.12.0` 或 `--harness opencode --version 2.6.7`，也可以在 JSON 中添加 `"harness": "opencode", "harnessVersion": "2.6.7"`。请按实际列表替换版本号。试用、独立验收和交付复跑使用同一底座版本。以已有交付为对照时，底座和版本需与该交付一致。

`start` 和 `continue` 可指定 `--harness deepseek-harness --actor-wire-api openai-responses`，对应 JSON 字段为 `"harness": "deepseek-harness", "actorWireApi": "openai-responses"`。同底座继续时省略协议会沿用上个版本的协议。切换底座后使用新底座的默认协议。运行记录会保存实际协议，暂停恢复和组件对照保持原协议。服务不会在协议不兼容或请求失败时切换协议重试。

四个底座都可以使用[本地 Python stdio MCP 组件](library.md#使用本地-mcp-服务)。若要在另一个底座上复用同一组件，请选用未限定 `runtime.harness` 的版本，按目标底座另开运行。`download` 取得的完整交付包只含该次运行所需的原生配置。请按[交付说明](delivery.md#安装本地-mcp-服务)核对配置和项目权限。

如果实际使用时只给底座一句固定指令，用 `--daily-request` 或 JSON 字段 `dailyRequest` 保留日常原话。较详细的试用案例继续填在 `trial` 中。只有按日常原话执行的案例才会记入相应场景，具体结果见[日常请求和证据](process.md#everyday-requests-and-evidence)。继续项目时默认沿用用户填过的原话，可以传入新值。

简短的公开内容可直接使用 `--goal`、`--trial`、`--expected`、`--exact`、`--reference`、`--policy`、`--delivery-review`、`--goal-allow-outbound-search on|off`。命令行参数可能进入 shell 历史和进程列表。私有材料请通过文件或标准输入提交。不要在任务中填写凭据。

用 `--scoring plan.json` 指定公开试用的[评分方案](scoring.md#choose-how-to-grade)。直接把方案对象写入文件，最外层包含 `criteria`，可选填 `tests`。也可在请求 JSON 中为主试用和 `materialGroups[].cases[]` 中的各条案例分别提供 `scoring`。每项都要有对应的 `trial` 或 `prompt`。同一案例的非空顶层 `expected` 与 `scoring` 互斥。前者只核对答复正文，`--exact` 只对该正文生效。用自定义评分时把预期写进各判项。请求和方案文件均支持用 `-` 读取标准输入，一次只能有一个使用标准输入。

用 `--file-task task.json` 或 `fileTask` 指定[文件任务](file-tasks.md#combining-files-and-replies)。有交付文件又要核对正文时，显式选择 `reply` 为 `required` 或 `optional`。可选正文缺席时，正文判项不适用。文件用 `outputs` 提供参考，用 `evaluators` 指定比较器，或在评分判项中用 `path` 指明文件。`outputs: {}` 表示没有参考，`{"run.log":""}` 则提供了一个空文件。只要求交齐文件时，可用 `{"deliverables":["run.log"],"presenceOnly":["run.log"]}`。只列交付路径不足以发起指定核对。

`start` 和 `continue` 在提交前将 `operationId=UUID` 写入标准错误。连接中断后，使用同一份输入并加上 `--operation-id 原UUID` 重试。也可以在 JSON 中预先指定 `operationId`。相同操作编号和请求会取回首次创建的运行，内容不一致会收到 HTTP 409。不同任务请使用新的编号。

## 运行中提问或补充要求

把 `RUN` 设为运行编号。每条新消息使用新的 UUID，断线重发同一条消息时保留编号和原文。

```sh
op="$(node -p 'crypto.randomUUID()')"
node customization/src/cli.ts message "$RUN" '订单号必须保留开头的零。' --operation-id "$op"
node customization/src/cli.ts message "$RUN" '可参考公开行业标准 RFC 3339。' --allow-outbound-search
node customization/src/cli.ts message "$RUN" '仅补充背景：本周先看 A 类订单。' --background
node customization/src/cli.ts show "$RUN" --json
```

- 主 Agent 按序接收消息，可合并说明多条背景的影响。服务分别记录送达和处理情况。仍有有效来信待处理时，系统会阻止持久外部写入和正常锁版。
- 等待澄清时，普通消息不会恢复运行。用 `continue "$RUN" --answer '答复'` 回答当前问题。HTTP 答复须同时提供 `resolvesClarification: true` 和当前 `questionId`。
- 如问题涉及[联网查包](scripts.md#dependency-scope-and-probes)，用 `show "$RUN" --json` 核对 `questionId` 及 `packageLookup` 中的用途、完整依赖声明和接收站点。同意时用 `continue "$RUN" --answer '同意查包' --allow-package-lookup "$QUESTION_ID"`，将 `$QUESTION_ID` 设为所核对的问题编号。仅发送文字答复视为拒绝。HTTP 答复须额外传 `allowPackageLookup: true` 才表示同意。授权涵盖解析所需的间接依赖，仅对这次委托、相同用途、声明和站点有效。答复消息的 `packageLookup.allowed` 记录选择。撤回答复后，后续请求不能再使用该授权。拒绝后仍可使用本地资源。
- 主 Agent 通过 `request_revision` 提出正式变更后，用户可直接用 `continue "$RUN" --expected '新期望'` 等选项提交修订并创建关联运行。沿用现有输入和判据时加 `--confirm-criteria`。聊天内容与正式目标分开保留。
- 用 `withdraw-message "$RUN" "$op"` 撤回指定消息。撤回会停止后续使用，已发出的请求可能已经送达。
- `--allow-outbound-search`（HTTP `allowOutboundSearch: true`）将本条消息明确选作可联网研究线索，供独立干净检索会话使用，不会连带开放其他消息或附件。
- `--background`（HTTP `resolvesClarification: false`）在主 Agent 等待澄清时保存背景说明或进度询问。主 Agent 收到澄清答复并恢复后，按顺序取得待处理的消息。重试时保持编号、原文、用途和联网授权一致。同号更改授权或答复用途会返回 HTTP 409。需要收紧联网权限时用 `restrict-outbound`。
- 查看 `conversation.messages` 中的处理状态。暂停期间发送消息不会唤醒运行。主 Agent 锁定本版对象进入评估/复核/打包前（以及固定复用/组件对照在提交时），服务会固定本版消息截止序号（`conversation.closingCutoffSequence`）；截止后到达的消息记为 `afterClosingCutoff: true`，保存为后续请求且不取消本版运行。

运行编号对应一次工作，`conversation.revision` 对应一版用户要求。沿用同一要求重新运行或比较不同组件时，运行编号不同，需求版本号可以相同。用户未指定试用输入时，改需求后可重新构建案例。

## 核对委托进度

运行 `node customization/src/cli.ts show "$RUN" --json`，对照原话查看 `interpretation` 与 `commissionProgress`。主 Agent 可按需记录要求、数量与效率口径，修正理由与先前解释一并保留。没有解释时仍可查看用户指定任务与已有答卷。

- `evidenceReport.commissioned` 列出用户指定的任务、版本、观察或判分要求、首答和额外复答。按任务编号核对。同一句题面可用于不同任务。
- 数量要求按约定的范围、版本与单位计数。复答不增加不同输入数。尚未定版时，`pendingSelection` 表示要等选定版本才能核对。明确要求测试候选或两版都有答卷时，若已有候选，按 `byCandidate` 标记到 `commissionProgress.candidates` 查看各版的实测和缺口。不同候选的答卷不能拼成一组。
- 例如，两题各测两版，每版每题额外复答一次，共需八次作答。若一题仅观察，另一题判分，就有四次需要判分。作答完成后仍要核对实际失败与未判明项。

需要补充说明时用 `message`。正式改变用户指定的判据则另行确认委托。原卷可由 Agent 追加评价，保留原判，不增加作答次数。详见[核对委托](process.md#check-the-commission)。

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
node customization/src/cli.ts select "$RUN" --expected-selection none --expected-review "$REVIEW"
node customization/src/cli.ts download "$RUN" ./plugin.zip --format lightweight
node customization/src/cli.ts download "$RUN" ./report.json --format report
node customization/src/cli.ts restrict-outbound --research off
node customization/src/cli.ts restrict-outbound "$RUN" --no-network
node customization/src/cli.ts restrict-outbound "$RUN" --remote-model off
node customization/src/cli.ts revoke-material "$RUN" --group development-inputs --reason "撤回内部资料授权"
node customization/src/cli.ts block-publish "$RUN" --reason "暂缓对外发布"
node customization/src/cli.ts add-opinion "$RUN" --audience shared --basis "空列表输入时漏掉表头，请核对示例 2。"
```

- `download` 支持 `--format lightweight|environment|standalone|report`。服务端在响应头返回 `X-HarnessGrad-SHA256`、`X-HarnessGrad-Delivery-Format`、`X-HarnessGrad-Scope`、`X-HarnessGrad-View-Source`、`X-HarnessGrad-View-Seq` 和 `X-HarnessGrad-Auth-Generation`。下载 ZIP 时 CLI 流式计算 SHA-256 并强制核对 `X-HarnessGrad-SHA256`，摘要不符或缺失时放弃写入，同时展示当前适用范围、操作许可摘要与已知限制（`X-HarnessGrad-Scope`）。`--format report` 为只读 JSON 交付报告，适用于全部已完成的 `ready` 和 `unchanged` 运行（含裸底座、无包、历史快照归档和 `publicationBlocked`）。
- 先用 `show "$RUN"` 查看选用目标、原选用、各方建议与限制。运行 `select "$RUN"` 时，如有与目标相关的建议或风险提示，或原选用将被覆盖，请核对后将选用摘要传给 `--expected-review`。可另用 `--expected-selection <原选用编号|none>` 和 `--expected-sha256 <包摘要>` 指定上次看到的版本与归档。
- 读取后到提交前若发生选用冲突，CLI 显示服务返回的原因。服务提供最新核对内容时，CLI 标出可比较的变化项，并列出当前可见的详情和确认摘要。请重新核对后再提交，CLI 不会自动重试。
- `restrict-outbound`、`withdraw-message`、`revoke-material`、`block-publish` 在运行时也可使用。单独关闭联网研究后，其他获准工作仍可继续。扩大许可须显式加 `--allow-widen`。撤回材料会阻止后续依赖它的读取、执行和外发。若受影响的运行暂停，恢复前请核对原件许可和已派发的请求。
- `block-publish` 阻止 ZIP 导出（`selfDownload`）和项目或公开发布（`shareProject`、`releasePublic`）。隔离试用与工作台（`isolatedUse`）、项目选用（`selectForProject`）和只读报告（`reportDownload`）各自核对许可。`revoke-material` 与 `block-publish` 省略 `--reason` 时使用服务端默认说明。缺少必要参数（如 `outboundPolicy` 或 `groupId`）返回 HTTP 400。
- `restrict-outbound`、`withdraw-message`、`revoke-material`、`block-publish` 是直接控制，运行时也可使用。外发许可默认只能收紧，扩大授权须显式加 `--allow-widen`。`block-publish` 阻止 ZIP 导出（`selfDownload`）和项目或公开发布（`shareProject`、`releasePublic`）。隔离试用与工作台（`isolatedUse`）、项目选用（`selectForProject`）和只读报告（`reportDownload`）各自核对许可。`revoke-material` 与 `block-publish` 省略 `--reason` 时使用服务端默认说明。缺少必要参数（如 `outboundPolicy` 或 `groupId`）返回 HTTP 400。`revoke-material` 与 `block-publish` 省略 `--reason` 时使用服务端默认说明。缺少必要参数（如 `outboundPolicy` 或 `groupId`）返回 HTTP 400。
- `add-opinion` 登记你本人的更正、补充或反驳。请用 `--basis` 写明依据。对应接口为 `POST /api/customization/runs/:id/opinions`。服务按实际入口署名为 `user`，拒绝代主 Agent、验收 Agent 或服务署名。CLI 打印操作编号，重试时原样传入 `--operation-id <UUID>` 或 HTTP `operationId`。相同内容返回已登记的意见，同一编号改写内容会收到 HTTP 409。
  - 用 `--evidence-refs '[{"comparison":1,"side":"candidate","criterion":"terms"}]'` 引用候选版首答的术语判项。省略 `criterion` 表示整份答卷，加上 `"repeat":1` 指第一次复答。服务端核对 `evidenceRefs` 中的答卷、实际执行和判分版本，另核对 HTTP `originalRefs` 指向的原件是否存在。
  - 用 `--evidence-refs '[{"executionId":"实际执行编号"}]'` 引用诊断试答或装后实测的答卷。诊断试答的编号见 `publicObservations[].executionIds`，装后实测的编号见 `delivery.trialLinks[].reinstallExecutionId`。引用仅观察的答卷不会追加评分。
  - 可用 `--condition` 说明适用条件，`--target candidate|baseline|comparison|run` 指定评论对象。引用特定候选时用 `--candidate` 指定本次实际存在的编号。
  - 用 `--supersedes <原意见编号>` 更正自己在同一可见范围内的当前意见。用 `--rebuts <目标意见编号>` 明确提出反驳。两种操作都保留原文。
  - 手动意见默认仅本人可见（`--audience private`）。用 `--audience shared` 明确允许研发和交付报告使用这条意见。更正共享意见时也要指定 `--audience shared`。
- 普通 `continue` 仅在项目当前选用与当前底座、版本和权限均兼容、且非历史快照归档时自动作为默认对照；当项目已有非裸底座选用但当前不可用或不兼容时，服务返回 HTTP 409 提示用户处理，不会静默回退为裸底座（需要无组件对照请显式传 `--baseline bare` 或 `"baselineId": null`）。来自历史快照归档的已完成交付仍可通过 `--baseline` 显式指定并按当前许可核实后复用。
- 锁定目标进入评估/复核/打包前（及固定复用/组件对照在提交时），服务固定本版普通消息截止序号（`conversation.closingCutoffSequence`），之后发送的普通消息保存为后续请求且明示未计入本版；直接控制与已核实反证不受截止限制。

用 `show "$RUN"` 查看结果，或用 `show "$RUN" --json` 读取与 HTTP 详情相同的字段。可用 `nextAction` 核对后续行动及负责人。

- `assessment.fulfillment` 和 `assessment.baseline` 分别核对受测版与起始版的指定和登记检查。没有约定检查时为 `notAssessed`，即使探索试验全部通过也不能据此判定整个需求已满足。查看 `evidenceReport.items[].scope` 可区分用户指定必检、已登记检查和探索试验，缺项见 `evidenceReport.gaps`。
- `assessment.observations` 分版本统计首次按既定判据计分的作答和复答，`assessment.comparison` 说明同题表现的变化。更早的未计分尝试和后续补判见 `diagnosticObservations`。用执行编号核对同一版本同一输入的 `firstAttempt`、`firstScored` 与事后补判 `postHoc`。`postHocAssessments` 按原执行记录补判结果和判据。补判可揭示反例，不计入正式成绩。
- `evidenceReport.commissioned` 按委托逐题列出必测范围、计分方式、两侧首答状态、复答次数和缺测项。待澄清的问题见 `question`。
- `opinions` 保留主 Agent、验收 Agent 和用户的署名意见、适用条件、引用和相关反例。下载的 JSON 报告用 `recommendationAuthor` 区分受托的主 Agent（`planner`）和验收 Agent（`reviewer`）。未委托建议或没有受托人时省略该字段。按引用核对同题后续失败及条件变化。独立复核另看 `deliveryReview` 和 `acceptance.field.report`。意见不会改变判分、授权或项目选用。
- `delivery.status` 说明技术验装状态。逐入口的 `permissions`、`invocation`、`tool` 分别记录权限或终端隔离、装后调用和独立输出核对。装后业务见 `delivery.report.task`。若需另行补充入口样例，可发起[重新交付](delivery.md#重新交付)。本人下载、隔离试用、项目选用和扩大分享各查 `operationPermissions` 中的对应许可。

按当前状态选择命令。

- `events` 从已保存的最新快照开始，随后输出带事务序号（`seq`）的活动和阶段变化；SSE 帧带 `id: <viewSeq>` 并支持 `Last-Event-ID` 断线重连（每次连接先返回最新权威快照），按来源维护单调递增的 `(authGeneration, sequence)` 视图下界，遇到 `auth_changed` 或 `viewMeta.source` 切换时自动重新拉取完整权威快照并丢弃过期旧帧。Ctrl+C 只结束客户端跟踪。断线后可再次运行 `events`。创建、修改和恢复时可加 `--follow`。
- `pause` 保存进度并递增 `execution_epoch` 隔离过期工作协程，`resume` 使用相同编号恢复可继续的任务。若[交付失败](delivery.md#交付失败后继续)且已保存完整验收结果，恢复时只重试交付。中断前未保存的调用可能再次计费。`stop` 终止这次运行。来自历史时点快照归档的运行（`archived: true`）保留原业务阶段并保持严格只读（禁止变更类命令），不恢复执行，但可通过新独立委托显式复用。
- `continue` 用指定版本创建同一项目下的新运行。默认沿用需求、参考资料和公开试用条件。明确传入新试用输入时，需重新提供对应的期望答案和文件。
- 交付失败后需要改插件时，用 `continue "$RUN" --reuse-draft --follow`（HTTP 传 `"reuseDraft": true`）。新委托将获准的候选文件作为可编辑草稿，带入失败报告和原用例，另选对照版本并重新验装。该选项不能与固定复测或组件对照同用。若只需排除环境故障后重试原包，用 `resume`。详见[交付失败后继续](delivery.md#交付失败后继续)。
- 传 `reuseSkill: true` 固定已有组件，可更改本次需求、日常请求、参考资料和试用条件。固定版仅试用（`policy: "trial"`）需要可作答的输入，默认只派发给本版。需要对照时显式填写 `baselineId`，传 `null` 表示加测裸底座。对新题和沿用默认受测范围的旧题均生效。各题明确指定的单侧要求优先。只核对安装时可以不指定业务检查，未实测的效果不作结论。指定 `variant` 的组件对照须沿用同一委托和试验条件。
- 固定复测因判分依据不明而等待时，先用 `show "$RUN"` 查看问题。主试用可用 `continue "$RUN" --expected '期望结果'` 或 `continue "$RUN" --scoring criteria.json` 补充。补充案例用 `continue "$RUN" --input revision.json` 提交修订后的 `materialGroups`，保留原组和案例编号。关联运行沿用固定组件和未改动的获准材料，原问题与已有结果仍可在原运行查看。
- 普通 `continue` 默认以项目当前选用且底座、版本与权限均兼容的非归档交付为对照（CLI 与 HTTP 共用服务端默认基线解析）。可用 `--baseline 运行编号` 显式指定项目内另一份交付（包括经核实的快照归档交付），或用 `--baseline bare`（HTTP 传 `"baselineId": null`）明确测试无组件底座。澄清默认沿用原对照与未撤权分组。组件对照使用完整父版本。`show` 标明受测起始版，并提醒它与当前选用版的差异。
- `waiting` 且 `replyMode` 为 `message` 时，用 `continue "$RUN" --answer "缺少信息时用 X"` 回答主 Agent，也可以通过 `--input` 传入带 `answer` 的 JSON。服务在同一运行内恢复进度，保留原试用与判据。`replyMode` 为 `revision` 时，先用 `show "$RUN" --json` 核对输入，再用 `continue "$RUN"` 配合 `--trial`、`--expected` 或 `--input` 提交修订。沿用原条件时加 `--confirm-criteria`。
- `select` 选用通过必要技术检查的版本或裸底座，列表以星号标记。仅缺装后调用证据、用法未说明或有可选入口失败时，先核对显示的验装事实和限制，再用 `--expected-review` 确认。选用改变后续适用委托的默认对照，不修改本地项目文件或验装结果。`show` 会同时显示受测起始版的交付限制。用户可以按权限下载包进行修复，即使业务复测未通过。下载目标文件必须不存在。
- 加 `--json` 获取结构化结果。事件流每行一份完整快照，可能包含业务输入和原始答案，请保护重定向文件。命令成功返回 0。请求失败、预检未就绪、跟踪到失败或取消时返回 1。

运行快照用 `hasScoring: true` 标记已有评分方案。评分脚本和检查样本留在服务端。`continue` 沿用公开试用且未指定新判据时，会请求沿用上次的方案。用 JSON 直接提交续作时，在相应试用或验收项内传 `reuseScoring: true`，并保持输入、文件和期望答案与父版本一致。要换方案，请改传新的 `scoring`。消融对照自动沿用原评分条件。

### 选用裸底座

带插件的起始版可与[停用全部组件的裸底座](contrasts.md#testing-a-bare-harness)同轮对照。也可对已有交付运行 `RUN` 单独复测。

```sh
node customization/src/cli.ts continue "$RUN" --input - --follow <<'JSON'
{"reuseSkill":true,"variant":{"bare":true}}
JSON
```

用 `show 新编号 --json` 查看结果。裸候选的 `versionKind` 为 `bare`，`selectedAttempt` 为正数。试验和验收保留各自的回执，无需生成 ZIP。Console 可用“选用裸底座”明确确认。

确认选用时运行 `node customization/src/cli.ts select 新编号 --bare`，或向 `POST /api/customization/runs/{id}/activate` 在上述选用摘要与原选用之外提交 `"bare": true`。未明确确认裸候选时会收到 HTTP 409，项目选用保持不变。选用后，`projectSelection.bare` 为真，普通续作默认以无插件底座作对照。快照的 `selectionReceipts` 保存每次选用时间、请求的运行编号、此前选用和实际选用的编号。

重新选用原来的交付编号即可切回。以上操作只更新服务中的项目选用，不改动原包和本机安装。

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

使用 `journalctl --user -u harnessgrad-customization.service` 排查启动问题。用 `systemctl --user stop harnessgrad-customization.service` 停止服务。用户服务的可用时间由该主机的登录会话策略决定。服务重启后，查看 `list` 并对已暂停的运行显式执行 `resume`。异常退出时尚未领取的[排队任务](queue.md)会自动继续，可能调用模型并计费。用 [组件对照](contrasts.md) 在相同案例上试验其他组合。实际安装和卸载使用[部署命令](delivery.md)。
