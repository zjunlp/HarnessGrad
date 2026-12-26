# 复查一次作答的交互过程

一次本地服务试用可能先提交、再撤销，最后状态和初态完全相同。核对「不得写入」时查状态赋值，核对「不得发起请求」时还要查请求入口和拒绝记录。仅凭最终状态、文件内容或成功调用列表，无法排除中途的尝试。

[交互日志](../../customization/src/environments/interaction-evidence.ts)适用于 `runTask` 和 `runWorkspace` 中的[本地服务](file-tasks.md#local-service-operations)、[本地 Chromium 页面](browser.md)及[受管网页组件](web-component.md)。它保存在同一次执行的私有环境记录中，沿用项目、操作、会话、版本及回执摘要校验。无需新增配置。独立的购物车演示、普通终端命令和其他提供方有各自的观测边界。

## 从 Agent 查阅公开执行

主 Agent 可以用 `inspect_trial_execution` 指定 `execution` 并选择 `view: "operations"`。公开核查方用 `read_review_material` 读取同一公开执行。两者看到的 `audit` 来自同一份执行日志，受当前授权、输入版本和封存回执约束。独立验收方可在授权范围内核对公开观察。只观察的答卷保留 `graded: false`，不会计入改善或填补正式计划。

`operationSource` 说明操作摘要的来源。`order` 表示摘要能否确定顺序。交互日志的覆盖范围另见 `audit.coverage`。读取单项操作时按记录的序号定位。服务和页面的尝试、成功与先后要求见[服务判据](service-rules.md)。复核现有答卷时，服务重新校验当前公开范围和原始回执。授权撤销后，已保存的分页引用也随之失效。

## 先核对执行身份

仅在调用方已授权查看该项目、本次执行和相应材料后，由服务端读取。受保护验证材料（`user_only`）和私有验收答卷仍须遵守原有披露与授权限制。不要把底层存储、原始日志、私有验收输入或检查条件传给答题底座和开发会话。下例中的 `root` 来自调度服务的 `records.environmentRoot`，`projectId` 为 `run.projectId ?? run.id`。

```ts
import {
  readInteractionEvidence, readInteractionAttempt,
} from './src/environments/interaction-evidence.ts'

// 使用已验证、允许查看的执行回执。
const log = readInteractionEvidence(root, projectId, ticket.receipt)
const writes = log.events.filter(e => e.layer === 'state' && e.stage === 'written')
const denials = log.events.filter(e => e.stage === 'rejected')

// 已取消或仍在执行、尚无交付回执的原始执行。
const interrupted = readInteractionAttempt(root, projectId, ticket.id)
```

- 查看正式 `Comparison` 时先确定侧别 `original` 或 `candidate`，以 `row.executionIds[side]` 在 `run.executionHistory` 中唯一定位执行。核对任务输入摘要、侧别、用途、答卷摘要、版本及完成或复用状态，通过 `verifySubmission` 核对封存答卷后再使用 `ticket.receipt`。不能用题目名匹配。活动跟踪用的 `ticket.operationId` 不标识环境日志。
- 复用执行的原始操作号来自 `ticket.receipt.operationId`。复用不产生第二次观测。本次重装见 `run.delivery.trials`，历次重装见 `run.delivery.history[].trials`，执行用途为 `installation`。按原始回执去重，单独查看新增执行。
- 使用 `readInteractionEvidence` 时，回执不匹配或封存对象损坏会抛出完整性错误。没有对应记录时，`readInteractionAttempt` 返回 `reason: "missing"`。未封存时只返回当前已提交的事件并标记 `unsealed`。两者都使用只读 SQLite 连接，不会接管、封存、回收或重发操作。已持有平台校验过的 `EvidenceManifest` 时可直接调用 `interactionEvidence(manifest)`。
- 只有答卷摘要、没有环境回执时，`legacyInteractionEvidence(answer)` 可提取已有摘要，标记 `unverified`。其中 `seq=0` 表示不知道全局顺序，网页组件按提交清单中的位置编号。不要在损坏回执上自动降级，也不要让答题方自报的记录充当平台观测。

## 怎样读事件

下表以 `layer.stage` 表示事件的层次和阶段。`seq` 是原始执行日志的全局序号。一次工具结果可能同时支持页面观察和回执事实，两者会引用同一个序号。查询省略其他种类的事件，返回数组中的序号不连续本身不代表丢失。请核对 `coverage`、`gaps` 和未解决事项数量 `unresolved`。

| 事件 | 能确认的事实 |
| --- | --- |
| `tool.attempted` | 请求到达本地服务或网页工具的应用处理函数。此时可能还没解析参数或执行动作。 |
| `tool.dispatched` | 已为受管网页工具分配组件操作号，准备执行。是否产生 HTTP 请求要另查浏览器记录。 |
| `tool.rejected` | 入口拒绝了操作，如未知目标、无效参数、页面正忙、按钮失效。 |
| `service.dispatched` | 本地模拟服务进入指定业务操作。浏览器模式下由 Chromium 真正提交当前表单触发。 |
| `service.accepted`、`service.rejected` | 本地服务记录受理或状态冲突。成功返回但没有状态赋值的操作不会留下 `state.written`。 |
| `state.written` | 模拟服务实际执行了状态赋值。`fromState` 和 `toState` 是本次执行内的代号。相同代号表示同一状态。可识别同值赋值或先写入再恢复。GET 也可能赋值。 |
| `view.observed` | 执行器已生成服务响应、读取页面或返回控件状态。不能证明下游已收到、读懂或采纳。 |
| `http.attempted`、`http.dispatched` | 浏览器请求被拦截器看见、准备转交站点。转发记录先于实际发送，不证明站点已收到。 |
| `http.rejected`、`http.accepted` | 策略阻止或站点拒绝，以及 HTTP 层成功响应。策略阻止无站点状态码。202 也可能出现，业务结果仍需核实。静态资源标记 `local_asset`，没有远端发送。 |
| `receipt.accepted`、`receipt.rejected` | 受管页面出现符合配置的成功或拒绝标记。需要站点保证与待核交易对应。未直接读取外部账本。 |
| `unknown` | 相应环节无法确认。如连接中断、回执未配置、写入结果不明或响应到达后转发被阻止。已有正向记录仍然有效。 |

本地服务的 `source` 为 `service` 或 `browser`。同一个 `request` 关联入口、服务调用、赋值和生成的观察结果。`call`、`page` 分别引用原答卷中的服务调用和页面动作，编号从 1 开始。按钮使用当前页面的编号。一次状态查询或被拒绝的点击不会增加原业务调用数。

受管网页的 `source` 为 `web`。按 `component` 分开读取。工具与 HTTP 各自使用独立的 `request` 编号，不能按数字相等配对。`operation` 对应原组件调用序号。`during` 和 `phase` 只说明记录时正在进行的操作和所处阶段。页面可能自行发起后台请求。一次点击可能引发多次请求，也可能没有请求。回执查询保留自己的操作号。

## 覆盖范围与缺口

- `complete` 只表示受控入口在报告区间内完成记录。应用处理函数之前的命令行校验、转发失败、HTTP 解析拒绝和其他未到达入口的尝试不可见。受管网页仅覆盖可定位的组件入口，以及托管认证阶段之外、冻结之前由 Playwright 实际拦截的请求。登录和重新登录期间的站点流量不在其中。
- `partial` 表示未封存、中断、日志有缺口、观测没有正常结束或事件无法配对。`from`、`through` 给出留存观测流的首尾序号，`pending` 列出缺少结束记录的请求。`reason` 区分取消、失败、预算停止等情况。存在外部写入可能时，先查目标系统或受信回执，不要为补日志重发。
- `legacy` 表示只能核对摘要中保留的调用、页面动作或提供方事实。`unavailable` 表示当前来源没有可用观测。没有对应交互来源时 `coverage` 可以为空。以上情况均不能证明从未尝试。历史答卷和原有评分不做追溯改写。
- 观测结果只保留动作种类、关联编号、状态码、可用控件标志、经筛选的精确路由等必要字段。未知路径、动态路径、查询参数、请求正文、表单值、页面正文、账户凭证及原始错误不进入查询结果。缺失路径时不能把某次尝试归给某个具体目标，也不能排除它。读取已封存的答卷和调用清单须遵守对应的访问权限。

[本地回归](../../customization/test/interaction-evidence.test.ts)和[真实浏览器拦截回归](../../customization/test/web-observer.test.ts)使用合成数据、临时存储和本机站点。配置 [Playwright 和离线 Chromium](browser.md) 后，在 `customization` 目录执行 `node --test test/interaction-evidence.test.ts test/web-observer.test.ts`。没有安装浏览器时，相应测试会跳过。
