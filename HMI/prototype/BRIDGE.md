# 浏览器会话与本机基座

在工作目录运行服务并打开打印的地址。启动服务读取项目与 CLI 状态，首次提交自然语言任务时才开始模型轮次。

```bash
python3 HMI/prototype/server.py
```

| 启动选项 | 用途 |
|---|---|
| `--workspace PATH` | 指定 agent 和文件栏使用的项目目录。默认是当前工作目录 |
| `--domain ocean\|science\|embodied\|logic` | 设置访问根地址时打开的领域，默认是海洋 |
| `--port 8766` | 改用另一回环端口 |
| `--resume-thread UUID` | 明确指定要继续的已有原生线程。一般使用右上角的「会话历史」即可 |
| `--permission read-only` | 要求模型以只读模式工作；默认的 `workspace-write` 允许在工作区内操作 |
| `--state-dir PATH` | 指定会话存储位置。默认在用户状态目录下的 `harnessgrad/hmi`，按项目和基座隔离 |
| `--base-agent codex` 或 `--base-agent claude` | 启动器可明确声明宿主，用于无法从项目或父进程推断的场合 |
| `--terminal` | 开启供人直接输入的项目终端；使用启动器打印的含密钥地址 |

项目 `harness.json` 的 `external_adapter`、启动环境及可选的启动参数用来确定基座，没有任何浏览器端的基座选择操作。普通终端无其他配置时使用 Codex。同一个项目在两个基座下有各自的历史。需要从笔记本打开远端上的本机服务时，在笔记本执行 `ssh -N -L 8765:127.0.0.1:8765 用户@服务器`。

## 一轮工作如何执行

- 浏览器将用户消息、可选文本或图像附件及当时的领域快照提交给当前会话。同一轮的重试标识可防止重复发起模型请求。
- Codex 使用 `codex app-server` 的原生线程和 turn 接口，Claude Code 使用流式 CLI 协议和原生会话恢复。服务将线程标识持久化；刷新浏览器、翻阅历史或从同一会话继续提问可以接回已有记录。[原生协议实现](agent_protocol.py) · [会话存储与恢复](session_runtime.py)
- 文字增量、计划、工具输出、差异、审批与问题按所属轮次显示。审批和答复回到等待中的工具调用。用户可停止正在运行的一轮。服务进程意外退出时会将中断轮次记入历史。
- 浏览器中的 `/` 提供会话和领域命令；`@` 提供当前领域的对象。文件引用可定位到项目文件和行，领域引用可定位到记录并读取发送时的证据。本地领域指令回执、输入草稿及人工交互状态保存在当前浏览器。原生会话消息、提交的快照及文本、图片附件保存在本机 SQLite。[会话客户端](session-client.js) · [领域操作接口](case-review.js)
- 模型调用的领域 MCP 从该轮经校验的快照读取数据。海洋提供 `ocean_sample` 与 `ocean_gradient`；测光提供 `science_evidence` 与 `science_recompute`；搬运提供 `embodied_scene` 与 `embodied_plan`；逻辑提供 `logic_check` 与 `logic_assignment`。[领域工具注册与校验](case_mcp.py)
- 支持直接粘贴截图或选择 PNG、JPEG、WebP，提交前可预览、删除。每轮最多四个附件，其中最多两张图片，单张 2 MiB、合计 3 MiB。两种基座均接收原生视觉消息，历史缩略图按需读取。
- 右侧的「项目文件」和「Git 变更」从实际工作目录读取数据，区分暂存与未暂存差异，可将文件路径带回输入框。人手动输入的终端与模型请求的执行权限分别管理。[项目视图实现](project_views.py)

## 对照 DeepSeek Harness

核对版本为 `5badb150`。下表是本次实际阅读的上游源码、测试和界面材料。

| 上游可以观察到的行为 | 本版对应的交互 |
|---|---|
| 输入、连续追问、助手回复、工具调用在同一会话流中；端到端测试连续发起十二轮，其中两轮检查实际工具调用的归属。[上游会话测试](https://github.com/deepseek-ai/deepseek-harness/blob/5badb15009ae1756c3afe0ae0cef1faafc290ccc/apps/web/tests/chat-continuous-conversation.e2e.ts) | 常驻会话和输入框、原生线程恢复、每轮工具过程、历史、停止与重试 |
| 客户端将聊天、命令、会话、附件、审批、用户问题、轨迹、文件栏等功能组合进同一个应用。[Web 入口](https://github.com/deepseek-ai/deepseek-harness/blob/5badb15009ae1756c3afe0ae0cef1faafc290ccc/apps/web/src/main.ts) · [客户端包](https://github.com/deepseek-ai/deepseek-harness/tree/5badb15009ae1756c3afe0ae0cef1faafc290ccc/packages/client) | 同一轮里回答问题或处理授权；右侧查看文件、差异、剖面或场景；当前领域对象可以回到对话 |
| 用户可以在工作区侧栏操作会话级 PTY；DeepSeek 使用 xterm.js 处理终端呈现与键盘输入。[上游终端设计](https://github.com/deepseek-ai/deepseek-harness/blob/5badb15009ae1756c3afe0ae0cef1faafc290ccc/.agents/notes/implemented/feature/2026-09-09-web-sidebar-terminal.md) | 可选的本机人用终端按会话工作，本版的浏览器呈现为行模式。全屏终端程序尚无屏幕仿真 |

商业领域产品的材料来自厂商公开指南及官方界面示例。领域交互分别借鉴 NotebookLM 的引用回源、Elicit 的逐项证据核对，以及可直接操作的图表与对象。[产品案例与一手链接](../research/product-cases.md) · [组件如何实现](templates.html)
