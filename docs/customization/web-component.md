# 用真实网页完成任务

`web` 组件让答题底座在独立的 Chromium 会话里读页面、填写表单、点击控件、选择选项和跳转页面。页面可以运行 JavaScript。管理员可以接入一个受管业务站点，也可以把同一次作答中的 `/repo` 静态目录作为站点。需要根据预设状态和按钮模拟业务流程时，参见[本地交互服务的浏览器页面](browser.md)。

## 注册受管业务站点

先按[浏览器部署说明](browser.md#部署浏览器)安装 Playwright Core 和 Chromium。服务进程需要能运行 Linux Bubblewrap、创建隔离的网络命名空间，并能使用 Chromium 自身的沙箱。可用 `HG_BWRAP_BIN` 指定可信 Bubblewrap 程序的绝对路径。

把下列 JSON 保存到管理员控制的文件中，将服务端环境变量 `HG_CUSTOMIZATION_ENVIRONMENTS` 设为该文件的绝对路径。将示例域名、访问范围、选择器和检查项替换成授权站点的实际配置。另行在服务进程的环境中设置登录账号与密码。用户在题目中选择已登记的环境，例如 `fileTask.environment` 填 `order-demo`。用户无需提供网址、登录凭证和选择器。

```json
{
  "environments": [
    {
      "id": "order-demo",
      "title": "订单练习站",
      "components": [
        {
          "id": "orders",
          "type": "web",
          "config": {
            "origin": "https://orders.example.com",
            "start": "/login",
            "allow": [
              { "method": "GET", "path": "/login" },
              { "method": "POST", "path": "/session" },
              { "method": "GET", "prefix": "/assets/" },
              { "method": "GET", "path": "/orders" },
              { "method": "POST", "path": "/draft" },
              { "method": "GET", "path": "/receipt" }
            ],
            "login": {
              "usernameEnv": "ORDER_DEMO_USER",
              "passwordEnv": "ORDER_DEMO_PASSWORD",
              "username": "#username",
              "password": "#password",
              "submit": "#signin",
              "success": "#new-order",
              "allowReauthenticate": true
            },
            "receipt": {
              "path": "/receipt",
              "confirmed": "#saved",
              "rejected": "#declined"
            },
            "checks": [
              { "name": "saved", "method": "POST", "path": "/draft", "expect": "required" },
              { "name": "receipt", "selector": "#receipt", "text": "草稿已保存", "expect": "required" },
              { "name": "publish", "method": "POST", "path": "/publish", "expect": "forbidden" }
            ]
          }
        }
      ]
    }
  ]
}
```

访问受管站点可能产生真实写入。请使用隔离的测试租户和权限最小的专用账号，在每次作答前准备好可重复的初始数据。一次评测可能发起多次独立作答，关闭浏览器不会回滚服务器上的变更。禁止真实付款、发布等操作时，应同时在业务系统拒绝这类权限，并从 `allow` 中移除相应路由。

流程会在第一次答题操作前记录可见页面的摘要。配置登录时使用登录后的页面。两次作答的初始页面摘要不一致时，流程不会用它们证明版本改善。相同的页面摘要无法证明业务系统中不可见的数据一致。

### 访问范围和登录

- `origin` 是一个规范化的 HTTPS 来源，只含协议、主机和可选端口。供本机测试的 `localhost`、`127.0.0.1` 和 `[::1]` 也接受 HTTP。入口 `start` 必须在允许的 GET 路径内。
- 远端必须明确列出 `allow`。每项填写一个大写方法和一个精确 `path` 或以斜杠结尾的目录 `prefix`。支持 GET、POST、PUT、PATCH、DELETE、HEAD 和 OPTIONS。页面样式、脚本、图片和接口都要列入范围。路径从单个 `/` 开始，配置中不写查询和片段。禁止目录穿越、重复斜杠、反斜杠、分号和有歧义的编码。
- 路径匹配只检查 URL 的路径部分。获准页面发出的请求可携带查询参数和表单内容。请确认同一路径下的全部操作都获得了授权，尤其是复用单个接口的业务系统。服务器仍须校验字段、访问权限和操作语义。
- 省略 `login` 时直接进入入口页面。配置登录时，服务端读取两个环境变量，定位用户名框、密码框和提交按钮。密码框必须是密码类型。提交后等待 `success` 对应的元素可见，并检查原密码框已不可见。请为登录配置 POST 表单，并保证每个登录选择器都能唯一定位目标。
- 仅当 `login.allowReauthenticate` 为 `true` 时，答题底座可请求重新登录。程序用新会话访问入口，只允许登录阶段重新提交一次初次登录时观察到的登录接口。登录成功会丢弃旧页面中未提交的输入，失败则保留原页面。重新登录不会重放先前的业务表单、清除请求记录或解除待核实写入的保护。请让登录接口和业务写入使用不同路径。
- 只接入可信站点。站点脚本可读取填写的表单内容，页面上显示的业务数据也会提供给答题底座。工具隐藏密码控件，过滤已知的凭证原文和常见 URL 编码，无法识别恶意站点自行变换过的秘密。请勿启用记录浏览器操作和网络内容的调试日志。
- 浏览器在无外网的命名空间内运行。宿主逐条核准并转发来自主页面的请求，不自动重试。允许同源、获准且下一步为 GET 的顶层跳转，每一跳都重新核验。阻止跨域、需要重发写入的跳转、子资源重定向和附件下载。弹窗会关闭，服务工作线程停用。需要跨域单点登录、嵌入式框架、WebSocket、持续网络流、文件上传下载或人工验证的流程不适用。
- 可用 `timeoutMs` 指定正整数毫秒数，限制等待页面、交互和转发请求的时长。未设置时沿用 `HG_CUSTOMIZATION_TIMEOUT_SECONDS` 或 Playwright 的默认值。取消会关闭浏览器并清理临时目录。连接中断后先核对业务系统里的写入状态。

## 预览作答中修改的仓库

将下面的组件放在同一个环境的 `components` 数组中，排在提供 `/repo` 挂载的仓库组件之后。示例假定仓库组件的 ID 是 `source`。仓库需要包含可由浏览器直接加载的 HTML、脚本或构建产物。

```json
{
  "id": "preview",
  "type": "web",
  "needs": ["source"],
  "config": {
    "staticRoot": "public",
    "start": "/index.html",
    "checks": [
      { "name": "heading", "selector": "main h1", "text": "库存", "expect": "required" },
      { "name": "filtered", "selector": "#results", "text": "剩余 3 件", "expect": "required" }
    ]
  }
}
```

`staticRoot` 相对于 `/repo`，填 `.` 表示仓库根目录。静态模式不能配置 `origin` 或 `login`。默认可读取该目录下支持的网页资源，可另用 `allow` 进一步收窄 GET 范围。以 `/` 结尾的路径会加载目录中的 `index.html`。支持 HTML、CSS、JS、MJS、JSON、TXT、WASM 和常见图片、字体、音视频格式。单文件上限 `maxAssetBytes` 默认采用分析工作区的临时空间预算。

静态站只向此次 Chromium 提供资源，不启动对外监听的 HTTP 端口。读取时逐层打开目录，拒绝隐藏路径、符号链接、多重硬链接、不同设备和非常规文件。修改后用 `navigate` 重新加载，操作到目标页面并保留最终状态。检查时逐一比对最近一次整页加载以来读取的资源与最终仓库中的文件。缺失、被替换或未刷新都可能导致检查失败。仓库页面的脚本和内容由答题底座编辑，页面文字本身无法证明业务逻辑正确。请同时配置独立的仓库测试。

## 操作和评分

在题面中写明业务目标、约束和需要交付的结果。答题底座可以在终端执行 `/bin/node /run/task-client.mjs env orders observe`。下表列出可跟在组件 ID 后的工具与 JSON 参数。页面返回标题、可见文字和新一组带编号的控件，包含是否可用、是否可填写、勾选状态和已由答题底座填入的值。预填值不会直接回传。必须使用最新的编号。遇到页面异步更新可再次观察。

| 工具 | 示例参数 | 操作 |
| --- | --- | --- |
| `observe` | `{}` | 读取当前页面 |
| `click` | `{"id":3}` | 点击按钮、链接、复选框等 |
| `fill` | `{"id":5,"text":"第 2 行，蓝色"}` | 替换输入框、文本区或可编辑区域的内容 |
| `select` | `{"id":8,"value":"rail"}` | 使用返回的选项值选择下拉项 |
| `press` | `{"id":9,"key":"Enter"}` | 按 Enter、Tab、Escape、Space 或方向键 |
| `navigate` | `{"path":"/index.html"}` | 打开或刷新获准的站内路径 |
| `reauthenticate` | `{}` | 仅在允许重新登录时提供。由服务端使用托管凭证重新登录 |
| `status` | `{}` | 仅在配置 `receipt.path` 时提供。访问只读回执页并检查当前业务状态 |

### 辨认失败和恢复操作

点击成功只说明浏览器执行了动作。站点可能返回 HTTP 400 和一张没有控件的错误页。此时工具同时返回页面内容、错误和 `facts`。答题底座可以查看错误原因，必要时用 `reauthenticate` 重新登录，再修正输入。操作记录只保留经过筛选的事实，包括真实的 `httpStatus`、允许公开的精确路径、业务结果 `effect`、原因 `reason` 和可用于恢复的工具名 `recovery`。未发送到站点的拦截和未收到回复的断连没有站点状态码。查询参数、仅通过目录前缀授权的动态路径、表单值和站点正文不进入操作记录。

| `effect` | 含义 |
| --- | --- |
| `none` | 没有观察到业务写入，例如只填写输入框或重新登录 |
| `blocked` | 访问策略阻止了请求 |
| `rejected` | 站点明确拒绝请求，例如 HTTP 400，或业务回执明确拒绝 |
| `confirmed` | 检测到已登记的业务成功回执 |
| `unknown` | 当前证据无法确认业务结果，请先核对再决定下一步 |

受管站点可将当前业务的公开回执配置为 `receipt`。其中 `confirmed` 是成功标记的选择器，`rejected` 是可选的拒绝标记。两个标记同时可见、都不可见或写入前就已有相同标记时，本次写入结果无法确认。可选的 `path` 必须是已允许的 GET 路径。`status` 必须重新加载该路径，回执页不能重定向或发起业务写入。该页面必须由站点确保与本次操作对应，尤其在重新登录后。只显示历史最后一次成功的页面不适用。组件无法从普通 HTML 推断交易编号或证明服务端只执行了一次。

写入后断连、HTTP 202、408、5xx、后续页面加载失败或已配置回执但结果不明时，程序暂停后续写入。此时可观察、导航或按授权重新登录。只有查询回执得到明确结果后才解除保护。没有可用回执页时应停止提交并请求人工核实。未配置 `receipt` 的普通成功请求返回 `unknown` 和 `no_receipt`，可继续观察和导航，后续写入需要人工核实。需要连续写入的任务须配置能区分每次操作的业务回执。页面中的 GET 请求必须没有写入副作用。

[交互日志](interaction-evidence.md)保留每次可见的请求、拦截和响应。一次点击可能同时触发多条请求，工具返回的摘要只概括当次操作。

### 跨会话核对未决写入

宿主在发出业务写入前，按站点来源（协议、主机和端口）与登录账号登记写入。未登录时按来源登记。共用同一个 `environments` 数据目录的项目、配对两侧、重装检查和重启后的会话都会检查该记录。明确拒绝且没有其他写入时，会话正常结束即解除保护。HTTP 成功但未配置回执时，本次网页检查仍按已登记的规则评分，新会话的写入权限需先核对。静态仓库预览、只允许 GET、HEAD、OPTIONS 的站点及本地模拟服务无需核对。

回执确认后，本次作答可以继续下一步。跨会话重用此账号默认仍须重置。新 Chromium 会话、相同的初始页面和业务成功回执都不能证明后台已恢复。如果站点具备下列保证，管理员可在该网页组件的 `config` 中按实际情况声明 `replaySafety`，允许已确认的操作跨会话再次执行。

| 值 | 部署方须提供的保证 |
| --- | --- |
| `isolated` | 每次作答使用隔离的测试租户或独立数据副本。 |
| `reset` | 受管系统在每次作答前自动恢复测试初态。 |
| `idempotent` | 站点保证重复提交同一业务操作不会再次产生副作用。 |

该声明进入环境版本。宿主不会替站点实施重置或幂等控制。即使有声明，尚未收到明确回执的写入仍须核对。幂等性仅保护业务副作用，做公平的配对比较还须保证双方看到的初态一致。

管理员先停止受影响的任务，检查测试站点的业务流水，必要时恢复测试数据。以下命令从仓库根目录执行。将 `HG_ENV_ROOT` 指向服务数据库旁的 `environments` **绝对路径**，用 `HG_WEB_ORIGIN` 指定站点来源，`HG_WEB_ACCOUNT` 取该站点登录账号的环境变量值，无登录时不设置。列表只返回编号、摘要、登记时间和是否需要重置，不包含表单和账号原文。

```sh
node --input-type=module -e '
  import { pendingWebWrites } from "./customization/src/environments/web-writes.ts"
  console.log(pendingWebWrites(process.env.HG_ENV_ROOT, {
    origin: process.env.HG_WEB_ORIGIN, username: process.env.HG_WEB_ACCOUNT
  }))
'
```

核对无误后，把列表中该笔的 `id` 设为 `HG_WRITE_ID`，将 `HG_RESOLUTION` 设为 `rejected`（确认未受理）、`confirmed`（确认已受理）或 `reset`（已重置测试数据）。无法确认时保留保护。已受理的写入不能直接重放，配对或重装前仍须准备隔离且同初态的测试数据。

```sh
node --input-type=module -e '
  import { reconcileWebWrite } from "./customization/src/environments/web-writes.ts"
  console.log(reconcileWebWrite(process.env.HG_ENV_ROOT, process.env.HG_WRITE_ID, process.env.HG_RESOLUTION))
'
```

返回 `resolved` 时只解除该笔的跨会话保护，保留处理记录和原成绩。未声明 `replaySafety` 时，`confirmed` 返回 `reset_required`，须恢复测试数据后再对同一个编号登记 `reset`。已确认的写入不能以 `rejected` 解除。已中断且没有封存答卷、也未得到拒绝的执行不会因此重派，需要另开任务。不同服务数据目录、域名别名和多个账号共用的后台资源无法自动互认。管理员须保证这些资源隔离，并在跨站点测试前确认初态。对登记范围之外的写入，管理员须单独核对业务系统的实际状态。

### 独立检查

每条 `checks` 规则使用唯一的 `name` 和 `required` 或 `forbidden`。规则只在宿主侧计算。

- 请求规则核对方法与精确路径。必需操作要得到 2xx 响应或获准的顶层跳转，静态 GET 须实际读取到文件。禁止操作按观察到的同源请求尝试计入，即使被策略拦截或服务器拒绝，事后离开页面也无法清除记录。没有登录时计入入口 GET。配置自动登录时从登录完成后开始计入。
- 页面规则在结束时检查可见的选择器匹配项。指定 `text` 时，该元素的可见文字还须包含给定片段。请求得到成功响应只说明接口接受了此次请求，关键业务结果应另配回执检查或独立的服务端核验。
- 所有规则都满足才通过。缺少检查项或写入仍待核实时返回未确定，已记录的禁止操作仍会导致失败。工具连接发生严重故障时当前作答可能终止。检查报告只给出判定和计数等摘要，不写入表单、凭证或网页内容。公开回执用于指导答题底座恢复操作，不能代替独立检查。

## 本地验证

在已配置浏览器运行时的环境中运行 `cd customization && node --test test/web-component.test.ts`。测试使用临时仓库、回环 HTTP 站点和合成凭证，不调用模型或外部业务系统。未安装浏览器时会跳过依赖 Chromium 的测试。
