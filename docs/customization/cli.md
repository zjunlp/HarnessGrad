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

在启动服务前，将 `HG_CUSTOMIZATION_ENVIRONMENTS` 设为[组件注册表](environments.md)的绝对路径。用 `status --json` 查看 `environments` 中的公开名称和组件。创建项目时可以使用 `start --goal "项目目标" --trial "试用要求" --environment 任务环境ID`，也可以和 `--file-task` 组合。保留验收案例的环境由相应的 `fileTask.environment` 单独指定。配置和工具版本改变后，需要恢复原环境或新建运行。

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

也可以把上面的对象保存为仅自己可读的 UTF-8 文件，再用 `start --input request.json` 提交。完整字段见 [StartRequest](../../customization/contract.ts)，支持 `fileTask`、`additionalValidations`、`validationPurpose`、`materialGroups`、`deliveryReview`、`goalAllowOutboundSearch`、`outboundPolicy`、`baselineId`、`reuseSkill`、`variant`、`omitSkill`、`pruneUnusedTools` 等。验收策略可选 `trial`、`specified`、`repair`、`independent`。

材料用途仅分两类：
- `development`：研发共享材料，主 Agent 与验收 Agent 均可按授权阅读、讨论、实测对照。可在提交时用 `--goal-allow-outbound-search on|off`（或 JSON `goalAllowOutboundSearch`）一步指定是否允许将本次目标用于联网研究与找插件，并对各 `development` 分组单独设置 `allowOutboundSearch`。未授权的目标、材料和消息默认不用于联网检索。授权目标不包括日常请求、参考资料或试用任务，后三者由 `development-inputs` 分组控制。
- `user_only`（单独提交的 `validation`、`additionalValidations` 的默认用途）：仅供用户单独核验，在独立存储与工作区中执行，与研发、普通验收、交付说明和 ZIP 严格隔离，没有自动回流；用户事后可通过 `share-verification`（`share_user_cases`）仅分享明确选定的 `caseIds`。

普通定制支持主 Agent 与验收 Agent 通过 `request_review` 自主按需协作、定位文件发现与实测反例，但默认不承诺交付版独立复核。如需对最终锁定交付对象执行一次新上下文交付版独立复核，请显式传 `--delivery-review`（或 JSON `"deliveryReview": true`，也支持与 `reuseSkill: true` 组合用于固定技能包复核）。`show` 会展示生效的材料用途回执（`materialReceipt`）、目标联网开关、外发策略、旧版独立意见标记（`priorDeliveryReview`）与用户核验摘要。

用 `status` 查看服务可用的底座和版本。可在 `start` 时指定 `--harness pi --version 1.12.0` 或 `--harness opencode --version 2.6.7`，也可以在 JSON 中添加 `"harness": "opencode", "harnessVersion": "2.6.7"`。请按实际列表替换版本号。试用、独立验收和交付复跑使用同一底座版本。以已有交付为对照时，底座和版本需与该交付一致。

`start` 和 `continue` 可指定 `--harness deepseek-harness --actor-wire-api openai-responses`，对应 JSON 字段为 `"harness": "deepseek-harness", "actorWireApi": "openai-responses"`。同底座继续时省略协议会沿用上个版本的协议。切换底座后使用新底座的默认协议。运行记录会保存实际协议，暂停恢复和组件对照保持原协议。服务不会在协议不兼容或请求失败时切换协议重试。

