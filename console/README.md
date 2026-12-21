# HarnessGrad 实验台 · hg-console

一个以**只读观察**为主的 Web 控制台，用来在共享 Linux 机器上看真实的 run、真实的逐轮
diff 和轨迹。改 harness 走**编辑**屏（左：文件树与代码；右：与助手的对话），跑实验走
**启动**屏（受服务端守卫保护）；观察页仍然不修改实验。

全站使用同一套侧栏。

- **实验与评测**包含实验列表、启动实验、轨迹、版本和证据导出。
- **定制 Harness**包含领域定制和插件库。
- 两组导航之后是**编辑 Harness**和**个人工作台**的独立入口。个人工作台打开指南（`/evolve.html`），可通过 `/evolve.html#local-quickstart` 直达本机启动步骤。个人工作台由 `harnessgrad personal serve` 在本机独立启动。
- 侧栏下部独立显示正在运行的实验，公开资源链接位于分隔线下方。

实验详情按启动配置区分单点测量和多轮研究，保留任务所在的训练或评测池。运行时显示已写入的轨迹，结束后显示最后记录的轮次及已知的复用来源。内置方法和新启动的自定义方法按本次记录显示名称。旧快照缺少可核实的名称时显示 `—`。

在**启动实验 → 选择 Harness**中选定起始版本。「只评测」和「多轮改进」都使用这个选择。

- **内置 Harness** 默认选中 `loop`，可以从下拉框更换。
- **自己导入** 支持 tar.gz、tar 或 zip 归档（最大 20 MiB，解包上限 200 MiB）。将 `harness.json` 放在归档根目录或唯一的顶层文件夹中，声明的入口须支持 `entrypoint --task task.json --workdir dir`。验证成功后会自动选中并显示名称。点击「重新导入」可替换本次选择，之前的候选仍会保留。
- **从版本库选择** 可以在版本树中展开分支，也可以按库名、版本号或方法搜索。以前导入或编辑保存的 Harness 在「已保存的候选」中可以直接选用。需要手动建树时，进入「管理版本库 → 新建库」，从已保存的候选建立初始版本。

从启动页发起实验时，Console 用数据集、Harness 和运行 ID 末六位自动生成名称。实验列表可按名称或 ID 搜索。名称仅保存在 Console 的启动记录中，不影响评测或基线复用。历史实验没有名称时仍按原方式显示。

- **只评测**执行第 0 轮，点**开始评测**并确认。完成后在本页查看总分和逐题得分。点**配置改进实验**可沿用版本与配置相符的已测分数。
- **多轮改进**从所选版本开始。在**执行预算**中选改进方法、改进 Harness 和模型，填写改进轮数，再点**核对改进配置**。确认后，在实验列表中查看逐轮得分和改动。

新建实验默认选择**只评测**，使用 `demo` 全部训练任务、`mock` 求解模型、每题一次、并发 1。可在**求解配置**中修改数据集和模型，确认后才会启动。API 和 CLI 支持其他试跑次数，复用基线时沿用其配置。旧版 `/submit.html`、`?view=archive` 和历史提交回执链接继续可用。

如果当前环境没有 `demo` 数据集，启动页沿用服务端默认配置。手动切换到内置 `loop` 会选中 mock。选择 `deepseek-harness` 或 `codex` 会切到模型 API，优先使用匹配的求解配置。缺省时分别填入可编辑的 `deepseek-flash`（`https://api.deepseek.com/v1`）和 `gpt-5.4`（`https://api.openai.com/v1`）。切换模型来源或上述内置配置会清空手填的密钥。各 CLI 的安装和鉴权需要在运行环境中单独准备。

多轮改进时，在「执行预算」选改进方法和改进 Harness。DSH 与 Codex 各自支持以下「改进模型来源」。改进端和求解端独立配置，切换改进 Harness 或来源会清空本次填写的改进端点、密钥和模型。

| 改进模型来源 | 选择模型与鉴权 |
| --- | --- |
| 使用默认配置 | 沿用对应 CLI 的服务和鉴权。DSH 默认使用注册表中的 `deepseek-flash`。Codex 未指定模型时沿用 CLI 默认值。下拉建议来自本机配置和 Codex 可见的模型缓存，使用自定义 Codex 提供方时只显示对应配置。清空模型名可恢复默认值。 |
| 模型 API | 填写改进端的 API 基址和独立密钥，从返回的列表选择模型。地址应含服务所需的路径前缀，例如 `/v1`。 |
| 已有服务 URL | 填写地址，按需填写服务密钥。仅提供主机及端口时会补上 `/v1`。 |
| 本地模型目录 · vLLM | 选择改进模型目录，单独启动该服务。就绪后自动绑定模型，核对配置后再启动实验。 |

「模型 API」和「已有服务 URL」在填写连接信息后自动请求 `GET <基址>/models`。列表可搜索，只有一个模型且输入框为空时自动填入。可点击「刷新模型列表」重试，服务不提供列表时可手填完整模型 ID。请只向可信端点发送密钥，地址中不要包含凭据。识别到模型不代表支持工具调用。

改进始终由所选 CLI 执行。DSH 需要已构建的 `HG_DSH_ROOT`、可执行的 Node（可设 `HG_DSH_NODE`）和 `HG_IMPROVER_DSH_HOME`，Codex 需要可执行的 CLI。选择「使用默认配置」时，DSH 还需 `DEEPSEEK_API_KEY` 或已准备好的凭据文件，Codex 需登录或服务商配置。若配置声明了 `env_key`，应设置对应变量。

明确选择其他连接时，Console 为本次运行设置 `--improver-connection` 和 `HG_METHOD_BASE_URL`、`HG_METHOD_MODEL`、`HG_METHOD_API_KEY`。密钥不进入命令行或预检请求。DSH 使用 Chat Completions，Codex 使用 Responses。预检只检查本机条件。确认启动后，驱动默认先用所选接口验证结构化工具调用，这一步会请求一次改进模型，可能产生费用。只评测、No-op 和提高步数上限均可离线使用，选择后两种方法时默认将改进 Harness 设为 `none`。

DSH 选「模型 API」且模型 ID 为 `deepseek-flash` 时，每次请求默认最多输出 256K（262144）个 token，包含推理用量。临时适配器采用 DSH 内置 Flash 的 100 万 token 上下文窗口配置。较长的输出可能增加耗时和费用。其他模型 API、已有服务 URL 和本地 vLLM 仍请求 8192，选择「使用默认配置」时保留 CLI 自身设置。实际可用上限取决于服务端。

使用独立连接时，DSH 在本次运行的临时目录中写入未压缩的 JSONL 会话。若退出时会话末尾明确记录 `max-tokens`，实验详情会提示尚未完成的改进轮次与请求上限。已完成的评测分数保留。缺少该记录的历史实验仍显示原来的状态。

> **浏览与启动**
> 浏览实验、轨迹和版本不会修改记录。`POST /api/runs` 只从 `/launch.html` 的确认弹窗调用，并在预览
> 和真正起跑时共用同一套 driver、预算目录与参数守卫。界面里拿不到的数据一律显示 `—`
> 或错误；不显示 0 冒充未知，不编造分数、行号或文件内容。

---

## 运行

### 本机首次试用

