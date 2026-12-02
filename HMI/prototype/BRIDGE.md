# 海洋工作台如何与 Codex、Claude Code 交互

直接打开 [index.html](index.html) 即可选择温盐剖面、调整压力窗、复核采样并查看计算结果。这些操作留在浏览器里。需要模型解释当前选择时，在工作区根目录启动随附的 Python 3.10+ 本地服务，打开终端打印的地址，选 Codex 或 Claude Code，检查要发送的证据，再点发送。

```bash
python3 HMI/prototype/server.py
```

默认地址为 `http://127.0.0.1:8765/`。已占用时可以加 `--port 8766`。实际调用沿用本机对应 CLI 可用的服务认证。页面可以打开而 CLI 未安装；状态栏会显示这一点。启动服务会查询两条 CLI 的版本。连接模型发生在主动提交后。

## 一次提交的边界

1. 浏览器截取当前剖面、压力窗、选中压力、测量值、按变量作出的质控决定、有效区间梯度与备注，并记录审阅版本。请求通过同源 JSON 发往本机端口。
2. 桥接读取固定的 [ocean-brief.md](ocean-brief.md)。Codex 通过 `developer_instructions` 加载该规程，Claude Code 通过 `--system-prompt` 加载。用户问题和证据以 JSON 从标准输入传给 CLI。桥接同时把同一份 context 存为独立临时目录中的只读快照，运行结束后清除。数据值与备注均作为观测内容处理。
3. Codex 使用 `exec --json --ephemeral --sandbox read-only --ignore-user-config`。Codex 的临时配置登记 `ocean` 这个必需的 stdio MCP 服务，工具白名单仅含 `ocean_sample` 与 `ocean_gradient`，对应操作预授权，并关闭命令执行、应用、插件、钩子、计算机与浏览器工具及联网搜索。Claude Code 使用 `-p --output-format stream-json --verbose`，保留空的内置工具列表，以 `--strict-mcp-config` 只登记该服务，允许其两个全限定工具名并关闭钩子。两条调用都以固定参数数组启动。[Codex 非交互模式与 JSONL 事件](https://developers.openai.com/codex/noninteractive/) · [Codex 配置选项](https://developers.openai.com/codex/config-reference/) · [Claude Code 程序化调用](https://code.claude.com/docs/en/headless) · [Claude Code 参数](https://code.claude.com/docs/en/cli-reference)
4. 服务将最终回复和实际收到的事件摘要一次性返回。Codex 的回复来自最后一个已完成的 `agent_message`，并检查 `turn.completed`。Claude 的回复来自成功的 `result`。两套 CLI 的原生工具开始和回执事件会显示“开始调用 ocean_gradient”“工具回执 ocean_gradient”等条目。模型自主决定是否用工具，服务只映射实际发生的事件，工具入参与完整原始输出不进入事件列表。没有终止事件或最终文本时，页面会收到错误。用户继续在原始采样旁审阅，采纳或撤销质控决定仍由工作台中的人工操作完成。

工具读取同一个快照。`ocean_sample` 返回指定压力、变量的原始观测、单位、证据 ID、采纳状态与备注。`ocean_gradient` 按两个相邻、窗内且均采用的原始端点重算压力梯度，返回两端证据，排除其中一端后会解释无法计算的原因。[领域工具源码](ocean_mcp.py) · [Codex MCP 配置](https://developers.openai.com/codex/mcp/) · [Claude Code MCP 与权限](https://code.claude.com/docs/en/mcp)

HarnessGrad 已有的 Codex 基座同样读取 `item.completed`，Claude Code 基座面向 benchmark 的任务目录与轨迹记录。这里使用独立的本机交互入口，结果直接返回当前审阅页面。[Codex benchmark 入口](https://github.com/zjunlp/HarnessGrad/blob/4f30759b71d6e9a083f64f528e29555ac077d9f1/base_harness/codex/agent.py) · [Claude Code benchmark 入口](https://github.com/zjunlp/HarnessGrad/blob/4f30759b71d6e9a083f64f528e29555ac077d9f1/base_harness/claude-code/agent.py) · [本机桥接实现](server.py)

## HTTP 约定

| 接口 | 输入 | 输出 |
|---|---|---|
| `GET /api/status` | 无请求体 | `codex_available`、`version`、`claude_available`、`claude_version`。版本在启动时读取，表示本机命令可执行。 |
| `POST /api/codex` | `{"request":"请核对所选压力层","context":{…}}` | `{"provider":"codex","text":"…","events":[{"type":"turn.completed","label":"本轮完成"}]}` |
| `POST /api/claude` | 同上 | 结构相同，`provider` 为 `claude`，事件类型来自 Claude Code。 |

POST 使用 `Content-Type: application/json` 和与页面一致的 `Origin`。一次最多 96 KiB、同时一个模型请求，150 秒超时后会终止该次进程组。返回 `{"error":"原因"}` 时保留相应 HTTP 状态，包括并发 409、CLI 缺失 503、超时 504。原始 stderr、环境变量和工具日志不会回传。服务绑定 IPv4 回环地址，静态文件读取范围为本目录。

## 验证记录

本机安装版本为 Codex CLI 0.172.0 和 Claude Code 2.1.111。用 Codex 的 `mcp get ocean --json` 核对了生效的 stdio 命令、快照路径和两个工具名。用 Claude Code 自身的 stdio 控制协议发送初始化与 `mcp_status`，收到 `ocean-profile@1.0.0` 的连接成功回执和两个工具名。这些检查均未发送模型推理请求。另外尝试了 Codex app-server 的原生 stdio 握手，当前沙箱的宿主状态目录只读，进程在初始化前退出，因此尚未在该客户端取得工具连接回执。

在包含 `HMI/` 的目录运行以下命令即可重复 HTTP 回归和工具协议检查。仅依赖标准库和 POSIX 本机进程。测试从自身路径定位桥接与工具，不需要模型账号或可监听的 TCP 端口。

```bash
python3 -I -B -m unittest discover -s HMI/tests -p 'test_*.py' -v
```

[桥接测试](../tests/test_bridge.py) 把原始 HTTP 报文送进实际请求处理器，再启动两个供应商各自的临时 CLI 替身。替身核验领域指令、当前快照与所登记命令，启动真正的海洋 MCP 子进程，握手、列出工具并查询采样和梯度。输出检查覆盖证据 ID、中文备注、梯度数值、工具事件及运行后删除快照。还验证了缺失 CLI、认证失败、无最终回复、超时、并发、来源与格式错误。[独立工具测试](../tests/test_ocean_mcp.py) 检查协议和数据边界。当前沙箱拒绝绑定本地端口，HTTP 使用内存连接；已认证供应商的线上生成仍待本机联测。
