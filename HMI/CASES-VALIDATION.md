# 领域工作空间验收

## 用户可复现的检查

1. 在仓库根目录运行 `python3 HMI/prototype/server.py`，打开打印的根地址。检查左侧常驻会话、右侧领域工具和基座状态。输入 `/status` 检查工作目录与权限。
2. 在海洋页输入 `/layer 125 SA`，检查右侧高亮与输入框上方选区。移至 250 dbar 排除绝对盐度，再恢复；有效相邻区间应当经历 5 → 3 → 5。
3. 在一次真实模型回复中继续追问，用右上角历史恢复同一会话。若基座请求工具授权或澄清，直接在该轮作答。用 `@` 带入证据，点回执里识别出的采样引用，核对该轮实际使用的样本。
4. 选右侧项目文件打开文本，再打开一个实际有修改的文件的 Git 差异。这两个视图使用 `--workspace` 指定的目录。
5. 切换至其他领域，对照[四个演示及预期数值](README.md)实际操作。手机上默认进入对话，可在顶端切换至领域图，引用也可带回相应面板。

## 自动化验收

```bash
python3 -B -m unittest discover -s HMI/tests -p 'test_*.py'
node --test HMI/tests/*.test.cjs
python3 -B HMI/tests/browser_templates.py --suite templates
python3 -B HMI/tests/browser_templates.py --suite surface
python3 -B HMI/tests/browser_templates.py --suite sessions
```

Python 需要 3.10+，浏览器脚本使用 Firefox，可用 `--firefox /path/to/firefox` 指定启动器。浏览器命令在临时目录中分别以 1440 px 与 390 px 宽度打开实际页面。静态运行不会请求模型。使用可选的 jsdom，运行 `node HMI/tests/session-client.integration.test.cjs` 可对两种 CLI 的六轮协议测试从浏览器客户端贯通至 Python 处理器、SQLite 和 MCP 子进程，包括粘贴两张图片后按原始字节回读。同机其他仓库已有 jsdom 时可用 `NODE_PATH` 指向其 node_modules。独立的[会话客户端测试页](tests/session-client.browser.html)覆盖流式状态、连续对话、审批、提问、计划、命令输出、差异、故障恢复与历史。

| 被测对象 | 可核查的证据 |
|---|---|
| 海洋 | 原始采样与梯度独立复算，证据能定位回压力层。[领域规则测试](tests/review.test.cjs) · [MCP 测试](tests/test_ocean_mcp.py) |
| 具身 | 改障碍使旧计划失效，时间线预演与执行分别计数；重新规划和单步回执可核查。[仿真测试](tests/embodied.test.cjs) |
| 恒星测光 | 教学 CSV 归算和浏览器操作交叉验证，排除 F06 后的结果可从电子计数复算。[产物生成办法](prototype/science/README.md) · [复算测试](tests/test_science_case.py) |
| 命题逻辑 | 两个题共 24 种前提组合的赋值、结论、反例与 Python 领域工具交叉核对。[逻辑测试](tests/test_logic_case.py) |
| 基座与文件 | 原生线程恢复、工具和问题回填、取消与历史持久化用协议替身测试；原生 stdio MCP 用真实子进程测试。文件目录、文本和 Git 差异使用临时真实工作树。[会话测试](tests/test_sessions.py) · [文件与 Git 测试](tests/test_project_views.py) |

实机上 Codex 0.173.0 和 Claude Code 2.1.111 均完成原生初始化并列出海洋领域的两项 MCP 工具。另用真实 Codex 启动线程并提交 125 dbar 查询，CLI 接收该轮后报告传输错误并尝试重新连接；当场取消，未收到模型文字或工具调用。当前环境直接监听回环地址也返回 Operation not permitted。用已登录且可访问模型的本机 CLI 可按上面的步骤完成该项检查。[运行说明](prototype/BRIDGE.md)