在 Linux 或 WSL 2 上准备 Git、[uv](https://docs.astral.sh/uv/getting-started/installation/) 和可用的 bubblewrap 用户命名空间。在项目根目录运行以下命令，按需下载 CPython 3.12 和 Loop 依赖并启动服务。

```bash
./install.sh --console
```

如需离线重启，在新终端运行 `source ~/.venvs/harnessgrad-console/bin/activate` 激活环境，再从项目根目录运行 `python -m console.quickstart --port 4460`。

打开 `http://127.0.0.1:4460/launch.html`。快速启动会在用户状态目录（默认 `~/.local/state/harnessgrad`）下创建私有的 `console`、`runs` 和 `budget` 子目录，分别用于状态、结果和预算。设置 `XDG_STATE_HOME` 可切换状态目录。已指定的 `HG_CONSOLE_STATE_ROOT`、`HG_CONSOLE_RUNS` 或 `HG_CONSOLE_BUDGET_DIR` 优先使用，需由部署方准备。快速启动不会改已有目录的权限，不会自动下载模型、联网安装依赖或发起实验。

Quickstart 会检查内置 Loop 的 Python 环境。首次使用时如有 uv 和本地缓存，会尝试离线准备。缺少缓存时，先确认本机有 uv 和所需 Python，允许下载依赖后在项目根目录执行以下命令，再在预检处点“重试”。

```bash
python tools/configure_harness.py --harness base_harness/loop --fetch
```

已有运行环境请通过 `HG_HARNESS_RUNTIME_ROOT` 指向原位置。不要直接搬动已生成的虚拟环境。更多信息见[运行环境准备](../docs/getting-started.md#prepare-the-components-you-will-use)。

选择内置 loop、只评测、demo、mock，核对 4 道训练题后确认启动。实验列表默认显示全部，单独筛选多轮实验可访问 `/?kind=study#/runs`。列表有运行中的实验时每 2.5 秒检查，空闲时每 6 秒检查，回到前台会立即刷新。没有任务判定时不显示分数。改进轮数为上限，方法主动停止会显示实际完成轮数。多个窗口短时间内可共享同一服务的 Loop 预检成功结果，最多 2 秒，实际启动仍单独校验。

**共享资源**：同一计算资源上的所有实例、旧提交服务和 CLI 必须使用同一预算目录和容量。快速启动的默认预算只在同一用户状态目录下共享。多人在不同主机上试用可分别启动各自的本机实例。Console 没有多用户鉴权，不要公开端口或共用私有凭据。

### 观察已有运行或手动配置部署

Console 随源码和 Python wheel 提供已构建的前端文件。以下最小命令仅用于观察结果。要启动实验还需要在服务启动前配置下表中的共享预算目录并准备 Harness 运行环境。

```bash
# From the HarnessGrad checkout
mkdir -p "$PWD/runs"
HG_CONSOLE_RUNS="$PWD/runs" python3 console/server.py --port 4460
# 打开 http://127.0.0.1:4460/
```

只绑 `127.0.0.1`；`--host` 不再接受非该地址的监听。API 的 Host 必须是实际端口上的
`127.0.0.1` 或字面量 `localhost`，有 Origin 时必须与 Host 完全同源；拒绝跨站
`Sec-Fetch-Site`；静态页面 GET 也受同样检查，外站链接的跨站导航会被拒绝，
请在地址栏直接打开。无 Origin 的本机 CLI 仍可使用。提交上传/删除保留更严格的原有
`127.0.0.1` Origin 规则。请勿通过代理或其他域名访问 API。此检查不是身份认证，
同一主机上的其他进程仍可访问，不能将服务暴露给不可信用户。

JSON POST 需要单个 Content-Length（最多 1 MiB）、`Content-Type: application/json`
（可带 UTF-8 charset），不支持 Transfer-Encoding。提交归档上传使用评测接口的大小限制。
`/api/settings/test` 仅接受 POST。测试定制模型时，草稿地址与该角色当前生效的地址不同时，须提供对应密钥。
测试实验端点和编辑助手端点时，基准是已保存地址。测试请求禁止跟随重定向。更换已保存的端点或在启动时覆盖
任务端点，须同时提供对应密钥。实验编辑器使用所选 CLI Meta-Harness 自身的 provider 配置。
为避免路径本身包含令牌，设置及启动预览只显示没有 userinfo、查询或片段，且路径为
空、`/` 或 `/v1` 的 HTTP(S) 地址。定制模型设置还显示 `/compatible-mode/v1` 和
`/api/paas/v4`。这些路径也可带尾斜杠。其他合法自定义路径显示为已配置但隐藏。
编辑已保存的配置时，服务地址和密钥留空可沿用原值。启动 task 时留空使用原地址及其绑定密钥。
预检会拒绝带 userinfo、查询、片段或控制字符的地址。测试失败会返回脱敏的错误类型。
编辑助手的“测试连接”只请求服务地址下的 `GET /models`，不生成回复。填写模型名称后，
Console 还会检查返回的列表中是否有完全匹配的模型 ID。旧客户端不传 `model` 时只检查列表接口。
失败时 `ok` 为 `false`，`code` 区分连接被拒绝、超时、鉴权、路径、模型未列出等情况。
上游 HTTP 错误还会返回数值 `status`。模型未列出可能与权限或列表覆盖范围有关。
服务端不会返回上游响应正文、异常文本或模型列表。列表检查通过不保证实际推理可用。
`POST /api/explain` 可能调用模型，即使无 Origin 的本机调用也一样；仅在明确授权后使用。

观察已有结果只需将 `HG_CONSOLE_RUNS` 指向结果根目录；上例与源码 checkout 的默认运行结果目录一致。空列表时先核对该路径。启动实验或候选试跑还需要数据、模型端点及共享预算配置；预览中检查任务池、模型角色和预算。`rounds=0` 不表示只运行一题，可能测量整个选定任务池。

启动页提供标明为 fixture 的 `demo`，可配合 mock 后端验证流程；它不是公开 benchmark。实验启动需要 Linux 与可用的 bubblewrap 用户命名空间；Windows/macOS 可在 Linux 主机或虚拟机中运行 Console。缺少 bubblewrap 或无法建立命名空间时，预检会给出原因，不会启动实验。

编辑屏保存候选后，可点击“使用此候选启动实验”，也可在启动页的 task-harness 列表选择候选。预览绑定候选的内容与文件系统摘要；预览后修改候选会导致启动拒绝，需要重新预览。不要直接修改已经启动的候选或运行记录。

在启动页选择**改进 Harness** 后，可以从**改进方法**中选择内置方法或已注册的自定义方法。自包含方法可将改进 Harness 设为 `none`。启动时会固定自定义方法的源码摘要，并在私有运行目录保存快照。接口见[自定义方法接口](../docs/bring-your-own-method.md)。

Console 启动的实验即使在建立 run 目录前失败，也会在 Runs 中显示；新的启动记录保存 driver 退出码，并把非零退出显示为失败。旧记录或缺少退出凭据时状态可能未知，缺少曲线不代表零分。详情中的“查看启动日志”只读取 Console 自己的有界日志；已知启动密钥和 URL 会被隐藏，但日志仍可能包含任务或其他敏感内容，分享前请检查。此入口与其他 Console API 一样不提供用户身份认证。

开发者可在单独的 Linux Console 实例上验证浏览器链路：设置平台外的私有 `HG_CONSOLE_STATE_ROOT`、独立的 `HG_CONSOLE_RUNS` 和预算目录，在本机启动该实例后运行 `python console/uat/onboarding_smoke.py --url http://127.0.0.1:PORT`。脚本需要 Playwright 和 Chromium，会创建唯一命名的候选、方法和运行记录；它固定使用 `demo`、mock 后端及自带无改动方法，不调用真实模型，运行记录不会自动删除。

可选环境变量：

| 变量 | 手动启动默认值 | 说明 |
| --- | --- | --- |
| `HG_CONSOLE_RUNS` | `~/.local/share/harnessgrad/runs` | 已存在的 run 根目录；观察视图只读 |
| `HG_CONSOLE_PLATFORM` | 当前 console 所在 checkout | 平台代码根目录 |
| `HG_CONSOLE_STATE_ROOT` | 源码版为 `console/`；安装版为用户状态目录 | 候选、方法、启动日志和工作目录；创建自定义方法需要平台外的私有目录 |
| `HG_CONSOLE_BUDGET_DIR` | 未设置 | 启动/提交使用的、平台外共享 lease 目录 |
| `HG_CONSOLE_BUDGET_CAPACITY` | `1` | 共享评测并发上限（1–9999）。共用同一资源的进程须使用相同的预算目录和上限。 |

旧的 `tools/serve_ui.py` 的 `/api/run` 和 `/api/stop/<id>`（GET/POST）已禁用并返回 410；请改用 Console，不要将旧服务暴露给不可信客户端。旧服务仍有其他有副作用的接口，不是安全的只读服务。Console 的共享预算配置见上表及 [提交配置](../docs/harness-submission.md)；直接运行 driver 的可选预算参数语义不变，需自行协调共享资源。

如果端口已被占用，直接换 `--port 4461`；不要为了腾端口去 kill 别人的进程。
前端源码在 `frontend/src/`，改动后用 `npm --prefix console/frontend run build` 更新 `static/dist/`。开发依赖和验证命令见[开发说明](DEVELOPMENT.md)。

### 领域定制流程

打开侧栏的 **定制 Harness → 领域定制**（`/domain.html`）。在居中的输入框写目标、规则和几个实际任务示例，包括希望 Harness 交付什么、怎样算做对。交付物可以是文本回答，也可以是 CSV、图片等文件。箭头左侧显示 Codex CLI 版本。服务端装有多个版本时可展开选择，默认选择最高的已验证安装。点箭头启动。

展开 **进阶设置** 后可向下滚动，填写评测要求、参考材料、开发任务、评分与运行参数。生成任务时，构题 Agent 可以引用任务描述，也会使用用户另加的参考材料。可在「参考材料」粘贴文字、填写公开 HTTPS 网址或添加服务端可访问的文件路径。相对路径以配置的基准目录为准，留空使用 Console 的平台目录。

未导入开发数据时，「生成任务数」和「验证任务占比」可分别留空，由构题 Agent 按能力和独立场景规划训练和验证任务。显式指定总数时，至少需要两道独立题。也可导入 JSON、JSONL 或 CSV 格式的开发问答。导入时填写需要追加的题数，有待划分题且没有指定验证集时填写验证占比。正式测试集在定制流程之外。

在支持的官方模型线路上，构题和改进 Agent 通过各自的模型请求按需联网搜索公开资料。模型服务会收到角色上下文。构题 Agent 可以另外打开网页、下载并分析资料。被测 Harness 的外部知识和联网权限由评测设置单独控制。

底座需要事先准备好并通过初始化检查。展开 **进阶设置 → 插件与联网状态**，可查看当前底座和答题规则下可选的插件数量，以及流程模型的原生 Web Search 适配状态。目录下载权限也影响可选范围。改进 Agent 自行通过安装、移除、新建或派生插件提出候选改进。「编辑 Harness」是单独的源码编辑入口。

「运行历史」可打开已有运行，列表和轮询读取轻量进度。运行详情分别显示本轮的 Codex CLI 和 HarnessGrad 适配器版本。宽屏详情页将当前阶段、关键指标和运行操作集中在右侧，滚动查看资料和评测记录时仍可操作。展开「已发布的题目」或「比较历史」可按需翻页。请求暂停后，后台保存当前作业结果再停止派发。资料读取失败时，可以在原运行重试或替换失败项。冻结版本、开发评测记录和插件交付信息保存在运行目录中。

冻结后的运行详情显示结束原因、目标达成情况、底座版本、插件变更和交付状态。点击「下载插件包」时验证归档内容，并返回包含安装清单和所需插件 ZIP 的归档。解压后可从原始底座重装采纳的结果。如果交付文件缺失或损坏，点击「重新打包」，流程会尝试从运行保留的插件副本恢复。[插件包重装说明](../docs/harness-plugins.md#reinstall-a-domain-plugin-bundle)

- 在 **设置 → 模型 → 定制 Harness** 查看流程模型、答题模型、评分模型和复评模型。点某项的「编辑」可使用服务端配置，或独立填写服务地址、模型名称和 API 密钥。答题模型用于 Codex 定制运行。评分默认沿用流程模型，复评默认沿用评分模型，也可在表单里显式选择沿用。配置流程模型的地址和名称后，该行显示原生 Web Search 的适配状态。**编辑 Harness** 页签配置源码编辑助手。
- 定制运行按角色使用网页保存的配置。选用服务端配置时，Console 默认读取工作树根目录的 `.env`，也可通过 `HG_CONSOLE_DOMAIN_ENV_FILE` 指定绝对路径。所选文件优先于进程环境。API 密钥保存在服务端。可直接测试已就绪的模型，也可在表单里先测试当前输入，再保存。测试发一次简短请求。Codex 答题使用流式 Responses，流程、评分和复评使用 Chat Completions。启动预检校验实际使用的配置，显式指定量表评分时也检查评分配置。运行中遇到首次评分校准问题时，可保留验过的题，在修正配置后重试评分。
- 服务端可用 `HG_CUSTOMIZATION_ACTOR_MODEL`、`HG_CUSTOMIZATION_ACTOR_BASE_URL` 和 `HG_CUSTOMIZATION_ACTOR_API_KEY` 单独配置定制流程的答题模型。三项全部留空时沿用 `HG_AGENT_*`。以 Codex 为底座时，网页保存的答题模型优先。
- 领域运行默认保存到 `$XDG_STATE_HOME/harnessgrad/console/domain-runs`（未设置时使用 `~/.local/state`）。配置了外置 Console 状态目录时，使用该目录下的 `domain-runs`。可用 `HG_CONSOLE_DOMAIN_RUNS` 指定另一个 checkout 外的绝对路径。
- 下载的参考资料默认保存在运行目录下的 `research-sources/`。在 Console 读取的配置文件或服务端进程环境中设置 `HG_CUSTOMIZATION_DOWNLOAD_DIR`，可为新运行指定独立的下载根目录。设置值为服务器上的绝对路径，每次运行有自己的子目录。
- 运行由后台进程推进。刷新页面或重启 Console 后，可从同一运行列表继续查看。领域流程沿用命令行要求，需要 Linux、Python 3.12+、Git 和可用的 Bubblewrap。

[领域定制配置和操作指南](../docs/domain-customization.md)

### 页面与路由

```
实验     跑过的 / 正在跑的（列表 + 右栏：曲线、每轮表、eval 池）
轨迹     一条 task 的完整来回（主界面，和 /trace.html 同一个模块）
版本     管理 Harness 库、浏览版本树，也可以查看实验各轮的文件和差异
```

| 地址 | 内容 |
| --- | --- |
| `/launch.html` | 跑实验：填配置、看等效命令与服务端预检查，二次确认后 `POST /api/runs` |
| `/domain.html` | 配置并运行领域定制，查看验证分数和候选采纳结果 |
| `/plugins.html` | 插件库：网格或列表浏览，按类型、领域、类别和可用状态筛选，打开详情或复制版本引用 |
| `/harness.html` | 编辑：版本条 + 文件树 + 代码 + patch 面板，右侧是与助手的对话（可续接会话）。旧链接的 `mode=build` 参数也能打开同一个编辑器 |
| `/#/runs` | 实验列表：研究（多轮）/ 单点测量 / 无曲线 / 全部；benchmark、harness、状态、搜索筛选 |
| `/#/runs/<id>` | 深链接到某个 run；刷新、新标签页都保持同一 run |
| `/#/trace[?run=<id>&round=<n>]` | 轨迹视图，与 `/trace.html` 共用同一页面组件 |
| `/#/version` | Harness 库与版本树。选中节点可查看来源、添加子版本或进入评测 |
| `/#/version?view=history`、`/#/version/<run>/<round>` | 实验轮次记录、逐文件差异与状态快照 |
| `/#/version?start=base` | 版本的基线起点（`base_harness/loop` 的只读文件） |
| `/#/harness[/<run>/<round>]` | 实验轮次记录的兼容入口 |
| `/trace.html?run=<id>&round=<n>` | 轨迹的独立页（`#/trace` 的别名），可查看进行中的轨迹与已归档的轨迹 |
| `/#/chat`、`/#/lab*`、`/#/methods`、`/#/compare` | 旧 hash 路由 → 一律 `replaceState` 到 `#/runs`；与助手的对话在编辑屏右侧 |

左上角的 HarnessGrad 标志链接到实验首页。切换侧栏页面时，主内容直接替换，顶栏和侧栏保持原位。桌面侧栏收起后保留一列导航图标，当前入口继续高亮。有实验在跑时，点击折叠侧栏底部的计数可查看列表。点击标志右侧的按钮或按 `[` 切换侧栏，展开状态和宽度会跨页面保存。展开时可拖动侧栏右缘调整宽度，也可聚焦分隔线后按左右方向键，双击可恢复默认宽度。

点击顶栏中央的搜索按钮或按 `⌘K`（Windows 和 Linux 上为 `Ctrl+K`）查找页面和常用命令。输入框外可按 `?` 查看全局和当前页快捷键。在支持搜索的页面按 `/` 直接聚焦搜索框。按 `⌘⇧\`（Windows 和 Linux 上为 `Ctrl+Shift+\`）进入聚焦模式，暂时把空间留给当前页面。按 `Esc` 或点击「退出聚焦模式」恢复原来的侧栏状态。

顶栏右侧可快速切换语言和浅色、深色主题。打开 **设置 → 通用设置** 可立即切换「跟随浏览器」「English」或「中文」，也可选择高对比度、调整界面密度和字号。重新打开设置会回到最近使用的分区。宽屏下可拖动实验页、轨迹页、版本页和 Harness 编辑页的分隔线调整面板。聚焦分隔线后也可用方向键调整，双击恢复默认大小。聚焦实验列表中的一行后，按 `j` 下移焦点，按 `k` 上移焦点。

实验列表和插件库的筛选状态保存在链接中。插件库显示筛选命中数。打开插件详情后，可用上一项、下一项按钮或左右方向键浏览当前筛选结果。插件库链接也可保留网格或列表视图及正在查看的插件。运行实验和证据导出页在宽屏上把预览与操作放到右侧，编辑参数时仍可查看。离开有未提交改动的表单前会提示确认。

实验轮次记录支持 `#/harness/<run>/<round>` 深链接。

在实验详情点「查看改动」可在当前页的侧栏查看最近一轮的原始记录。点「每轮」表中的轮次、Harness 摘要或该行其他位置可查看指定轮次。按 Esc 或点右上角的关闭按钮返回实验列表。需要浏览完整实验历史时，可从「版本 → 实验轮次记录」进入。

实验列表和详情会自动更新运行进度。第 0 轮是基线，后续各轮先显示「正在改进 Harness」，再显示「正在评测」。评测进度按本轮已写入结果的题数统计，同一题的多次试跑只计一次。总题数未知时只显示已完成的题数。结束后可查看最后记录的轮次和轨迹数。

「轨迹」可选正在运行的轮次，也可从历史轮次点「查看当前轮次」。改进期间或尚无轨迹时会显示等待提示。评测中每隔约 3 秒检查一次已保存的轨迹，支持对照历史轮次中的同题同次试跑。未出分显示「—」。中断后仍可查看已保存的部分轨迹。实验详情接口单独在 `pending_trace_rounds` 返回这些轮次，只有正式发布的结果进入 `rounds` 和学习曲线。

同一题有多次试跑时，列表和轨迹数按 `.trialN.jsonl` 逐次统计，显示每次的独立得分。缺少该次判定时显示「—」。归档中兼容旧工具的无编号副本仍可直接读取，不重复计数。单次试跑和只有无编号文件的旧实验仍可查看。

---

## API

观察接口使用 `GET`，返回 JSON；读不到就是 `null`，不是 `0`。启动实验、推进领域运行、
编辑候选、更新设置和提交评测使用各自的写接口。

### `GET /api/plugins`

返回 `{"plugins": [...], "refreshing": false}`，包含官方目录与 Console 所用本地插件库的版本元数据。
`official` 表示目录收录，`local` 表示本地有包，`conflict` 表示相同版本的本地包与目录不同。
列表立即读取本地元数据及已缓存的官方目录，首次使用时读取随项目附带的官方目录。官方目录缺失或过期时在后台刷新，
同一插件库同一时间只刷新一次。刷新失败时保留已有目录，并暂停自动重试 30 秒。
`?refresh=1` 可主动请求刷新，`?status=1` 只返回 `{"refreshing": …}`，用于在刷新期间查询状态。
设置 `HG_PLUGIN_CATALOG_OFFLINE=1` 时仍可浏览本地包以及已缓存或随项目附带的官方条目，远程目录与 ZIP 下载停用。
本地库沿用领域定制的 `HG_PLUGIN_LIBRARY` 设置，支持 `HG_CONSOLE_DOMAIN_ENV_FILE` 覆盖；
相对路径以平台目录为准。单次领域运行也可通过任务配置指定自己的库。

### `GET /api/plugins/detail?ref=...`

`ref` 为完整的插件版本引用，例如 `publisher/name@1.0.0`，作为查询参数进行 URL 编码。
返回 `{"plugin": {...}}`。除列表字段外，还包含组件的名称、类型和格式，联网与外部知识要求、
来源类型和许可证文件名，以及可用的上游来源和使用说明。详情直接读取指定版本的本地元数据和已有官方目录。
引用格式错误返回 400，找不到该版本时返回 404。

### 领域定制 API

| 入口 | 用途 |
| --- | --- |
| `GET /api/domain/base-harnesses` | 查看可选底座名称及服务端已安装的 Codex CLI 版本 |
| `GET /api/domain/plugin-availability?base=codex&external=0&network=0` | 查看本轮可选插件数和限制原因。使用 `version` 指定安装版本，两个开关用 `0` 或 `1` |
| `GET /api/domain`、`GET /api/domain/<id>/summary` | 读取运行列表和轻量进度 |
| `GET /api/domain/<id>` | 查看运行详情和最近一次比较 |
| `GET /api/domain/<id>/observations?kind=comparisons&page=1` | 分页读取比较历史。查阅题干时使用 `kind=tasks`，并指定 `split=train` 或 `split=validation` |
| `GET /api/domain/<id>/plugin-bundle` | 下载经校验的冻结交付 ZIP |
| `POST /api/domain/preview`、`POST /api/domain` | 预检和创建运行。指定 `harness_version` 时，创建请求同时携带预检返回的 `installation.sha256`，字段名为 `installation_sha256` |
| `POST /api/domain/<id>/step`、`/resume`、`/pause` | 单步、继续、请求在安全检查点暂停。`resume` 可提交恢复说明或确认切换流程模型。对冻结运行调用 `resume` 可重试打包或入库 |
| `POST /api/domain/<id>/add-reference` | 在作业边界给未冻结的运行补充资料。在 `source` 中提供一个 `path`、`url` 或 `text` |
| `POST /api/domain/<id>/retry-reference` | 重试指定 `source_id`。可在 `replacement` 中提供一个 `path`、`url` 或 `text` |

### 服务商与模型选择

在「设置 → 模型 → 服务商」点击「添加服务商」，自行填写服务商名称、服务地址和 API 密钥。
点击「获取模型」，选定默认模型并保存服务商。
如果服务不支持列出模型，可直接输入模型 ID。只有点击「获取模型」才会请求服务商的
`GET /models`，超时为 12 秒，响应上限为 2 MB，最多保留 500 个去重后的模型 ID。
包含 API 密钥或非公开地址路径片段的模型 ID 会被过滤。测试和保存使用相同的校验规则。

配置服务商后，在「定制 Harness」编辑任一角色或在「编辑 Harness」配置助手时，可在配置来源中
切换到「服务商」，一键选取服务商与模型并直接测试或保存。在「服务商」页签编辑地址和密钥会同步到
关联角色，修改默认模型不会覆盖各角色的选型。切换到自定义端点、服务端配置或继承模式可解除关联。
仍有关联角色的服务商无法删除。若草稿使用的服务商已删除，需要重新选择服务商及模型才能测试或保存。
密钥跟随地址一起保存在 Console 的本地设置文件中，权限为
`0600`。浏览器只能读取密钥是否已设置。换地址时需要重新填写密钥。

模型设置使用 `GET /api/settings` 和 `POST /api/settings`。四项定制设置分别使用
`customization`、`domain_actor`、`domain_judge`、`domain_judge_review`。
向对应项提交 `base_url`、`model` 和 `api_key` 保存独立模型。提交
`{"mode":"server"}` 恢复服务端配置。提交 `{"mode":"inherit"}` 可让评分沿用流程模型，或让复评沿用评分模型。
保存这两种模式时会移除该角色之前保存的独立端点配置。
`GET` 返回脱敏配置及 `domain_models` 中各项生效的模型与来源。
`POST /api/settings/test` 指定 `side` 可测试生效配置，也可附上草稿字段或 `mode` 测试后再保存。

向 `POST /api/settings` 提交 `provider` 对象可新增或更新服务商。字段包括 `name`、
`base_url`、`api_key`、`models`（首项为默认模型），更新时附带 `id`。新建时可用 `from_side`
导入已有端点。提交 `{"provider":{"id":"…","delete":true}}` 删除服务商。
使用 `GET /api/settings` 返回的 `providers` 中的 ID，向角色提交
`{"domain_actor":{"provider":"…","model":"vendor/model"}}` 即可关联，可同时提交多个角色。
`POST /api/settings/providers/models` 接收地址和密钥或已有服务商的 `id`，仅返回筛选后的模型列表和数量。

### `GET /api/runs/<id>/history?from=1&to=N`

`from` 默认 1，`to` 默认 0；两者须为至多 9 位的非负整数，且 `from <= to`。
请求的闭区间最多 1000 轮（例如 `0..999` 可以，`0..1000` 不可以）；超限、
倒序或无效参数返回 HTTP 400，不返回部分历史。需要更长历史时调用方应分段请求。
起点 0 被规范化为 1；`0..0` 现在返回空列表（此前错误地返回第 1 轮），缺失轮次仍返回空摘要。
编辑屏请求从第 1 轮到候选轮次，超过上限时禁用历史标签并在提示中显示错误。

### 求解模型连接

「启动实验 → 求解配置 → 求解模型来源」提供以下选项。改进模型仍在「执行预算」中单独选择。

求解接口沿用所选 Harness 的默认协议和运行环境配置，无需在启动页选择。预检和确认框的「求解模型」只显示模型名，未填写时显示「未设置」。接入真实模型时，「模型连接」单独显示所选来源。

| 来源 | 启动页操作 |
| --- | --- |
| 模型 API | 填 OpenAI 兼容的 API 地址、模型名和密钥，也可使用该端点已配置的求解凭据。 |
| 已有服务 URL | 填服务地址和可选密钥，自动读取模型列表，也可手动输入模型名。只填主机和端口时，Console 会补上 `/v1`。模型列表来自 `GET /models`。 |
| 本地模型目录 · vLLM | 选择 Console 主机上的模型目录，点「启动 vLLM 服务」。页面显示「已就绪」后，核对评测配置并单独点开始。 |
| mock | 使用已有离线求解后端。 |

本地服务需要 Linux、可用的 GPU、PATH 中的 `vllm` 和本地 safetensors 模型。可在启动 **该 Console 实例** 前设置以下环境变量：

| 环境变量 | 含义和默认值 |
| --- | --- |
| `HG_CONSOLE_MODEL_ROOT` | 模型根目录，默认 `~/models`。选择框列出根目录及其含 `config.json` 的直接子目录，也可输入根目录内更深层的路径。 |
| `HG_CONSOLE_VLLM_DEVICE` | 分配给该服务的一块 CUDA 设备，默认取 `CUDA_VISIBLE_DEVICES` 第一项，未设置时为 `0`。共享机器应指定已分配的设备。 |
| `HG_CONSOLE_VLLM_GPU_MEMORY_UTILIZATION` | 单实例显存比例，默认 `0.5`，范围大于 0 且不超过 1。 |

改进端默认沿用以上目录和资源设置。可分别用 `HG_CONSOLE_EDITOR_MODEL_ROOT`、`HG_CONSOLE_EDITOR_VLLM_DEVICE`、`HG_CONSOLE_EDITOR_VLLM_GPU_MEMORY_UTILIZATION` 覆盖。模型需要工具解析器时，设置与模型匹配的 `HG_CONSOLE_EDITOR_VLLM_TOOL_CALL_PARSER`，启动时会同时启用 `--enable-auto-tool-choice`。两端共用一块 GPU 时应给各自的显存分配留出余量。

每个 Console 可同时管理一个求解服务和一个改进服务，各用独立的回环端口和临时密钥。启动失败时可以在页面上找到本次日志路径。通过此实例启动的实验使用服务期间，「停止服务」会被锁定。切换来源或离开页面会保留运行中的服务；正常关闭该 Console 会清理它启动的本地服务。

### 编辑与轨迹选择器

打开「编辑 Harness → 切换版本」可按版本库、候选、内置 Harness 或实验筛选。点击「候选」或「内置」分组标题可分别折叠和展开列表。搜索时，有匹配项的分组会自动展开。库内按父子关系展开，搜索版本号、方法名或实验 ID 时保留匹配节点的上级。选择库中版本只打开文件，点「另存为候选」才会从选中版本复制文件并保存修改。实验轮次仍通过「复制为候选」打开。

「轨迹」的实验选择器按数据集和 Harness 库分组，组内沿父子关系展开版本树。每次实验只列在归档版本下，同版本的复测用短 ID 区分。未关联版本的实验仍可按数据集选取。点击版本行可展开或折叠分支，点击实验行后用旁边的轮次菜单查看对应任务。支持筛选只评测或多轮改进，按库名、版本号、名称、模型、时间和实验 ID 检索。筛选会保留匹配版本的上级路径，搜索覆盖已载入的全部记录。

`POST /api/harness/save` 的 `from` 兼容原有候选名，也接受 `library:<库 ID>:<版本 ID>`。来源校验失败时中止保存。库内快照保持不变。

### Harness 版本库

新版 Console 启动的实验正常完成后，后台会自动收录版本。关闭浏览器不影响收录。只评测内置或导入的 Harness 时，同一起点首次建库，后续只在原节点追加评测。多轮改进只在文件有实际变化时产生新节点。No-op、缓存命中和重复评测可以在同一节点留下多条记录，复用既有基线时不重复登记第 0 轮。重跑库里的历史版本会从所选节点分支。每轮的实际候选和下一轮沿用的版本按平台记录分别处理。

方法正常提前结束（`early_stop`）时，改进轮数是上限。后台会核对预算、实际轮数、任务覆盖情况和逐轮得分，只收录已完成的轮次。失败、中断或证据缺失的短曲线不会自动入库。

点「查看版本树」或左侧「版本」，可按父子关系展开。每个库的根版本显示为 `v1.0`。第一个子版本沿用父分支，层级加一，例如 `v1.1`、`v1.2`。从已有子版本的节点再次分支时，按全库收录顺序分配 `-b`、`-c` 等后缀。例如从根另开一条分支会得到 `v1.1-b`，沿这条分支继续改进得到 `v1.2-b`。编号仅用于展示，启动和对比仍按原版本 ID 定位。实验轮次和运行 ID 在右侧「版本来源」中查看。自动节点的初始版本、内置改进方法及演示方法名称会随界面语言切换。版本对比和启动页使用同一名称。手动命名的版本与用户自定义方法保留原名。详情中可核对方法标识，旧记录缺少方法标识时显示原始名称。

手动「新建库」「添加子版本」仍支持内置 Harness、已保存的候选和实验轮次。旧实验可从「实验轮次记录」打开并按需收录。后台不批量修改历史记录。

- **版本对比**默认显示相对父版本的文件和行级差异，也可选同库其他版本。方向为对比基准到当前版本。
- **源码文件**列出版本快照中的文件，默认打开 `harness.json`。预览支持不超过 512 KiB 和 12,000 行的 UTF-8 文本，二进制、敏感文件和超限内容会提示。对比预览限制为 512 Ki 个字符。被省略的文件不计入显示的增删行数。
- **评测记录**显示每次测量的轮次、数据集、模型和已记录的运行配置。未完整测得时不填数值。点实验名可打开实验详情，点旁边的轮次号会在当前版本的「原始轮次」中显示这次测量。不同实验的同一轮次号按实验 ID 区分。
- 点击「版本来源」中的实验和轮次，当前版本的详情会切到**原始轮次**，显示事实卡、轨迹入口和保留的补丁。左侧版本树保持选中。「检查点与快照」可查 Git tree、快照和来源摘要。库内父版本与原始实验父快照分别保留。
- 仅浏览不会触发实验。收录失败时保留原实验结果，在实验详情中提示同步失败。

`GET /api/harness/libraries/<库 ID>/<版本 ID>` 读取文件目录，附加 `?file=<相对路径>` 读取单个文件，或 `?compare=<同库版本 ID>` 读取差异。

「评测此版本」会在启动页选中该版本。也可以直接在启动页的「求解 Harness」中选择「库名称 / 版本名称」。核对配置后再启动，重复评测历史版本会产生新的实验记录。版本数据存放在 Console 状态目录的 `harness-library/` 下。启动时会核验收录源码的内容和文件系统摘要。收录需要 Linux，可恢复的实验快照优先于保留的轮次目录；只有目录的来源会在收录时生成快照。

`GET /api/harness/libraries` 列出库和版本。向同一路径 POST `{name, label, source}` 建库，或 POST `{library, parent, label, source}` 添加子版本。来源为 `{kind: "base"|"candidate", name}` 或 `{kind: "round", run, round}`。启动 API 的 `harness` 支持返回的完整 `library:<库 ID>:<版本 ID>` 引用。

### `GET /api/launch/editor-defaults/{editor}`

选择「使用默认配置」或切换改进 Harness 时，启动页单独检查 Console 主机上的工具、配置和所需凭据。即使求解端尚未填完，也可以点「重新检测」。仅支持 `dsh` 和 `codex`，不接收查询参数。只返回 `ok` 和失败时的 `error` 代码，不执行 CLI，不向模型发送请求。通过表示本地配置检查通过，模型连通性和凭据有效性在实际调用时验证。提交时仍按完整配置重新预检。

### `GET /api/launch/form`、`POST /api/launch/preview`

`form` 返回平台当前可选的数据集、基线 Harness、改进器和默认参数。`preview` 生成与真正
起跑完全相同的 argv，并运行相同的服务端守卫，但不产生副作用。预览仅接受 JSON POST，
不接受查询参数或 API key（可用 `task_key_present` 表明提交时会填写求解凭据）；
旧 GET 调用返回 405，调用方需迁移以免 URL 参数泄漏到访问日志。未保存的环境默认地址若被隐藏，
启动页会要求重新输入地址和 key，而不承诺留空使用：

```json
{
  "argv": ["python3", "driver.py", "..."],
  "form": {"dataset": "alfworld", "rounds": "10", "jobs": "12"},
  "preflight": {"ok": false, "status": 400,
                "error": "no-budget-dir", "detail": "GPU 预算目录不存在：..."}
}
```

前端仅在 `preflight.ok=true` 时启用“确认启动”。服务端预检查共享预算配置、Python 3.12+、
`driver.py`、可用的 bubblewrap namespace、可写 runs 根目录和参数合法性；数字参数也会在
浏览器中即时检查：轮数 `0..20`、并发 `1..64`、trials `1..3`。选择“不使用方法
（只测一个点）”时，预览与实际命令都会规范成 `rounds=0 --improver none`，不会把未执行的
meta-harness 记进 run id 或运行声明。
Console 启动同时使用 `--fail-on-incomplete`，以便 driver 对不完整运行返回非零状态；实际进程退出码由启动记录保存。

### `POST /api/runs`

提交确认弹窗中的配置。服务端再次执行 `guard_launch()`；只有通过后才以独立进程启动 driver，
返回 `202` 和 `run_id`。预检查不能替代这次最终守卫，因为两次请求之间运行状态可能变化。

### `GET /api/health`

以下为示例响应；`runs_root` 是示意路径，实际值取决于部署配置。

```json
{
  "platform_content_sha": "55bde498...",
  "running": [{"run_id": "rsi10-...", "pid": 2496983, "elapsed_s": 6937800}],
  "disk_free_gb": 129.4,
  "runs_root": "/path/to/your/runs",
  "runs_count": 300,
  "kinds": {"study": 62, "eval": 180, "unknown": 58},
  "explain_configured": true, "explain_missing_env": []
}
```

`running` 只包含本 `runs_root` 下存在目录的 driver，读 `/proc`，不 sudo、不启停。
侧栏空闲时约每 15 秒刷新一次。刚启动实验的前 5 秒和有任务运行时，约每 2.5 秒刷新一次。基线返回结果或实验列表检测到运行状态变化时，页面会立即重新查询。
`disk_free_gb` 读不到时为 `null`。`explain_*` 只说明解释功能的 env 是否齐全，
不返回 base URL、模型名或 key。

解释请求的传输错误返回通用 `explain-upstream` 502；HTTP 错误仅包含有效的上游状态码，
不返回端点 URL、请求、header、上游错误正文或异常消息。模型返回的内容不是传输错误：
解析失败时 degraded 响应仍会有截断的模型原文。请求始终带 `response_format=json_object`；
端点拒绝该字段时不会移除它重试。模型内容不符合格式时则会按原有行为重问一次。

### `GET /api/runs?kind=study|eval|unknown|`

```json
{"rows": [{
  "id": "...", "stamp": "rsi10", "tail": "...", "pretty": "...",
  "dataset": "alfworld", "pool": "train",
  "kind": "study|eval|unknown",
  "rounds": 10, "has_curve": true,
  "curve_state": "ok|missing|empty|unparseable|unreadable", "curve_errors": 0,
  "best": 0.7, "best_round": 8, "last": 0.66, "n_tasks": 100,
  "jobs": 12, "trials": 1, "invalid": 0,
  "status": "running|done|empty",
  "agent_model": "qwen3.5-9b-local", "harness": "loop", "harness_sha": "e8e3a834",
  "steps": 32, "improver": "deepseek-flash",
  "improver_harness": "dsh", "improver_version": "0.1.5+c291e7961a",
  "mtime": "10-18 23:47", "mtime_s": 1792412345.0,
  "progress": {"round": "10", "done": 100}, "live": null
}], "count": 62}
```

- `has_curve=false` 表示 `curve.jsonl` 缺失、为空或没有可解析的测点。
  这时 `best`/`last`/`n_tasks`/`invalid` 是 `null`，界面上显示 `—`；不会出现“0 轮 / 0 分”。
- `invalid` 只有在**每个**测点都写了 `n_invalid` 时才求和，否则是 `null`。
- `status=empty` 是“没有测点”（未完成/已中止），不是 `done`；仍在跑的未知 run 是 `running`。
- `improver` 保留为 model（兼容旧字段）；`improver_harness` / `improver_version` 来自
  `identity.improver`（没有测点时退回 `run_meta.improver`）。三者读不到都是 `null`，不是 `""`。
  界面把 meta-agent 显示成 `dsh + deepseek-flash`（表格）和
  `dsh 0.1.5+c291e7961a + deepseek-flash`（右栏）。
- 筛选 `kind` 传其他值返回 `400`；不传等于全部。

### `GET /api/runs/<id>`

```json
{
  "row": { "...见上..." },
  "rounds": [{
    "round": 7, "score": 0.6, "n_scored": 100, "n_invalid": 0,
    "n_harness_failed": 0, "harness_sha": "430e3bd4",
    "tokens": 18300000, "calls": 340, "wall_s": 812.3,
    "has_diff": true, "has_state": true,
    "has_traces": true, "traces": 100,
    "patch_size": 160302
  }],
  "bad_points": 0,
  "curve_state": "ok", "curve_errors": 0,
  "meta": {"dataset": "...", "harness": "...", "jobs": 12, "trials": 1,
           "sampling_policy": "...", "platform": {}, "config": {}}
}
```

`curve.jsonl` 为空/缺失时，`row` 仍然返回，`rounds` 是 `[]`，`bad_points` 是坏行数。
不存在的 run（包括 `..`）返回 `404 {"error": "..."}`。

### `GET /api/runs/<id>/rounds/<n>`

```json
{
  "round": 7,
  "patch": "diff --git a/agent.py b/agent.py\n...",
  "has_patch": true, "patch_size": 160302,
  "stat": {"from": "...", "to": "...", "files": [...], "added": 535, "removed": 2357},
  "files": [{"path": "agent.py", "size": 32380}],
  "has_state": true,
  "traces": 100, "has_traces": true,
  "verdicts": 100, "has_verdicts": true
}
```

`traces`/`verdicts` 在目录不存在时是 `null`，目录存在但为空才是 `0`。
`has_patch=true` 但 `patch_size=0` 是平台记录的真实“空 patch”（from==to），界面说明
“这一轮没有改动”，不会把它当成解析失败。

### `GET /api/runs/<id>/rounds/<n>/file?path=agent.py`

```json
{"path": "agent.py", "size": 32380, "text": "...", "truncated": false, "note": ""}
```

- `path` 必须是 `state_after_round<n>/` 下的真实文件；`../`、绝对路径、符号链接逃逸都返回 `404`。
- 文件大于 `400 KB`（`400,000` 字节）时返回 `{"text": "", "truncated": true, "note": "..."}`；界面只显示提示，
  不显示假行号。
- 空文件返回 `size=0, text=""`，界面显示“空文件”。

### `GET /api/runs/<id>/rounds/<n>/traces`

```json
{"run": "...", "round": 7, "count": 100, "tasks": [{
  "task_id": "...", "trial": 1, "name": "...jsonl",
  "steps": 49, "bytes": 12345,
  "score": 1.0, "solved": true, "detail": "..."
}]}
```

`score` 来自该轮 `verdicts/round-<n>/<task>.json`，没有判定时为 `null`。
`task_id` 或 `name` 不匹配时返回 `404`。

### `GET /api/runs/<id>/rounds/<n>/trace?name=<file.jsonl>`

返回按步解析的事件（`reply` / `command` / `env` / `identity` / `meta`）。长输出裁剪并标注
`truncated`/`output_chars`，不静默截断。`name` 使用轨迹清单返回的相对路径，支持分组任务，禁止路径穿越和符号链接。
当运行记录确认每题只试跑一次时，轮次发布后仍可用实时清单中的 `<task>.trial1.jsonl` 读取同题的归档文件 `<task>.jsonl`。响应中的 `name` 为实际文件名。多次试跑的请求必须匹配相应的文件。

### `GET /api/adapters`（保留，未在屏上使用）

`data/datasets/*.py` 的适配器清单（原来是技能 A 第 1 步的数据集来源，那个卡已删）。
服务端**不 import**
适配器（导入会执行模块、可能下载数据），只读每个模块自己声明的 `KIND` 与是否有
`SPLIT`；`KIND == "dataset"` 的才是可选数据集，其余是平台自己的 fixture
（同 `data/scaffolds/registry.py` 的规矩）。

```json
{"root": "data/datasets", "count": 31,
 "published": ["agentdojo", "aime", "alfworld", "..."],
 "rows": [{"name": "alfworld", "kind": "dataset", "published": true,
           "module": "data.datasets.alfworld", "path": "data/datasets/alfworld.py",
           "has_split": true}],
 "note": "KIND == \"dataset\" 的才是可选数据集；其余是平台自己的 fixture。"}
```

### `GET /api/base-harnesses`（保留，未在屏上使用）

`base_harness/*/` 的清单（原来是技能 A 第 1 步的候选起点，那个卡已删；现在版本屏的
基线起点只读 `base_harness/loop`）。目录数会随发布变化；哪些 Harness 可以作为研究起点，
只有 [launchable.json](../base_harness/launchable.json) 说了算。两个测试仪器
（`loop_plain` 地板、`cli_agent` 通用 CLI 转接层）同日移到
`tests/fixtures/base_harness/`，所以不在这份清单里 —— 它们不是起点。
只读目录和 `harness.json`，不复制、不执行。

```json
{"root": "base_harness", "count": 8,
 "rows": [{"name": "loop", "path": "base_harness/loop",
           "manifest": {"name": "loop", "version": "...", "entrypoint": "agent.py"},
           "files": [{"path": "agent.py", "size": 39409}],
           "file_count": 3, "bytes": 39606, "harness_sha": null}],
 "sha_note": "基线没有 run 记录；run 里的 harness_sha 是 staging 之后的 git tree hash，本台不重算。",
 "note": "..."}
```

`harness_sha` 是 `null`：基线没有 run 记录，界面显示 `—`，不拿别的 sha 冒充。

### `GET /api/base-harness/file?name=<harness>&path=<rel>`（保留，未在屏上使用）

某个基线的文件正文（只读）。`name` 只允许 `[A-Za-z0-9_.-]`，`path` 解析后必须仍在
`base_harness/<name>/` 下面（路径穿越 / 符号链接逃逸返回 404）。超过 200,000 字节或
1,200 行时 `truncated=true` 并给出 `note`，界面在代码上方标明“未完整展开”。

### `GET /api/methods`（保留，未在屏上使用）

```json
{"rows": [{
  "name": "dgm", "title": "DGM:归档里的父代采样", "kind": "published",
  "has_spec": true, "has_run_py": true,
  "deviations": 4, "has_test": true,
  "test_path": "tests/quality/test_dgm_rule.py",
  "summary": "...", "note": "..."
}]}
```

只列 `methods/` 下真有 `method.json` 或 `run.py` 的目录；`__pycache__`、`.state`、隐藏目录
不会出现。没有 `method.json` 时 `has_spec=false`、`deviations=null`（界面 `—`，不是 0）。

### `GET /api/compare?method=<name>&dataset=<name>`

把**同一轮**的两侧拼起来：训练 run 的 `rounds[].score`（train，100 个 improver 见过的
任务），和 `rsi10-<stamp>-<method>-ckpt-r<N>-<pool>` 单点测量的 `score`（三个评测池）。
`method` / `dataset` 都可选；不传 `method` 时返回测量最全的那个方法（`method` 字段写明
选了谁）。只训练没评测、或只评测没训练的方法不会进 `methods`。

```json
{
  "method": "dream_rsi", "dataset": null,
  "pools": ["valid_unseen", "valid_seen", "valid_train"],
  "methods": ["harnessx", "sica_ci", "tthe", "meta_harness", "dream_rsi", "dgm", "ahe", "hyperagents", "rrsi"],
  "method_rows": [{"name": "dream_rsi", "study_run_id": "rsi10-20261018T062351Z-dream_rsi-train",
                   "stamp": "20261018T062351Z", "dataset": "alfworld",
                   "rounds": 8, "measured_rounds": 7, "best": 1.0, "last": 0.6}],
  "study": {
    "run_id": "rsi10-20261018T062351Z-dream_rsi-train", "stamp": "20261018T062351Z",
    "dataset": "alfworld", "bad_points": 0,
    "rounds": [{"round": 1, "train": 0.76, "n_scored": 100, "n_invalid": 0, "harness_sha": "fdfd9770"}],
    "best": 1.0, "best_round": 4, "last": 0.6, "last_round": 7
  },
  "series": [{
    "round": 1,
    "valid_unseen": 0.6194029850746269, "valid_seen": 0.7142857142857143, "valid_train": 0.66,
    "stamps":  {"valid_unseen": "20261018T062351Z", "valid_seen": "20261018T062351Z", "valid_train": "20261018T062351Z"},
    "sources": {"valid_unseen": "rsi10-20261018T062351Z-dream_rsi-ckpt-r1-valid_unseen",
                "valid_seen": "rsi10-20261018T062351Z-dream_rsi-ckpt-r1-valid_seen",
                "valid_train": "rsi10-20261018T062351Z-dream_rsi-ckpt-r1-valid_train"},
    "shas":    {"valid_unseen": "fdfd9770", "valid_seen": "fdfd9770", "valid_train": "fdfd9770"}
  }],
  "gap": [{"round": 1, "train": 0.76, "best_eval": 0.7142857142857143,
           "best_pool": "valid_seen", "delta": -0.04571428571428571}],
  "note": ""
}
```

- `series[].round` 只走训练 run 自己的轮次；某一轮某个池没测就是 `null`（界面 `—`），
  不是 0。`valid_unseen=0.0` 是一个真的测出来的 0 分，和 `null` 在 JSON 里分得开。
- `sources[pool]` 是那一格对应的评测 run id（界面链到 `#/runs/<id>`）；`shas[pool]` 是那次
  测量的 harness sha 前 8 位；`stamps[pool]` 是它属于哪一批。三者都是 `null` 当且仅当
  那一格没有测量。
- `gap[].delta = best_eval − train`（`best_eval` 取三个池里最大的、非 null 的那个）。
  没有评测的轮次三个值都是 `null`。
- `study.best` 是 train 的最高分、`last` 是最后那一轮的分（并列时 `best_round` 取先出现的）。
- `methods` 按“有评测的轮数”从多到少排，所以默认打开的一屏是有东西看的那一屏。
- 不存在的 `method` 返回 200 + `study:null` + 一句 `note`；不 500、不猜。

#### 为什么按 method + round 拼

两边的数字在数据集里本来就是分开的 run：训练 run 一条曲线（`rounds[].score`），
每个 ckpt 在每个池上又是一条单点 run，名字里只有 `method`、`r<N>`、`pool`。所以唯一
稳定的键是 `(method, round, pool)`，不能按时间或按 mtime 去配。

#### stamp 的坑

同名 ckpt 在两个 stamp 下都可能有测量：`20261017T123952Z` 和 `20261018T062351Z`。
**同一个 `round N` 在两个 stamp 里不是同一个 state**（`harness_sha` 不同），混着拼会得到
一个不存在的分数。所以：

1. 每个方法先选**和它自己那批 ckpt 评测对得上**的训练 run：优先本 stamp 的 ckpt 覆盖
   数，其次轮数，最后时间戳。`dream_rsi` / `meta_harness` 两批都训练过，各自选中
   `20261018T062351Z`（覆盖 15 / 18 个 (轮, 池) 测量），其余方法选中 `20261017T123952Z`。
2. 同一个 `(method, round, pool)` 有多条测量时，先要 study run 自己那个 stamp 的。
   只有它缺测、而另一个 stamp 有，才退到另一个，并且把用的 `stamp` 写进 `stamps[pool]`，
   界面在这一格挂一个 stamp chip（琥珀色），图上的点也画成空心。当前数据里只有一格会
   这样：`dream_rsi r6 valid_unseen` 用的是 `20261017T123952Z` 的 `0.000`。
3. 评测侧多出来的轮次（同一个方法、另一批训练跑到过的轮次）**不进** `series`：
   那些不是这条训练 run 的 state。

### `GET /api/coverage`

语料里最强的一句结论是「round × pool 网格是完整的」。这个端点把它变成一个**能数出来**
的东西：8 个方法 × 每个方法测过的每一个训练轮次 × 3 个评测池，一格对应一次测量。
界面的 `#/coverage` 只渲染它，不另算。

以下数据仅为响应格式示例，不代表当前覆盖情况。

```json
{
  "pools": ["valid_unseen", "valid_seen", "valid_train"],
  "pool_sizes": {"valid_unseen": 134, "valid_seen": 140, "valid_train": 200},
  "methods": [{
    "name": "ahe", "stamp": "20261017T123952Z", "train_run_id": "rsi10-20261017T123952Z-ahe-train",
    "rounds": [1, 2, 3],
    "pools": ["valid_unseen", "valid_seen", "valid_train"],
    "cells": [
      {"round": 1, "pool": "valid_unseen", "ok": true, "score": 0.9925373134328358,
       "run_id": "rsi10-20261017T123952Z-ahe-ckpt-r1-valid_unseen",
       "n_scored": 134, "n_invalid": 0, "n_harness_failed": 0,
       "why_if_not": null, "form": "ckpt"},
      {"round": 3, "pool": "valid_unseen", "ok": true, "score": 1.0,
       "run_id": "rsi10-20261017T123952Z-ahe-exam-valid_unseen",
       "n_scored": 134, "n_invalid": 0, "n_harness_failed": 0,
       "why_if_not": null, "form": "exam"}
    ],
    "valid": 9, "expected": 9, "note": null
  }],
  "totals": {"expected": 171, "valid": 171, "missing": 0,
             "absent": 0, "invalid": 0, "rounds": 57, "methods": 8, "pools": 3},
  "excluded": [{"name": "rrsi", "stamp": "20261017T123952Z",
                "reason": "已废弃（deprecated），评测不进矩阵"}],
  "statement": "8 个方法 · 57 个训练轮次 · 3 个评测池 = 171 格，171 格有效：round × pool 网格完整。"
}
```

- **`rounds[]` 从训练曲线推**：`rsi10-<stamp>-<method>-train` 的 `curve.jsonl` 里
  除 r0 以外的轮次。r0 是共享基线（`h0-*`），不是任何方法的一次训练；只有 harness
  快照、从没打分的轮次（`dream_rsi` 的 r8）不会出现在曲线里，所以也不会被算成缺格。
- **一格的有效判据**：`n_scored` 等于池大小（134 / 140 / 200）、`n_invalid == 0`、
  `n_harness_failed == 0`，并且有分。少一题就不是同一个测量，不能拿来支撑「全齐」。
- **`form` 是这一格的 run 命名**，两种都要认：
  - `ckpt`：`<stamp>-<method>-ckpt-r<N>-<pool>`，轮次在目录名里；
  - `exam`：`<stamp>-<method>-exam-<pool>`，目录名里**没有轮次**，轮次只在曲线的
    `evaluated_from.round` 里。漏了这种命名就会把 10 个真格子报成空缺
    （例如 `ahe r3 valid_unseen`、`harnessx r10 valid_unseen`、`dream_rsi r6 valid_unseen`）。
- `cells[].run_id` 为 `null` 表示**这一格根本没有 run**（空格）；有 run 但没过判据则是
  无效，`why_if_not` 写明是哪条不满足。`score` / 三个计数未知时是 `null`，不是 `0`。
- **`missing = expected − valid`**，并拆成 `absent`（没有 run）+ `invalid`（有 run 没过判据）。
- `rrsi` 已废弃，**不在**矩阵里，但一定出现在 `excluded[]` 和界面上；假装它不存在比列出来更糟。
- 方法 -> stamp 是**批次事实**，写死在 `COVERAGE_METHODS`：`dream_rsi` / `meta_harness`
  在 `20261017T123952Z` 下也有 ckpt 目录，但那是另一批训练，round N 不是同一个 state。
- 已知差别：`/api/compare` 只按 ckpt 命名配对，所以它看不到 exam 形式的 10 个格子；
  **已修**：`dream_rsi r6 valid_unseen` 曾在 compare 里退回另一批的 `0.000`；真相是该批的 exam 跑 
  `20261018T062351Z` 的 exam 测量（harness sha `db2aab11`，与 r6 的 seen/train 同一个）。
  （1.000，sha `db2aab11`）。`eval_index` 现在也认 exam 形式，并按"有效优先"取格。

### `POST /api/explain`（保留，未在屏上使用）

JSON 请求使用 `{"run":"<id>","round":1,"force":false}`，或用 `from` / `to` 替代 `round`。
旧 GET 返回 405；POST 需要上述 JSON 内容类型和长度检查，可能产生模型调用费用。

右栏 M3 面板的解释。一次 OpenAI 兼容的 `/chat/completions` 调用，输入**全部在服务端读**：

- `diffs/round-<n>.patch`（前 40 KB，超出标注截断）
- `curve.jsonl` 里这一轮的 `score` / `n_scored` / `n_invalid` / `harness_sha`
- `diffs/round-<n>.json` 的文件与 +/− 行数
- 最多 3 个该轮 0 分任务的**最后 3 个有意义事件**（`usage` / `wall_clock` 这类记账事件跳过；
  长输出裁剪并标注）。不发送完整轨迹。

返回：

```json
{"claim": "...", "evidence": ["...", "..."], "risk": "...", "next": "...",
 "model": "qwen3.5-9b-local", "prompt_sha": "…", "input_sha": "…",
 "cache_hit": false, "elapsed_ms": 812}
```

- 配置只来自三个环境变量：`HG_CONSOLE_EXPLAIN_BASE_URL`、`HG_CONSOLE_EXPLAIN_MODEL`、
  `HG_CONSOLE_EXPLAIN_API_KEY`。任一为空 → `503 {"error":"explain-not-configured",
  "detail":"…"}`，`detail` 只列变量名。key 只进 Authorization header，不写日志、不进响应。
- 缓存键是 `(run_id, round, harness_sha, model, prompt_sha)`：内存 + `.cache/explain/*.json`。
  同一请求第二次返回 `cache_hit: true`（实测 15–20 ms）。`force=1` 跳过缓存并重写。
- 模型回复必须是**只含四个键**的 JSON：`claim` 字符串、`evidence` 2–4 条字符串、
  `risk` 字符串、`next` 字符串。多键 / 缺键 / 证据条数不对都算失败，返回
  `degraded: true` + `parse_error` + `raw`，不猜、不把原文塞进四个块。
- 使用 POST；响应不允许 HTTP 缓存。`/api/health` 额外给出 `explain_configured` 与 `explain_missing_env`（只有变量名），
  前端据此在未配置时直接显示 setup note，不去发一个注定 503、会被浏览器记成 console error 的请求。

---

## 界面上的边界语义

- **空曲线 / 缺失曲线**　首个测点写入前，正在运行且已知改进轮数的实验按启动配置归入单点测量或多轮研究。其他无测点的实验归入 `kind=unknown`。列表显示 `—`，详情说明原因。
- **没有 diff**：`has_patch=false`，编辑区写“这一轮没有 diff”；基线轮通常如此。
  空 patch（0 字节）单独说明“没有改动”，不会用原始文本冒充 hunk。
- **没有 state**：`has_state=false`，文件视图禁用并说明“没有该轮状态快照”；diff 仍可看。
- **空状态目录**：`has_state=true, files=[]`，文件视图说明“状态目录是空的”，与“没有快照”分开。
- **多文件 patch**：JS 按 `diff --git` / `---` / `+++` / `@@` 把 patch 拆成每个文件一份；
  一次只渲染一个文件（顶部文件切换器），每个文件的 `@@` 行号独立重置。旧/新行号分两列，
  空列表示该行只属于一侧；`\ No newline at end of file` 不递增行号。
- **大文件**：超过 400 KB（400,000 字节）只显示提示和大小，不渲染行号。
- **空筛选**：显示空态和“清除筛选”按钮，右栏不再显示上一个 run。
- **深链接**：`#/runs/<id>` 会按 row 的 `kind` 自动切到对应 chip；不存在的 id 明确说明，
  不会拿别的 run 顶替。
- **eval 池缺测**：run 详情右栏的 `eval 池` 只显示同一方法、同一轮、三个池的测量；
  没测的格子写 `—`，并注明「没有测量（不是 0）」。配对来自 `GET /api/compare?method=`，
  跨 stamp 的格子会用 `stamp` chip 标出来。对比屏本身已删除。

---

## 刻意没有的东西

- **Harness / RSI 方法写入接口**：没有编辑器，也没有创建、保存或应用这些对象的 POST。
- **观察屏里的模型调用**：当前实验、轨迹和版本页不调用模型。保留的 `POST /api/explain`
  可能调用模型；编辑屏的助手走 `/api/workbench/edit`（同一个 CLI 适配器）。
- **方法编辑 / 规则测试运行 / run 删除**：全部是写操作，不做。
- **轨迹自动判定 / 分数重算**：评测中读取 `progress/` 中已完成的逐题结果，发布后优先读取已归档的判定和曲线记录。浏览器不会重算分数。

---

## 边界与安全

### 从轮次恢复候选：安全与兼容性

恢复只接受已存的 `state_after_roundN` 或 `snapshots/round-N.json`；patch 重放暂时禁用，
包括显式 replay 请求，直到有隔离执行环境。已有来源不安全或损坏时返回错误，不静默转用其他来源。
每次恢复创建新候选，不自动复用或覆盖先前候选；这是兼容性变化，避免把可能已编辑的候选
误认作原始轮次。快照恢复限 JSON 32 MiB、解码内容 24 MiB、10000 文件、64 层、10000
不同路径前缀、前缀与 casefold 前缀合计 2 MiB UTF-8；超限明确失败，即使旧快照读取器接受。

来源标签仅说明复制时读取的位置，不证明历史真实性：state 在复制期间可能被修改，复制不是
时间点快照；快照自带摘要仅检验内容自洽，不认证它来自所声称的 run。不要据此推断历史测量
或分数。需要可信证据时，应另行验证受信任的不可变记录及独立指纹。

候选目录及其祖先要求可信、协作的本机进程。所有使用同一 `.sources.json` 的服务实例必须
运行支持同一账本锁的版本；升级前须停止所有旧版本读写者，不能混用。普通失败会清理当前私有暂存；崩溃可能留下隐藏暂存或待处理记录。下次发布会在账本锁内依据
持久化的目录身份恢复可明确判断的待处理记录；无法判断的记录（包括旧格式）会拒绝发布，
需要停止相关进程后人工检查，不应盲目删除或覆盖候选。崩溃遗留的私有暂存保留供检查。
此机制不承诺断电后的文件内容持久性。

- 服务只监听 `127.0.0.1`。实验启动、领域定制、设置、候选编辑和评测提交使用各自的写入接口和请求守卫。
- `find_run` 拒绝 `.`、`..` 和含 `/` 的 id；`file`/`trace` 接口用 `resolve()` + 相对路径
  检查，路径穿越和符号链接逃逸返回 `404`。
- 观察页不启动、不停止 driver。`POST /api/runs` 只有在 `guard_launch()` 通过后才启动；
  预览端点返回同一守卫的结果，前端未通过时禁用确认按钮。
- 编辑助手的选区仅接受有效候选名和候选内的相对普通文件；候选目录、选区路径和清单的符号链接均拒绝。选区文件最多 1 MiB，每次最多选 10000 行，UTF-8 错误字节替换显示。无安全的 descriptor-relative no-follow 打开能力时选区读取关闭。无效候选名返回 `404 candidate-not-found`；无效、不可读、过大或不安全的选区返回 `400 bad-selection`。这不保证其他编辑操作或并发文件修改的隔离。
- 静态文件从 `static/` 读取。现有 Console 页面地址共享 `static/dist/index.html`，个人进化桌面窗口使用独立入口。

## 自检

```bash
# 端点与静态文件
python3 console/uat/smoke.py --url http://127.0.0.1:4460

# 对比接口（每个方法都要能对上轮次；没测的格子必须是 null）
curl -s 'http://127.0.0.1:4460/api/compare?method=dream_rsi' | python3 -m json.tool

# 覆盖矩阵（仍在服务端，但**没有屏在读它**；检查 totals 和缺失原因）
curl -s 'http://127.0.0.1:4460/api/coverage' | python3 -m json.tool

# 查看写接口入口
rg -n 'def do_(POST|PUT|DELETE)' console/server.py
```

`uat/smoke.py` 是观察面的只读 UAT（浏览器实测）；它只发 GET、不启 driver。启动器另由
服务端单元测试覆盖守卫与预检查，人工 UAT 只确认按钮状态，不真正起跑。

> 注意：`static/` 是即改即生效的。改了 Console 的 Python 代码以后，正在跑的那个
> 实例要重启才会生效（静态文件不用）。

### Evidence export API

`GET /api/evidence/catalog` lists safe run identifiers, measured round scores,
status, and declared round/trial limits from the configured `HG_CONSOLE_RUNS`
root. `POST /api/evidence/export` accepts exactly `{"manifest": <author draft>}`
and returns an `evidence-export.v1` JSON attachment named `evidence-export.json`.
The server selects the root; the request cannot specify paths or output files.
Both routes use the console Host/Origin checks; POST also uses the existing JSON
framing and 1 MiB body limit. They do not start experiments or call models.

Deployment limits (positive integer environment variables) default to
`HG_CONSOLE_EVIDENCE_MAX_RUNS=500` directory entries,
`HG_CONSOLE_EVIDENCE_MAX_INPUT_BYTES=67108864` receipt bytes including rechecks,
`HG_CONSOLE_EVIDENCE_MAX_OUTPUT_BYTES=33554432`, and
`HG_CONSOLE_EVIDENCE_MAX_CONCURRENT=2` concurrent catalog/export requests per
process. Oversized inventories are rejected rather than truncated. Limit errors
are HTTP 413 `{"error":"evidence-limit-exceeded"}`; a busy service returns 429
`evidence-busy`, an invalid draft 400 `invalid-manifest`, and an unavailable
receipt root 503 `evidence-unavailable`. Existing HTTP guard errors retain their
usual codes. Limits are per process and should be configured before startup.
Catalog round numbers above JavaScript's safe integer maximum (2^53 − 1) cause
an HTTP 413 limit error instead of silently omitting a round.
