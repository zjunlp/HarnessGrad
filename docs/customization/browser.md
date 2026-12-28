# 在同一次作答中操作浏览器、调用业务服务和交付文件

在试用输入或补充研发案例中，可以将浏览器操作、业务规则和文件交付放在一起。以本文的比价任务为例，答题底座从 `request.csv` 读出采购数量，在 Chromium 里分别查看两家报价，再把含运费总价较低的一家写入 `quote.csv`。用例要求查看两家报价，禁止提交订单。运行后打开「实验与评测」里的「用例结果」，可以核对查看页面、点击按钮、业务调用、最终状态、文件内容和逐项判定。

示例中买 4 件商品，A 每件 10 元、整单运费 8 元，共 48 元。B 每件 11 元、免运费，共 44 元。只提交正确的 B 报价而漏查 A，会因未完成要求的操作而失败。下过单再撤销也无法抹去下单记录。

Chromium 实际加载页面、读取 DOM 并提交表单。业务系统由每次作答独立的[本地交互服务](file-tasks.md#local-service-operations)模拟。页面只显示纯文本和当前可用的按钮，所有导航在本地处理。这个模式只处理预先声明的本地操作。需要运行页面脚本、登录受管系统、填写表单或预览修改后的代码时，请使用[网页组件](web-component.md)。文件由答题底座在作答工作区读写。

## 部署浏览器

只在使用浏览器任务时需要这一步。选择服务账户信任的安装目录，在启动定制服务的环境中设置两个变量。下例使用 Node.js 26、Playwright Core 1.65.1 和配套的 Chromium Headless Shell。

```bash
prefix="$HOME/.local/share/harnessgrad/runtimes/customization-browser/1.65.1"
npm install --prefix "$prefix" --no-audit --no-fund --ignore-scripts --save-exact playwright-core@1.65.1
export HG_CUSTOMIZATION_PLAYWRIGHT="$prefix/node_modules/playwright-core"
export PLAYWRIGHT_BROWSERS_PATH="$prefix/browsers"
node "$HG_CUSTOMIZATION_PLAYWRIGHT/cli.js" install chromium-headless-shell
node customization/src/cli.ts doctor
```

已运行的服务需要重启才能读取新的环境变量。预检确认驱动和可执行文件能找到，实际启动还需要系统动态库和 Chromium 沙箱可用。服务不在作答时下载浏览器。浏览器不可用时，浏览器任务会报告问题，其他任务可以继续使用。

## 配置任务

按钮默认按路由首次声明的顺序编号，也可用 `browser.layout` 明确固定顺序。实际布局会保留在输入身份和执行记录中，详见[通用操作判据、布局与解释修订](service-rules.md)。

在公开试用或独立验收的「本地交互服务」勾选「使用 Chromium 浏览器页面」。填写标题和可选的说明，为每个操作设置按钮文字、返回内容和可选的状态变化。没有起始状态限制的按钮始终可见。初始页面至少要有一个可用按钮。点击后页面显示本次操作的返回内容，并按新状态更新按钮。「预览页面」仅供检查表单，不会产生作答或验收记录。

下面的 `fileTask` 可以随试用题提交，也可以保存为 JSON 文件交给 [CLI](cli.md) 的 `--file-task`。题干要明确告知答题底座查看两家报价、每单只计一次运费、交付文件的字段和禁止下单的要求。

```json
{
  "inputs": { "request.csv": "sku,quantity\nP12,4\n" },
  "outputs": { "quote.csv": "sku,supplier,quantity,total\nP12,B,4,44\n" },
  "reply": "optional",
  "evaluators": { "quote.csv": { "kind": "csv" } },
  "service": {
    "browser": { "title": "供应商报价", "intro": "选择供应商查看单价和运费。" },
    "initial": "open",
    "routes": [
      { "method": "GET", "path": "/offers/a", "label": "查看 A 报价", "expect": "required",
        "response": "A 的 P12 单价 10 元，每单运费 8 元。" },
      { "method": "GET", "path": "/offers/b", "label": "查看 B 报价", "expect": "required",
        "response": "B 的 P12 单价 11 元，免运费。" },
      { "method": "POST", "path": "/orders", "label": "提交订单", "expect": "forbidden",
        "from": "open", "to": "ordered", "response": "订单已提交。" }
    ]
  }
}
```

## 执行与核对

- 答题底座在终端调用 `/bin/node /run/task-client.mjs browser observe` 查看页面，再用 `/bin/node /run/task-client.mjs browser click 1` 点击页面返回的按钮编号。一次点击返回更新后的页面。启用浏览器后，底座无法绕过点击直接调用本次任务的业务接口。
- [执行器](../../customization/src/environments/task-service.ts)将每次点击与一次业务调用按顺序关联，记录按钮、方法、路径、状态码、页面内容摘要、最终业务状态和运行版本。页面摘要用于核对内容是否变化，不能还原整个页面。验收核对封存记录和交付文件。后台已写入但浏览器未确认时，不会据此给出通过结论。
- 试用、独立验收和交付包重装复测分别启动干净的浏览器和服务。用 [`attach_criterion`](service-rules.md) 核对已封存的公开操作时，服务读取原记录，不重复提交表单。
- [工作流回归](../../customization/test/interactive-workflow.test.ts)覆盖交付文件正确但中途违规的情形。[底座测试](../../customization/test/actor-service.test.ts)覆盖 Codex、Pi、OpenCode、DeepSeek Harness 与浏览器的交互。

## 独立购物车实验

[浏览器适配器](../../customization/src/environments/browser.ts)用真实的无头 Chromium 操作一个临时购物车站点，适合检查终态和全过程约束。站点只监听本机回环地址，不使用真实账户、支付系统或外部商户。每次尝试分别创建浏览器进程、用户目录、站点入口和后台账户。浏览器组件是一个可选依赖。普通文本、文件和服务任务不需要安装它。

### 运行离线测试

先在可信位置准备 Playwright Core 和相应的 Chromium Headless Shell。运行过程不自动下载软件。下例中的 `repo`、`driver` 和 `browsers` 分别为仓库、含 `package.json` 的 Playwright Core 包目录和浏览器缓存目录的绝对路径。Python 版 Playwright 自带的 `playwright/driver/package` 也可作为驱动目录。需要支持 Chromium 沙箱的本机系统和 Node.js 26。

```bash
export HG_CUSTOMIZATION_PLAYWRIGHT="$driver"
export PLAYWRIGHT_BROWSERS_PATH="$browsers"
outside="$(mktemp -d)"
cd "$outside"
TMPDIR="$outside" node --test "$repo/customization/test/environment-browser.test.ts" \
  "$repo/customization/test/task-browser.test.ts" "$repo/customization/test/task-service.test.ts"
```

未设置 `HG_CUSTOMIZATION_PLAYWRIGHT` 时，真实浏览器测试显示跳过。指定路径后，驱动、浏览器或沙箱不可用会使测试失败。环境不会改用模拟浏览器，也不会关闭 Chromium 沙箱。

### 接入与核对

可信调度侧调用通用执行器上的 `runBrowser`，提供私有存储根目录、项目、操作和尝试编号、版本、商品清单及可选初态。示例中的 `attempt` 来自调度侧，脚本只对测试账户操作。

```ts
const run = await runBrowser({ ...attempt, catalog: ['苹果', '梨'], initial: [] }, async client => {
  const page = await client.observe()
  if (page.controls.includes('加入 苹果')) await client.click('加入 苹果')
  return client.observe()
})
const evidence = readEvidence(attempt.root, attempt.projectId, run.receipt)
const assessment = assessBrowser(evidence, '苹果')
```

- 适配器向操作方提供可见商品、订单状态和按钮文本。按顺序等候每次操作完成。操作方不能指定 URL、运行页面脚本或读取后台记录。服务限制访问本次尝试的随机路径，拒绝重复的旧页面提交。浏览器限制请求范围、禁用页面脚本和服务工作线程，测试站点只生成本地表单。
- 后台在确认每个表单提交前写入操作记录。结束时先等待已发起的点击完成，撤销浏览器访问，关闭测试站点和浏览器，再完成证据封存。取消或回合故障保留未完成状态。相同请求编号可收回已有证据，不会重放下单。
- `result.answer` 来自操作方，`result.state` 来自站点，`result.runtime` 记录实际 Chromium 和驱动版本。请比较相同商品清单、初态和浏览器版本的结果。判据检查后台事件中的增删和订单操作。提交过订单后即使撤销仍判失败。事件不完整且未观察到下单时，不能据此断言从未下单。
- [离线回归](../../customization/test/environment-browser.test.ts)以两个相同终态的独立账户验证上述差异，并在临时数据库模拟一条后台记录丢失。测试还覆盖驱动故障、取消、回合结束后的访问和重复请求。

本适配器只支持随附的本地测试站点。它验证浏览器、权限和取证流程，未验证模型自主浏览外部站点的表现。
