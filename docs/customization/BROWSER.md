# 离线浏览器回合

[浏览器适配器](../../customization/src/environments/browser.ts)用真实的无头 Chromium 操作一个临时购物车站点，适合检查终态和全过程约束。站点只监听本机回环地址，不使用真实账户、支付系统或外部商户。每次尝试分别创建浏览器进程、用户目录、站点入口和后台账户。浏览器组件是一个可选依赖。普通文本、文件和服务任务不需要安装它。

## 运行离线测试

先在可信位置准备 Playwright Core 和相应的 Chromium Headless Shell。运行过程不自动下载软件。下例中的 `repo`、`driver` 和 `browsers` 分别为仓库、含 `package.json` 的 Playwright Core 包目录和浏览器缓存目录的绝对路径。Python 版 Playwright 自带的 `playwright/driver/package` 也可作为驱动目录。需要支持 Chromium 沙箱的本机系统和 Node.js 26。

```bash
export HG_CUSTOMIZATION_PLAYWRIGHT="$driver"
export PLAYWRIGHT_BROWSERS_PATH="$browsers"
outside="$(mktemp -d)"
cd "$outside"
TMPDIR="$outside" node --test "$repo/customization/test/environment-browser.test.ts"
```

未设置 `HG_CUSTOMIZATION_PLAYWRIGHT` 时，真实浏览器测试显示跳过。指定路径后，驱动、浏览器或沙箱不可用会使测试失败。环境不会改用模拟浏览器，也不会关闭 Chromium 沙箱。

## 接入与核对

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
