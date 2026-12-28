# 用 DeepSeek Harness 答题

在 Console 选择 **DeepSeek Harness**，或在命令行指定 `--harness deepseek-harness`。答题使用 DSH 的原生 `headless` 会话。定制、审查和模型评分仍由单独安装的 Pi SDK 负责。答题模型可以使用其他厂商或自建网关提供的模型。

## 安装和离线检查

以下命令从仓库根目录执行。按[本地运行指南](README.md#run-locally)准备 Linux x86-64、Node.js 26、Pi SDK、系统 Python 和 Bubblewrap。已经安装过固定版 DSH 的机器可以复用同一安装库。新增安装时需要下载运行文件。

```sh
harnessgrad harness install deepseek-harness --version 0.3.0-rc.5 --runtime-only
node customization/src/deployment-check.ts --headless --json
node customization/src/cli.ts doctor
```

工具权限与隔离协议已在固定版 `0.3.0-rc.3`、`0.3.0-rc.4` 和 `0.3.0-rc.5` 上通过验证。安装时如指定了 `--install-root`，请将服务的 `HG_HARNESS_INSTALL_ROOT` 设为相同的绝对路径。保留安装回执、配套 Node.js 和完整 npm 目录，包括权限和相对符号链接。单独复制 `dsh`、把它放进 `PATH` 或设置实验用的 `HG_DSH_ROOT` 都无法注册答题底座。服务直接启动核验过的 CLI，无需运行实验适配器。

离线检查不调用模型。若列表缺少预期版本，请逐项检查安装库、Node.js、npm 树、用户命名空间和 `HG_BWRAP_BIN`。一台机器安装了多个底座时，检查通过仍需确认列表中有目标版本。详见[部署检查](deployment.md)。

## 配置答题模型

在 Console 设置答题模型、地址、密钥和 DSH 的请求协议，或在服务启动环境中配置以下变量。定制端的 `HG_CUSTOMIZATION_PI_WIRE_API` 独立生效。

| 服务环境变量 | 用法 |
| --- | --- |
| `HG_CUSTOMIZATION_ACTOR_MODEL` | 填写网关实际接受的模型 ID。DSH 通过临时的 `llm-pi-ai` 配置使用该 ID，保留命名空间与版本后缀，如 `org/qwen3.5-27b:local`。 |
| `HG_CUSTOMIZATION_ACTOR_BASE_URL` | 填写兼容接口的根地址，如 `https://gateway.example.org/v1`。只允许 HTTPS 或本机回环 HTTP，地址中不能带凭据、查询串或片段。 |
| `HG_CUSTOMIZATION_ACTOR_API_KEY` | 由服务进程保管。使用私有的环境配置或 Console 设置，勿写入任务、Skill 或交付包。 |
| `HG_CUSTOMIZATION_ACTOR_DEEPSEEK_HARNESS_WIRE_API` | 默认 `openai-completions`，请求 `/chat/completions`。选 `openai-responses` 时请求 `/responses`。 |
| `HG_CUSTOMIZATION_ACTOR_THINKING_LEVEL` | 默认 `default`，由提供方决定。可选强度取决于模型 ID 和协议。未识别的别名只能选默认值。 |

两种协议都要求 Bearer 认证、流式 SSE 和函数工具调用。Responses 请求使用 `store: false`，逐轮携带上下文，不依赖提供方的会话或上次响应 ID。模型代理只转发选定的协议，不会因报错自动切换接口。自定义模型 ID 能传给网关，具体模型可用性仍取决于网关和账号。Console 测试连接及真实试用均可能计费。

新任务使用配置中的默认协议，也可以在提交时指定协议。再次试用已交付版本或打开工作台时，沿用该版本的受测协议。仅改变新任务的默认协议，不会使已测版本的配置比较显示为变化。若受测协议已不可用，服务会阻止启动并提示核对配置。

## 发起一次试用

在服务运行后，用 [CLI](cli.md) 查看版本并提交任务。下面显式选择 Chat Completions。若网关提供 Responses，将 `--actor-wire-api` 的值改为 `openai-responses`。JSON 请求中的对应字段为 `actorWireApi`。

```sh
node customization/src/cli.ts status
node customization/src/cli.ts start --follow \
  --harness deepseek-harness --version 0.3.0-rc.5 \
  --actor-wire-api openai-completions --policy trial \
  --goal '自取订单填 P，补寄订单填 R。每行输出订单号、一个空格和代码，保留前导零。' \
  --trial '001 自取' --expected '001 P' --exact
```

查看答题记录时，分别核对模型请求次数、用量覆盖、组件读取、工具执行和任务评分。DSH 已关闭额外的会话命名请求。一次试用仍可能包含多轮工具调用与多次模型请求。提供方未返回用量时，请查看已报告用量的请求数。试用通过只说明本次输入的结果。

## 受管试用的权限和证据

- 每题使用临时工作目录、用户目录和独立网络命名空间。服务把模型密钥留在宿主端。DSH 通过本地代理访问指定接口，模型会看到任务、注入的指令和返回的工具内容。请勿提交敏感材料。
- 内置工具限于 `skill`、`read`、`edit`、`write` 和 `bash`。文件工具只允许工作区和临时目录下的路径。DSH 使用 `workspace-write` 和 `never` 审批策略，拒绝提权，禁用后台任务和子 Agent。终端另有隔离层，无法访问 CLI 会话、模型套接字和真实凭据。脚本只可使用已提供的命令和[已准备的依赖](scripts.md)。
- 根目录的 `AGENTS.md` 用于项目指令。`.agents/skills/<name>/` 下的组件及任务输入只读。首轮看到技能摘要只代表发现。原生 `skill`、显式 `/name` 展开或完整的文件读取，须在模型上下文中核对正文后才记为读取。脚本退出码来自工具执行事件，读取和执行分别记录。
- [文件任务](file-tasks.md)按声明的路径和编码收集交付文件。模型因令牌上限中断时，已收集的安全文件可保留在未确认回执中。只有 CLI 正常退出、会话与结束事件一致、文件检查通过，才确认答题完成。

## 本地 MCP 和交付

支持在独立沙箱中通过 stdio 启动的本地 Python MCP 服务。需要支持 `--disable-userns` 的 Bubblewrap。每个已选服务都应向模型提供至少一个工具，只有注册并实际调用的工具才有调用记录。记录使用 DSH 公开工具名，较长的名称可能已被缩短。请用公开输入核对返回值。

轻量包可在服务主机上离线验装。以下命令会读包并在隔离环境中运行随附的本地服务，请先审查来源和代码。

```sh
node customization/src/deploy.ts verify plugin.zip --json
```

验装使用实际 DSH 和沙箱内的模拟接口，核对技能来源、项目指令、MCP 注册和移除结果。另行运行代表任务才能判断模型是否会正确使用组件。按[交付指南](delivery.md)执行目标项目预检、安装及卸载。

轻量包中的 `deepseek-mcp.yml` 安装到 `.dsh/harnessgrad-mcp.yml`。在目标项目直接使用 DSH 时，每次都要显式指定补丁。以下命令会使用目标机器的模型配置，可能计费。

```sh
dsh --profile headless --patch .dsh/harnessgrad-mcp.yml "你的任务"
```

不含 MCP 的项目可省略 `--patch`。手动运行时请核对项目权限、同名技能来源和工具列表。受管试用的终端隔离与模型代理不会随项目自动启用。

**完整环境包**从目标机器的 `PATH` 启动 `dsh`。**完整独立包**携带经核验的 npm 树和配套 Node.js，要求管理员分别为 `deepseek-harness` 和 `node` 的精确摘要配置分发授权及许可说明。组件要求另一份 Node.js 时无法生成独立包。依赖 Python、MCP 或其他未封存资源的项目请使用轻量包。

完整包需在兼容的 Linux 主机上解压，保留相对符号链接和执行权限。审查内容后运行 `sh start.sh --check` 核对完整性。还需配置自己的模型和凭据，使用 `sh start.sh "你的任务"` 测试工具、权限与实际答题。完整性检查不验证模型兼容性或答题结果。
