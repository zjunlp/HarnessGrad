# 用真实网页完成任务

`web` 组件让答题底座在独立的 Chromium 会话里读页面、填写表单、点击控件、选择选项和跳转页面。页面可以运行 JavaScript。管理员可以接入一个受管业务站点，也可以把同一次作答中的 `/repo` 静态目录作为站点。需要根据预设状态和按钮模拟业务流程时，参见[本地交互服务的浏览器页面](BROWSER.md)。

## 注册受管业务站点

先按[浏览器部署说明](BROWSER.md#部署浏览器)安装 Playwright Core 和 Chromium。服务进程需要能运行 Linux Bubblewrap、创建隔离的网络命名空间，并能使用 Chromium 自身的沙箱。可用 `HG_BWRAP_BIN` 指定可信 Bubblewrap 程序的绝对路径。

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
              "success": "#new-order"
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

在题面中写明业务目标、约束和需要交付的结果。答题底座可以在终端执行 `/bin/node /run/task-client.mjs env orders observe`。下表列出可跟在组件 ID 后的工具与 JSON 参数。每个成功操作都会返回页面标题、可见文字和新一组带编号的控件。必须使用最新的编号。遇到页面异步更新可再次观察。

| 工具 | 示例参数 | 操作 |
| --- | --- | --- |
| `observe` | `{}` | 读取当前页面 |
| `click` | `{"id":3}` | 点击按钮、链接、复选框等 |
| `fill` | `{"id":5,"text":"第 2 行，蓝色"}` | 替换输入框、文本区或可编辑区域的内容 |
| `select` | `{"id":8,"value":"rail"}` | 使用返回的选项值选择下拉项 |
| `press` | `{"id":9,"key":"Enter"}` | 按 Enter、Tab、Escape、Space 或方向键 |
| `navigate` | `{"path":"/index.html"}` | 打开或刷新获准的站内路径 |

每条 `checks` 规则使用唯一的 `name` 和 `required` 或 `forbidden`。规则只在宿主侧计算。

- 请求规则核对方法与精确路径。必需操作要得到 2xx 响应或获准的顶层跳转，静态 GET 须实际读取到文件。禁止操作按观察到的同源请求尝试计入，即使被策略拦截或服务器拒绝，事后离开页面也无法清除记录。没有登录时计入入口 GET。配置自动登录时从登录完成后开始计入。
- 页面规则在结束时检查可见的选择器匹配项。指定 `text` 时，该元素的可见文字还须包含给定片段。请求得到成功响应只说明接口接受了此次请求，关键业务结果应另配回执检查或独立的服务端核验。
- 所有规则都满足才通过。缺少检查项或无法核实完整结果时返回未确定，工具连接发生严重故障时当前作答可能终止。报告只给出判定和计数，不写入表单、凭证、网页内容或访问地址。

## 本地验证

在已配置浏览器运行时的环境中运行 `cd customization && node --test test/web-component.test.ts`。测试使用临时仓库、回环 HTTP 站点和合成凭证，不调用模型或外部业务系统。未安装浏览器时会跳过依赖 Chromium 的测试。