四个底座都可以使用[本地 Python stdio MCP 组件](library.md#使用本地-mcp-服务)。若要在另一个底座上复用同一组件，请选用未限定 `runtime.harness` 的版本，按目标底座另开运行。`download` 取得的完整交付包只含该次运行所需的原生配置。请按[交付说明](delivery.md#安装本地-mcp-服务)核对配置和项目权限。

如果实际使用时只给底座一句固定指令，用 `--daily-request` 或 JSON 字段 `dailyRequest` 保留日常原话。较详细的试用案例继续填在 `trial` 中。只有按日常原话执行的案例才会记入相应场景，具体结果见[日常请求和证据](process.md#everyday-requests-and-evidence)。继续项目时默认沿用用户填过的原话，可以传入新值。

简短的公开内容可直接使用 `--goal`、`--trial`、`--expected`、`--exact`、`--reference`、`--policy`、`--delivery-review`、`--goal-allow-outbound-search on|off`、`--validation-purpose development|user_only`。命令行参数可能进入 shell 历史和进程列表。私有材料请通过文件或标准输入提交。不要在任务中填写凭据。

`start` 和 `continue` 可用 `--scoring plan.json` 指定公开试用的评分方案。文件内容为下方示例中 `scoring` 的值。也可以在请求 JSON 中为试用、`validation` 和每条 `additionalValidations` 分别提供 `scoring`。每项都要有对应的 `trial` 或 `prompt`。采用评分方案时，外层 `expected` 可省略，不能再启用 `exact`。请求和方案文件各自支持用 `-` 读取标准输入，一次只能有一个使用标准输入。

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

- 研发期间，普通消息原样直接送达主 Agent 当前的 Pi 会话（`steer`）。主 Agent 收到后直接用 `reply_to_user` 回应并在本轮继续；仅当用户明确要求更换受测底座、正式基线、比较任务或用户指定判据时，调用 `request_revision` 另开新版本。
- `--allow-outbound-search`（HTTP `allowOutboundSearch: true`）将本条消息明确选作可联网研究线索，供独立干净检索会话使用，不会连带开放其他消息或附件。
- `--background`（HTTP `resolvesClarification: false`）在主 Agent 等待澄清时保存背景说明或进度询问。主 Agent 收到澄清答复并恢复后，按顺序取得待处理的消息。重试时保持编号、原文、用途和联网授权一致。同号更改授权或答复用途会返回 HTTP 409。需要收紧联网权限时用 `restrict-outbound`。
- 查看 `conversation.messages` 中的处理状态。暂停期间发送消息不会唤醒运行。主 Agent 锁定本版对象进入评估/复核/打包前（以及固定复用/组件对照在提交时），服务会固定本版消息截止序号（`conversation.closingCutoffSequence`）；截止后到达的消息记为 `afterClosingCutoff: true`，保存为后续请求且不取消本版运行。

运行编号对应一次工作，`conversation.revision` 对应一版用户要求。沿用同一要求重新运行或比较不同组件时，运行编号不同，需求版本号可以相同。用户未指定试用输入时，改需求后可重新构建案例。

## 查看评测计划

主 Agent 和验收 Agent 可以直接构造并执行试验，无需预先登记题量或计划。当存在明确约定的样本数、复答或必测对照并登记了计划时，可用 `show "$RUN" --json` 查看 `trialPlan` 和 `acceptance.casePlan`。计划尚未建立或未登记时，对应字段省略。

每份计划的 `progress` 分开统计输入数和答题次数。

- `measured` 和 `planned` 按不同输入计数。一次请求含多条记录仍算一题，已测包括未通过的题。`remaining` 表示还缺几题。
- `plannedCalls` 估算答题次数。选中候选版时，配对对照 `paired` 每题两版各答一次，仅测选定版 `selected` 每题答一次。
- `plannedRepeats` 和 `measuredRepeats` 单列同一输入在选定版上的额外复测。复测计入调用量，不增加独立题数。

计划的 `items` 列出每组要检验的能力、目的、判定依据和输入数量。`version` 和 `revisions` 记录工作组的调整、理由和影响。追加组的 `reason` 解释为何补测，计划的 `stopReason` 可说明为何停止。用户明确要求的数量和必检样本记录在 `obligations`。验收时按原文和实际作答逐项核实。未完成的自拟补测只说明覆盖范围有限。只测选定版无法判断相对改进。

例如，验收 Agent 原计划用一批订单同时核对分流与保序，后来改用两个批次分别核对。两个要求都可以有证据，原计划中同题检查的进度仍会显示未完成。如果用户明确要求“分流时仍保留原始顺序”，就要在同一次作答中证明两者同时成立。详见[验收依据](evidence.md#planning-independent-cases)。

需要调整范围或数量时，用 `message` 说明要求，例如“请增加颠倒两个标记顺序的用例，核对优先级”。变更生效后查看新运行。`--scoring` 用于确定每题怎样评分。计划的题量和分组由 Agent 根据要求安排。详见[评测计划](process.md#read-the-case-plans)。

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
node customization/src/cli.ts select "$RUN" --expected-selection none
node customization/src/cli.ts download "$RUN" ./plugin.zip --format lightweight
node customization/src/cli.ts download "$RUN" ./report.json --format report
node customization/src/cli.ts restrict-outbound --tool-network off --hosted-search off
node customization/src/cli.ts restrict-outbound "$RUN" --remote-model off
node customization/src/cli.ts revoke-material "$RUN" --group development-inputs --reason "撤回内部资料授权"
node customization/src/cli.ts share-verification "$RUN" --cases case-1,case-2 --include-result --note "仅分享已核实失败的边界用例"
node customization/src/cli.ts block-publish "$RUN" --reason "暂缓对外发布"
node customization/src/cli.ts add-opinion "$RUN" --basis "补核发现边界缺口" --author user --area reuse --target candidate --action avoid --condition "空列表输入"
node customization/src/cli.ts regrade-scoped "$RUN" --input regrade-scoped.json --operation-id "$op" --json
node customization/src/cli.ts user-verification "$RUN" --run
```

- `download` 支持 `--format lightweight|environment|standalone|report`。服务端在响应头返回 `X-HarnessGrad-SHA256`、`X-HarnessGrad-Delivery-Format`、`X-HarnessGrad-Scope`、`X-HarnessGrad-View-Source`、`X-HarnessGrad-View-Seq` 和 `X-HarnessGrad-Auth-Generation`。下载 ZIP 时 CLI 流式计算 SHA-256 并强制核对 `X-HarnessGrad-SHA256`，摘要不符或缺失时放弃写入，同时展示当前适用范围、操作许可摘要与已知限制（`X-HarnessGrad-Scope`）。`--format report` 为只读 JSON 交付报告（严格排除 `user_only` 核验结果），适用于全部已完成的 `ready` 和 `unchanged` 运行（含裸底座、无包、历史快照归档和 `publicationBlocked`）。
- `select` 支持 `--expected-selection <原选用编号|none>` 与 `--expected-sha256 <摘要>` 乐观并发核对；覆盖已有不同选用版本时必须提供 `expectedSelection`（CLI 省略 `--expected-selection` 时会先读取当前选用再提交），若项目当前选用、包摘要已变化或存在生效的直接材料撤权、必需入口补验失败，服务端返回 HTTP 409 及差异供确认。
- `restrict-outbound`、`revoke-material`、`share-verification`、`block-publish` 属于实时直接控制，无需等待整组设置锁或当前任务结束即可立即生效；默认只允许收紧外发，扩大授权须显式加 `--allow-widen`。`share-verification` 仅复制用户明确指定的 `caseIds`（可选 `--include-result` 附带对应执行结果与来源记录），未选中的用户私检案例继续保持隔离；在打包完成后再执行 `share-verification`（`sharedAfterPackaging: true`）不会追溯限制重新下载已打包的原 ZIP。`block-publish` 按统一操作许可（`operationPermissions`）阻止该版本交付包的 ZIP 导出（`selfDownload`）与项目/公开发布（`shareProject`、`releasePublic`），不影响本机隔离试用/工作台（`isolatedUse`）、获准的内部 `regrade` / `regrade-scoped`（`regrade`）、项目本机选用（`select` / `selectForProject`）以及只读 `--format report`（`reportDownload`）。`revoke-material` 与 `block-publish` 省略 `--reason`（或 HTTP 省略 `reason`）时使用服务端默认说明；缺少必要参数（如 `outboundPolicy`、`groupId` 或 `caseIds`）返回 HTTP 400。
- `add-opinion` 提交不改写原成绩的意见更正、补充或反驳（对应 `POST /api/customization/runs/:id/opinions`）：必传 `--basis`；可选 `--decision adopt|keep|alternatives|no_selection|clarify`（仅陈述事实或疑点时可省略）、`--author planner|reviewer|user|service`（调用方申报的角色标签，默认 `user`）、`--area batch|reuse|replacement|permission|selection|note`、`--target candidate|baseline|comparison|run`（HTTP `target` 对象，`target.candidate` 须指向本轮实际存在的候选编号）、`--action trial|use|avoid|replace|retain|split|defer`、`--condition`（自然语言适用条件，同一版本/侧别可并存多条分条件意见）、`--supersedes <原意见编号>`（须与原意见申报角色一致且指向当前有效版本，不改动其他意见）以及 `--rebuts <目标意见编号>`（反驳记录，不改写原意见且不得附带顶层 `decision`）。服务端按同一执行/观察槽位统一核对 `evidenceRefs`（禁止跨侧/跨答卷混拼）并校验 `originalRefs` 存在性：`area=reuse` 必须指定 `candidate` 或 `baseline` 目标（或继承同角色 `supersedes` 目标）且 `action` 仅限 `trial|use|avoid|defer`；`area=replacement` 的 `action` 仅限 `replace|retain|split|defer`；`area=note|batch|permission` 及任何 `rebuts` 不得附带顶层 `decision` 或方向性 `action`；已有分用途验收意见的运行请使用 `area=replacement` + `action`（或同角色 `supersedes`）而非直接传全局 `decision`；无明确 `supersedes` 替代关系的并列 `selection` 意见按集合与提交顺序无关地汇总（存在分歧时列出分歧且不按写入先后覆盖）。
- 普通 `continue` 仅在项目当前选用与当前底座、版本和权限均兼容、且非历史快照归档时自动作为默认对照；当项目已有非裸底座选用但当前不可用或不兼容时，服务返回 HTTP 409 提示用户处理，不会静默回退为裸底座（需要无组件对照请显式传 `--baseline bare` 或 `"baselineId": null`）。来自历史快照归档的已完成交付仍可通过 `--baseline` 显式指定并按当前许可核实后复用。
- 显式分享的用户核验条目（`share-verification` / `share_user_cases`）保留未截断原件、长答卷尾部、全部产物与来源记录；有权主体可按 `shareId` 分页回读（Agent 通过 `read_shared_material` / `read_public_evidence` / `read_review_material`，HTTP 通过 `GET /api/customization/runs/{id}/shared-materials/{shareId}`），未分享条目持续隔离。来源材料撤权会实时阻断下游复用、导出、库读取/发布、原件回读与 `RunCatalog` 选用，不影响无依赖的其他版本。
- `regrade-scoped` 支持持久化 `--operation-id UUID`（查询回执：`regrade-scoped "$RUN" --operation-id "$op" --json` 或 `GET /api/customization/runs/{id}/regrade-scoped/{operationId}`），在提交时通过原子并发校验保护目标比较，交错并发修改同一比较时拒绝覆盖（HTTP 409），并将重判模型用量计入 `usageByWork.grading`。部分案例失败时保留已完成的各行结果，仅对受影响未完成范围挂起推荐（`regradeSuspension`），不混用旧分与新分；意见投影同时检查顶层与复测（`repetitions`）结果翻转。进行中的 `regrade`、`regrade-scoped`、`delivery-checks` 与 `user-verification` 均登记在统一活动操作表（`GET /api/customization/operations`）中，客户端断开连接不会取消它们，如需显式中止请调用 `POST /api/customization/operations/{operationId}/cancel`。
- 锁定目标进入评估/复核/打包前（及固定复用/组件对照在提交时），服务固定本版普通消息截止序号（`conversation.closingCutoffSequence`），之后发送的普通消息保存为后续请求且明示未计入本版；直接控制与已核实反证不受截止限制。

用 `show "$RUN"` 或 `show "$RUN" --json` 查看结果（含统一操作许可 `operationPermissions`、署名意见列表 `opinions` 及其有效状态、验收判分分歧 `disputes` 摘要、合并后的 `limitations`（含 `field.report.limitations`），以及按实际执行/判分记录直接计算的 `experimentSummary`、`evidenceReport`）。运行中的 `nextAction` 说明下一步由谁做什么。评测完成后，`assessment.fulfillment` 和 `assessment.baseline` 分别说明受测版本和起始版本是否达标。`assessment.observations` 分版本统计首答与复答，`assessment.comparison` 说明同题表现的变化。`decision` 给出[选版建议](delivery.md#如何决定是否采用)，`assessment.next` 说明后续行动。`assessment.recommendation` 区分已提交建议（`proposed`）、明确不推荐（`abstained`）、未提交（`pending`）和建议失效（`stale`）。

按当前状态选择命令。

- `events` 从已保存的最新快照开始，随后输出带事务序号（`seq`）的活动和阶段变化；SSE 帧带 `id: <viewSeq>` 并支持 `Last-Event-ID` 断线重连（每次连接先返回最新权威快照），按来源维护单调递增的 `(authGeneration, sequence)` 视图下界，遇到 `auth_changed` 或 `viewMeta.source` 切换时自动重新拉取完整权威快照并丢弃过期旧帧。Ctrl+C 只结束客户端跟踪。断线后可再次运行 `events`。创建、修改和恢复时可加 `--follow`。
- `pause` 保存进度并递增 `execution_epoch` 隔离过期工作协程，`resume` 使用相同编号恢复可继续的任务。若[交付失败](delivery.md#交付失败后继续)且已保存完整验收结果，恢复时只重试交付。中断前未保存的调用可能再次计费。`stop` 终止这次运行。来自历史时点快照归档的运行（`archived: true`）保留原业务阶段并保持严格只读（禁止变更类命令），不恢复执行，但可通过新独立委托显式复用。
- `continue` 用指定版本创建同一项目下的新运行。默认沿用需求、参考资料和公开试用条件。明确传入新试用输入时，需重新提供对应的期望答案和文件。新的迭代请使用新的验收案例。
- 普通 `continue` 默认以项目当前选用且底座、版本与权限均兼容的非归档交付为对照（CLI 与 HTTP 共用服务端默认基线解析）。可用 `--baseline 运行编号` 显式指定项目内另一份交付（包括经核实的快照归档交付），或用 `--baseline bare`（HTTP 传 `"baselineId": null`）明确测试无组件底座。澄清默认沿用原对照与未撤权分组。组件对照使用完整父版本。`show` 标明受测起始版，并提醒它与当前选用版的差异。
- `waiting` 且 `replyMode` 为 `message` 时，用 `continue "$RUN" --answer "缺少信息时用 X"` 回答主 Agent，也可以通过 `--input` 传入带 `answer` 的 JSON。服务在同一运行内恢复进度，保留原试用与判据。`replyMode` 为 `revision` 时，先用 `show "$RUN" --json` 核对输入，再用 `continue "$RUN" --confirm-criteria` 提交后续委托。可同时传入 `--trial`、`--expected` 或 `--input` 修改要求。
- `select` 选用通过必要技术检查的版本或裸底座，列表以星号标记。选用不修改本地项目文件。用户可以按权限下载包进行修复，即使业务复测未通过。下载目标文件必须不存在。
- 加 `--json` 获取结构化结果。事件流每行一份完整快照，可能包含私有案例和原始答案，请保护重定向文件。命令成功返回 0。请求失败、预检未就绪、跟踪到失败或取消时返回 1。

运行快照用 `hasScoring: true` 标记已有评分方案。评分脚本和检查样本留在服务端。`continue` 沿用公开试用且未指定新判据时，会请求沿用上次的方案。用 JSON 直接提交续作时，在相应试用或验收项内传 `reuseScoring: true`，并保持输入、文件和期望答案与父版本一致。要换方案，请改传新的 `scoring`。消融对照自动沿用原评分条件。

### 选用裸底座

带插件的起始版可与[停用全部组件的裸底座](contrasts.md#testing-a-bare-harness)同轮对照。也可对已有交付运行 `RUN` 单独复测。

```sh
node customization/src/cli.ts continue "$RUN" --input - --follow <<'JSON'
{"reuseSkill":true,"variant":{"bare":true}}
JSON
```

用 `show 新编号 --json` 查看结果。裸候选的 `versionKind` 为 `bare`，`selectedAttempt` 为正数。试验和验收保留各自的回执，无需生成 ZIP。Console 没有直接选用裸候选的入口，请通过 CLI 或 API 确认。

确认选用时运行 `node customization/src/cli.ts select 新编号 --bare`，或向 `POST /api/customization/runs/{id}/activate` 提交 `{"bare":true}`。未明确确认裸候选时会收到 HTTP 409，项目选用保持不变。选用后，`projectSelection.bare` 为真，普通续作默认以无插件底座作对照。快照的 `selectionReceipts` 保存每次选用时间、请求的运行编号、此前选用和实际选用的编号。

重新选用原来的交付编号即可切回。以上操作只更新服务中的项目选用，不改动原包和本机安装。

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

同一 JSON 可提交给 `POST /api/customization/runs/{id}/regrade`。服务只对保存的答卷（含顶层与已记录的 `repetitions` 复测）应用新方案并保存重判后的 `repetitions`，不重新调用答题底座。模型判据使用当前定制模型，可能计费。成功后返回复评后的对照副本和本次 `manualRegrade`。用 `show "$RUN" --json` 或 `GET /api/customization/runs/{id}` 查看 `manualRegrades` 历史。原分数、验收结论、选用状态和交付包均保持不变。客户端断开连接不会取消进行中的复评；如需显式取消，调用 `POST /api/customization/operations/{operationId}/cancel`。连接中断后用 `node customization/src/cli.ts regrade "$RUN" --operation-id "$op" --json` 查询。用同一编号和相同输入重发能取回成功报告。进行中、已失败或结果不明的操作不会按原编号重新派发。换用新编号可能再次计费。详细行为见[复评与恢复](recovery.md#manual-regrades)。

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
