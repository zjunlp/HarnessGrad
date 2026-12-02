# 四个领域工作台如何与 Codex、Claude Code 交互

直接打开[领域案例总览](cases.html)，选择海洋、具身、科学桌面或形式逻辑。选取样本、预演计划、调整曝光帧或更换逻辑前提都可以在浏览器里执行。需要模型解释当前选择时，在工作区根目录启动随附的 Python 3.10+ 本地服务，打开终端打印的地址，选 Codex 或 Claude Code，检查要发送的证据，再点发送。

```bash
python3 HMI/prototype/server.py
```

演示总览地址为 `http://127.0.0.1:8765/cases.html`。原有海洋入口仍为 `http://127.0.0.1:8765/`。已占用时可以加 `--port 8766`。实际调用沿用本机对应 CLI 可用的服务认证。页面可以打开而 CLI 未安装；状态栏会显示这一点。启动服务会查询两条 CLI 的版本。连接模型发生在主动提交后。

## 一次提交的边界

1. 用户发起复核时，前端把当前选择、领域证据、修订号和问题作为同一快照提交。HTTP 路由指定本次领域，后端同时校验快照的 schema 与该领域的规则。URL、schema 与注册的适配器共同约束当前证据类型。
2. 服务把该领域的固定规程作为 Codex 的 `developer_instructions` 或 Claude Code 的 `--system-prompt`。用户问题和证据以 JSON 从标准输入传给 CLI。MCP 在同一短生命周期的临时目录读取一份只读快照，运行结束后删除。
3. Codex 使用 `exec --json --ephemeral --sandbox read-only --ignore-user-config`。临时配置仅登记当前领域的 stdio MCP，并按其工具清单放行，命令执行、其他应用和联网搜索等保持关闭。Claude Code 以空内置工具集、`--strict-mcp-config` 和精确到领域的 `--allowedTools` 运行。工具映射来自服务端固定注册表。[Codex 非交互模式](https://developers.openai.com/codex/noninteractive/) · [Claude Code 的 MCP 配置](https://code.claude.com/docs/en/mcp)
4. CLI 正常完成后，服务一次性返回最终文字及已识别的本领域工具事件。Codex 提取最后一个 `agent_message` 并检查 `turn.completed`；Claude Code 读取成功的 `result`。回执会显示实际工具名，原始入参、运行环境和 stderr 留在服务端。用户仍可根据证据编号回到发送时的快照。

| 领域 / 快照 schema | 读取的领域规程 | 可用工具以及复核对象 |
|---|---|---|
| 海洋 `ocean-profile-review/v1` | [海洋规程](ocean-brief.md) | `ocean_sample` 读原始温盐值和复核决定；`ocean_gradient` 重算采用的窗内相邻端点。 |
| 具身 `embodied-review/v1` | [具身规程](embodied/brief.md) | `embodied_scene` 查二维场景与箱子，`embodied_plan` 区分预演、已执行动作与当前障碍。 |
| 科学桌面 `science-review/v1` | [科学桌面规程](science/brief.md) | `science_evidence` 查曝光帧、产物或检查项，`science_recompute` 从教学 CSV 复算差分测光。 |
| 逻辑 `logic-review/v1` | [逻辑规程](logic/brief.md) | `logic_check` 枚举前提可满足的赋值并检查结论，`logic_assignment` 定位一行反例或支持证据。 |

各领域的 Python 工具实现从 [同一个 stdio 协议入口](case_mcp.py) 启动，旧的 `ocean_mcp.py <快照>` 命令仍可使用。若扩展一个领域，需把固定名称及快照 schema 加入 `SCHEMAS`，并在对应目录实现 `brief.md`、带 MCP 描述的 `TOOLS`、`validate(context)` 与 `call(context, name, args)`。浏览器无法指定要导入的模块、工作目录或可执行程序。

HarnessGrad 已有的 Codex 基座同样读取 `item.completed`，Claude Code 基座面向 benchmark 的任务目录与轨迹记录。这里使用独立的本机交互入口，结果直接返回当前审阅页面。[Codex benchmark 入口](https://github.com/zjunlp/HarnessGrad/blob/4f30759b71d6e9a083f64f528e29555ac077d9f1/base_harness/codex/agent.py) · [Claude Code benchmark 入口](https://github.com/zjunlp/HarnessGrad/blob/4f30759b71d6e9a083f64f528e29555ac077d9f1/base_harness/claude-code/agent.py) · [本机桥接实现](server.py)

## HTTP 约定

| 接口 | 输入 | 输出 |
|---|---|---|
| `GET /api/status` | 无请求体 | `codex_available`、`version`、`claude_available`、`claude_version`。版本在启动时读取，表示本机命令可执行。 |
| `POST /api/codex` | `{"request":"请核对所选压力层","context":{…}}` | `{"provider":"codex","text":"…","events":[{"type":"turn.completed","label":"本轮完成"}]}` |
| `POST /api/claude` | 同上 | 兼容海洋旧页面，`provider` 为 `claude`，事件类型来自 Claude Code。 |
| `POST /api/<domain>/<provider>` | domain 为 `ocean`、`embodied`、`science` 或 `logic`，provider 为 `codex` 或 `claude`。请求体结构同上。 | 新增案例额外返回 `domain`；旧海洋响应字段兼容。领域和快照不匹配返回 400，未知路由返回 404。 |

POST 使用 `Content-Type: application/json` 和与页面一致的 `Origin`。一次最多 96 KiB、同时一个模型请求，150 秒超时后会终止该次进程组。返回 `{"error":"原因"}` 时保留相应 HTTP 状态，包括并发 409、CLI 缺失 503、超时 504。原始 stderr、环境变量和工具日志不会回传。服务绑定 IPv4 回环地址，静态文件读取范围为本目录。

## 验证记录

海洋初版验收使用 Codex CLI 0.172.0 和 Claude Code 2.1.111。用 Codex 的 `mcp get ocean --json` 核对了生效的 stdio 命令、快照路径和两个工具名。用 Claude Code 自身的 stdio 控制协议发送初始化与 `mcp_status`，收到 `ocean-profile@1.0.0` 的连接成功回执和两个工具名。这些检查均未发送模型推理请求。另外尝试了 Codex app-server 的原生 stdio 握手，当前沙箱的宿主状态目录只读，进程在初始化前退出，因此尚未在该客户端取得工具连接回执。

三个新增领域在本机 Codex CLI 0.173.0 上逐项验收。将生产桥接生成的 `mcp_servers=…` 原样传给 `codex -c '<注册配置>' mcp get <domain> --json`，三次均返回已启用的 stdio 注册。核对了解释器 `/usr/bin/python3`、参数 `-I -B <case_mcp.py 绝对路径> <domain> <本次快照路径>` 和上表每域的两个 `enabled_tools`。同机 Claude Code 2.1.111 直接读取三个前端生成的快照，初始化后查询 `mcp_status`。三个 MCP 均返回 `connected`，每个连接各列出上表对应的两个工具。以上均为 CLI 注册或握手检查，没有提交模型问题。

在包含 `HMI/` 的目录运行以下命令即可重复 HTTP 回归和工具协议检查。Python 桥接与协议测试依赖标准库和 POSIX 本机进程；三项新案例的前端快照集成测试同时需要 Node.js。测试从自身路径定位桥接与工具，不需要模型账号或可监听的 TCP 端口。

```bash
python3 -I -B -m unittest discover -s HMI/tests -p 'test_*.py' -v
```

[桥接测试](../tests/test_bridge.py) 把原始 HTTP 报文送进实际请求处理器，再启动两个供应商各自的临时 CLI 替身。替身核验领域指令、当前快照与所登记命令，启动真正的海洋 MCP 子进程，握手、列出工具并查询采样和梯度。输出检查覆盖证据 ID、中文备注、梯度数值、工具事件及运行后删除快照。还验证了缺失 CLI、认证失败、无最终回复、超时、并发、来源与格式错误。[独立工具测试](../tests/test_ocean_mcp.py) 检查协议和数据边界。实际执行 `python3 -I -B HMI/prototype/server.py --port 0` 时，当前沙箱拒绝在 `127.0.0.1` 开设监听端口，返回 `Operation not permitted`。HTTP 自动化检查使用内存连接，带真实端口和模型回复的整轮交互仍待本机联测。

[多领域集成测试](../tests/test_case_mcp.py) 直接用三个新增前端的 JavaScript 模型生成快照，分别提交给 Codex 与 Claude Code 的本机命令行替身。两种替身都用桥接实际配置的参数启动 MCP，列出该域的工具，核验跨域工具调用被拒绝，再读取真实领域工具的值。HTTP 响应中的领域、事件回执以及结果一起核对。此测试可离线复跑。
