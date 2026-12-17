# 项目组件交付与检查

轻量包可直接用于安装。打开下载包里的 `README.md` 和 `manifest.json`，核对目标环境、版本、依赖、附件和许可。可以用下方命令预检和安装。手动安装时按包内说明把完整的 `skills/<name>/` 目录复制到项目的 `.agents/skills/<name>/`，按需安装[项目指令和 MCP 配置](#哪些组件需要额外安装)。同名旧目录请事先移走并备份。重新打开目标环境，确认列表，再用自己的输入试用。手动卸载时只移除本次新增的配置和目录，恢复旧版备份并再次检查列表。

## 按部署目标选择交付形式

同一轮定制通过重装检查后，可以反复下载同一版本。下载接口为 `GET /api/customization/runs/<id>/download`。未指定 `format` 时始终返回这次重装使用的原始轻量 ZIP。

| 参数 | 归档内容 | 在目标机器准备 |
| --- | --- | --- |
| `?format=lightweight` | 组件、配置、锁和准备命令 | 兼容底座、解释器和声明的依赖 |
| `?format=environment` | 原轻量 ZIP、已展开的 `project/`、运行清单、校验和、启动器及获准附带的运行文件 | 对应 Linux 架构、兼容系统库、`sh`、`sha256sum` 和指定版本的底座 |
| `?format=standalone` | 完整环境包加固定底座的运行文件和许可说明 | 相同的宿主条件，可省去另装底座这一步 |
| `?format=report` | 本轮轻量包的验证摘要，独立 JSON | 失败时也可查看已完成的步骤 |

所有形式均需要自行配置模型和凭据。可离线展开不代表模型可离线运行。服务不会附带个人主目录、模型密钥、任务输入、参考答案或私有评分逻辑。下载前仍应审阅组件本身的内容和许可。旧记录没有分项报告时仍可下载通过原检查的轻量包，不补记任何验证结论。

完整包目前支持指令、资料、模板及只依赖已授权 Node.js 和内置模块的脚本。Python 解释器和标准库、第三方包、MCP、外部服务、未封存的命令或待复核依赖会阻止完整包导出。服务不会将请求静默改成其他形式。各 ZIP 在响应头 `X-HarnessGrad-SHA256` 中给出自身摘要，完整包内的 `environment.json` 另列轻量 ZIP 摘要。完整包只继承相同的组件内容，验证范围需逐包查看。

完整包采用 ZIP32，最多 65,535 个条目，每个条目的 UTF-8 路径最多 65,535 字节。服务在内存中生成和核对完整归档。为保证同一工具能重新读入，归档大小含文件头和目录，受 ZIP32、Node.js 的 Buffer 及单文件读取能力共同限制。当前 Node.js 26 的 `fs.readFileSync` 最多读取 2,147,483,647 字节，实际可处理的大小还取决于可用内存。内嵌轻量 ZIP 仍适用下文的导入配置。

将完整包解压到新建的空目录并保留可执行权限和相对符号链接。核对来源与下载摘要，审查 `start.sh`、许可和组件后，运行 `sh start.sh --check` 核对文件，再运行 `sh start.sh`。启动器在 `project/` 下启动底座，不接管用户配置。DeepSeek Harness 使用 `headless` 模式，可用 `sh start.sh "你的任务"` 传入单次任务。环境包从 `PATH` 查找 `dsh`，独立包使用随包的 Node.js 和 DSH。核验前不要在该目录放置其他启动文件。关闭会话、备份新增文件后即可删除该目录。要安装到已有项目或导回插件库，请使用其中的 `lightweight.zip`。

### 管理员批准附带运行文件

默认不允许随包再分发底座或 Node.js。管理员确认授权范围、适用平台及许可附带义务后，可在服务启动前设置 `HG_CUSTOMIZATION_REDISTRIBUTION`。它的值是 JSON 对象，按 `codex`、`pi`、`opencode`、`deepseek-harness` 或 `node` 精确指定授权。下例中的占位符不会匹配真实文件。

```json
{
  "node": { "sha256": "<target.nodeSha256>", "notice": "<应随包提供的完整许可说明>" },
  "codex": { "sha256": "<target.harnessSha256>", "notice": "<应随包提供的完整许可说明>" }
}
```

摘要取自可信本机报告的 `target`。底座摘要涵盖选定原生文件及其模式，Node.js 摘要对应实际解释器。DeepSeek Harness 的独立包包含已核验的 npm 包树和固定 Node.js，须分别批准 `deepseek-harness` 和 `node`。当组件与底座需要摘要不同的 Node.js 时，此形式不可用。只允许固定清单中的文件，各条 `notice` 将原样公开附带，请勿填入私有数据。说明须为非空且不含 NUL 的有效 Unicode 文本，随 JSON 一并受操作系统的环境变量容量限制。打包和下载时均需匹配。文件变化、授权撤销或缺少许可说明都会阻止新的分发。配置不接受从插件指定的文件路径。

## 在空白项目独立复验

在可信的 HarnessGrad 仓库中，使用 [已准备的本地答题底座](README.md) 和对应版本的隔离工具执行以下命令。它会在临时项目中执行底座及包内服务，请先审阅来源。复验不修改已有项目，不调用线上模型，也不读取历史验收材料。它可单独重试，无需重新定制。

```sh
node customization/src/deploy.ts verify plugin.zip --json
node customization/src/deploy.ts verify plugin.zip --probes probes.json --json
node customization/src/deploy.ts verify project-environment.zip --format environment --json
node customization/src/deploy.ts verify project-standalone.zip --format standalone --json
```

完整包复验需要目标机另有同版本的可信底座。程序先用可信文件重建归档，逐字节核对完整包，再用本机底座和相同项目内容执行重装与卸载。它不会运行下载的启动器或原生二进制文件。报告绑定所传完整包的摘要。用户终端实际加载的个人配置、模型与授权仍需在部署后确认。

独立复验沿用 `HG_CUSTOMIZATION_TIMEOUT_SECONDS` 设置的整体时限。MCP 探针沿用隔离分析的内存、单次时限和输出配置（`HG_CUSTOMIZATION_ANALYSIS_MEMORY_MIB`、`HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS`、`HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES`）。未设置时限时，不另外设置计时器。验证可能长时间运行的组件时，请按目标机器的资源预算配置时限。

`--probes` 接收独立的公开测试向量，每个已登记入口最多一项。只提供希望验证的入口即可。脚本输出沿用[文件任务](FILE-TASKS.md)的核对规则。CSV 按行列和字段核对，JSON 按结构核对，可用 `evaluators` 覆盖默认规则，二进制文件还需提供 `encodings`。验收端保留预期输出和判定方式，报告只记录探针的 SHA-256 摘要和核对结果。`argv` 可省略，仅允许简单字面参数。各底座的本地 MCP 均可用便携 stdio 命令初始化、查找和调用指定工具，逐字核对一条文本结果。请在 `tool` 中填写服务对外提供的原始工具名，例如 `run`，省略底座添加的前缀。下面示例需根据自己的组件名、入口和工具参数调整。

```json
[
  {
    "component": "convert-file",
    "entry": "scripts/main.py",
    "inputs": { "in.txt": "public" },
    "outputs": { "out.txt": "PUBLIC" }
  },
  {
    "component": "convert-service",
    "tool": "run",
    "arguments": { "input": "public" },
    "expectedText": "PUBLIC"
  }
]
```

JSON 的 `ok` 及退出码只说明本次执行是否遇到阻断项。核对 `report` 中的分项结论后再决定是否采用。

- `build`、`install`、`remove` 分别记录归档、空白项目中的安装识别和卸载核对。完整包从用户机器删除的动作需要自行完成。
- `terminal` 和 `permissions` 记录受管环境的检查。Codex、Pi、OpenCode 和 DeepSeek Harness 使用真实 CLI 和本机模拟接口，验证指定文件可读、产物可写，尝试改写输入、读取宿主样本和连接宿主回环服务。各 MCP 入口另外使用相同启动参数和合成项目，核对组件只读、其他项目文件不可见及套接字创建受限。轻量包不会把受管终端的隔离策略带到用户机器。
- `entries` 和 `tools` 单独记录指定入口及输出。只发现工具、进程成功退出、缺少公开探针时均不认定输出正确。缺少独立工具结论时只能建议复核。已观察到的入口失败会阻止该交付，即使模型绕过工具完成了任务。
- `task` 仅涵盖交付流程中允许复测的公开任务。独立命令没有任务材料，始终保留未确认状态。报告不会代替用户选择。

## 在目标项目检查或安装

在可信的 HarnessGrad 仓库根目录使用 Node.js 26 和 [已安装的依赖](README.md)。从仓库执行检查，不要从下载包中运行脚本。下例把完整 ZIP 和已有项目目录作为两个参数。

```sh
archive="$HOME/Downloads/plugin.zip"
project="$HOME/work/project"
node customization/src/deploy.ts check "$archive" "$project"
```

`check` 只读检查项目，核对 ZIP 文件清单、组件摘要、插件分组、原生配置、必需依赖、安装目录及冲突。它检查目标命令是否存在，并按需检查 Bubblewrap、系统库和用户命名空间的可见设置。它不会启动底座、MCP 或项目代码，也不会读取用户级配置或向模型发送请求。

在目标机器上，把相应的 `codex`、`pi`、`opencode` 或 `dsh` 命令加入 `PATH`，手动核对 `--version` 输出与清单版本是否一致。技能安装位置为 `.agents/skills/<name>/SKILL.md`。请允许目标 CLI 读取项目技能和根目录的 `AGENTS.md`。使用 OpenCode 时请开启项目发现，并确认同名技能实际加载自本项目。

[DeepSeek Harness](DEEPSEEK_HARNESS.md) 从最近包含 `.git` 的目录发现项目技能。没有该目录时使用当前工作目录。请在项目根目录安装和启动。DSH 优先读取 `.dsh/skills/`，也识别平铺的 Markdown。预检会报告与本包同名的 `.dsh/skills/<name>`、`.dsh/skills/<name>.md` 和 `.agents/skills/<name>.md`。若其他目录的文件头也声明了相同名称，仍需手动核实实际来源。没有 MCP 时，可使用 `dsh --profile headless "你的任务"` 启动。

需要检查 Python 版本时，若 `PATH` 中的 `python3` 指向系统解释器，程序使用固定的 `/usr/bin/python3 -IBS --version` 核对完整版本号。自定义解释器或包装程序不会被执行，请根据预检提示在可信环境中手动核对版本和依赖。隔离 MCP 服务使用固定的系统解释器。

如需第三方 Python 包，在预检前按[插件库的运行条件](LIBRARY.md)设置 `HG_CUSTOMIZATION_SKILL_PACKAGES`。多个预供目录用冒号分隔。清单有 `dependencyLock` 时，预检会比对解释器版本、摘要、各组件脚本入口以及包文件内容摘要。受管终端按入口选择已声明的只读文件子集。预检不改写项目的 Python 搜索路径，安装前还需确认用户项目中的解释器可以加载对应版本。即使原运行环境已不可用，仍可凭完整 ZIP 和安装回执移除。

用 `--json` 读取路径、错误和提醒。退出码 0 表示未发现阻断项，1 表示需要处理。预检沿用 `HG_CUSTOMIZATION_IMPORT_BYTES`，默认 1 MiB，检查 ZIP 和展开后的总大小。较大的可信包可显式调高该值。旧包如缺少组件摘要，请重新导出再检查。

**自动安装仅适用于 Linux 上没有冲突的项目**。确认来源可信、许可证允许使用，并审阅脚本和项目指令。关闭目标项目的会话，避免与其他写入并发，再执行安装。

```sh
node customization/src/deploy.ts install "$archive" "$project"
```

命令会重复预检。它只新建组件文件和必要的原生配置，拒绝合并旧目录、覆盖配置或沿符号链接写入。安装本地 MCP 时会创建[对应底座的项目配置](#安装本地-mcp-服务)。启动已授权的项目可能自动运行其中的服务。安装后请保留原 ZIP 和 `.agents/.harnessgrad-<摘要>.json` 回执。要卸载，关闭会话并执行以下命令。

```sh
node customization/src/deploy.ts remove "$archive" "$project"
```

卸载前会核验同一 ZIP 的回执、已安装文件内容和组件目录。文件有改动、目录内多了文件或缺少回执时，请手动检查并保留自己的修改。卸载只删除本包添加的文件和本次创建的空目录。安装与移除涉及多个文件，强制中断后请核对磁盘状态。

### 哪些组件需要额外安装

- **项目指令**。根目录的 `AGENTS.md` 按提案顺序组合各条指令。项目已有同名文件时，把本包带有名称标记的区块合并进去。重新启动底座后核实指令已加载。卸载时只移除这些区块。
- **本地 MCP 服务**。除组件目录外，还需安装对应底座的项目配置并授予项目访问权限。具体步骤见下节。
- **其他组件**。Skill、共享 Python 工具、参考资料和输出模板随各自目录安装。入口和依赖见清单。

导回[插件库](LIBRARY.md)时请选择完整 ZIP 或已完成的交付记录。根清单里保存着类型、来源和依赖，只复制安装目录会丢失这些信息。

### 安装本地 MCP 服务

同一个未限定 `runtime.harness` 的 Python stdio 组件可用于四个底座。含 MCP 的轻量包只生成本次答题底座的配置。请核对包内脚本、启动参数和服务名，确认与项目及用户配置没有冲突。只在审阅通过后授权项目。

| 答题底座及示例版本 | ZIP 根目录文件 | 目标项目中的位置 | 服务配置 |
| --- | --- | --- | --- |
| Codex 0.178.0 | `codex-mcp.toml` | `.codex/config.toml` | `mcp_servers` |
| Pi 1.10.0 | `pi-mcp.json` | `.pi/mcp.json` | `mcpServers` |
| OpenCode 2.5.1 | `opencode-mcp.json` | `opencode.jsonc` | `mcp.servers` |
| DeepSeek Harness 0.3.0-rc.3 | `deepseek-mcp.yml` | `.dsh/harnessgrad-mcp.yml` | Cordis 补丁中的 `insert` 项，启动时指定 `--patch` |

1. 确认目标机器允许 Linux 普通用户创建用户命名空间，并已安装 `/bin/python3`、`/usr/lib` 下的标准库和 `libseccomp.so.2`。运行 `bwrap --disable-userns --version` 核对选项。自动安装需要在 `PATH` 中找到兼容的 `bwrap`。手动安装时可在目标配置中把 `command`（OpenCode 为 `command[0]`）改为可信的 Bubblewrap 绝对路径，例如 Codex 随附的 `codex-resources/bwrap`。保留全部隔离参数和原始 ZIP。
2. 自动安装会把配置写入表中位置。手动安装时，若项目尚无配置，按表复制并改名。已有配置请只合并所需条目。OpenCode 还可能读取 `opencode.json`、`.opencode/opencode.json` 或 `.opencode/opencode.jsonc`，其中任一文件已存在都会阻止自动安装该配置。Pi 使用 `exposure: "direct"`，请一并核对 `autoEnableCodemode` 对项目其他服务的影响。
3. 从项目根目录启动对应 CLI，允许读取项目配置并按需授权工具。Pi 需启用 MCP，运行 `pi mcp list --json` 查看服务是否来自项目、状态是否为 `connected`、工具列表是否非空。OpenCode 需开启项目发现。各底座都应核对工具列表，再用一条已知输入调用工具，检查返回值。
4. 手动卸载时先关闭会话，移除本次新增的配置和组件目录，恢复之前的项目设置。重启后检查工具列表。手动安装没有自动卸载回执。

**DeepSeek Harness 需要在每次启动时显式加载补丁。** 自动安装和手动安装都适用。请在目标项目根目录执行以下命令，替换任务内容。该命令会使用你配置的模型，可能产生费用。只需离线验装时，使用上文的 `deploy.ts verify`。

```sh
dsh --profile headless --patch .dsh/harnessgrad-mcp.yml "你的任务"
```

补丁使用 YAML 支持的 JSON 格式，每个服务对应一条随附的 `@deepseek-ai/dsh-mcp-client` 插件配置。无需运行 `dsh plugin`，也无需修改用户的 profile。DSH 协商 stdio 协议时可能先启动探测进程，再启动实际服务，服务应允许重复启动。插件加载失败时 DSH 仍可能正常退出，请检查警告和工具注册。DSH 模型侧工具名形如 `mcp__hg_convert_service__run`，长服务名会缩短，工具名归一化或截断后可能带摘要。卸载后去掉对应的 `--patch` 参数。

## 怎样核对来源

| 清单字段 | 核对内容 |
| --- | --- |
| `harness`、`harnessVersion` | 完整交付包记录检查使用的答题底座（`codex`、`pi`、`opencode` 或 `deepseek-harness`）和版本。单组件导出时显式选择的底座只标记配置用途，不含 `harnessVersion` |
| `plugins` | 按发布插件分组列出已适配的组件、安装路径和必需依赖。无上游声明的独立组件按目录来源或项目本地组件展示 |
| `components[].plugin` | 上游格式、名称、版本和可用的修订标识。`gaps` 记录未适配能力。请勿直接执行上游钩子和扩展 |
| `policy`、`decision`、`checked`、`passed`、`limitations` | 本次评估策略、建议、已判定任务数、通过数及适用范围。旧记录可能没有策略字段 |
| `components[].path`、`files` | 组件目录和目录内的完整文件列表，包括 `SKILL.md`、脚本、资料及随附的许可和声明 |
| `kind`、`entry`、`runtime` | 组件类型、资料、模板或脚本入口及声明的运行环境 |
| `requires` | 必需依赖须一起安装。包内依赖固定到对应组件的 `sha256`。标记了 `optional` 的依赖可能未随包提供 |
| `components[].dependencies` | 已声明或识别出的 Python 版本范围、发行包、命令、服务和网络要求。归档原件及排除路径不进入安装包 |
| `dependencyCheck` | 需要第三方包时记录打包时核对的发行名称、要求和版本。核对范围仅限元数据，不代表目标机器能加载这些包 |
| `origin`、`derivedFrom`、`history` | 原始目录条目、派生来源及历史组件的名称和摘要。来源可包含版本、作者、许可、上游标识、HTTPS 链接或仓库相对路径 |

[组件摘要](../../customization/src/components.ts)覆盖名称、正文、附件路径和字节、类型、入口、依赖及运行环境。修改随附许可文件也会改变摘要。目录重新发布时，作者、来源链接等元数据可能改变，因此摘要不参与验证发布者身份。来源链接不会被交付过程访问。请自行确认作者、授权和再分发条件。

单独导出的库组件可声明外部依赖。请先补齐必需依赖，核对摘要再安装。单组件导出包未经整组重装和任务检查。单独下载 MCP 时，未选择底座则沿用组件的 `runtime.harness` 限制，无限制时默认生成 Codex 配置。选择底座不会改变组件本身的运行要求或摘要。

## 如何决定是否采用

运行状态 `ready` 表示可以下载 ZIP。采用前请看清单的 `decision`、`policy` 和 `limitations`，再到运行详情核对未通过、未核实和有争议的要求。即使 `passed` 与 `checked` 相等，仍可能有条件缺测。例如，两个公开任务都通过了，独立验收却缺少有效判据，此时仍可能拿到供检查的 ZIP，建议为 `review`。

| 评估方式 | 怎样解读建议 |
| --- | --- |
| 仅试用 `trial` 或[组件对照](CONTRASTS.md) | 保留 `review`，由你检查实际交付和两版差异。 |
| 指定要求 `specified` | `recommend` 只适用于已核对的指定要求。 |
| 修复 `repair` | 建议试用需在原任务复现并修复错误，还要在另一条起始版本已通过的任务上保持通过。 |
| 独立验收 `independent` | 核对[评测计划](PROCESS.md#read-the-case-plans)是否完成、各项要求是否独立核实、同题对照是否有改善。若只有公开试用改善、独立对照持平，建议仅限已测范围。组件使用情况单独记录。 |

同一评分版本对相同材料给出矛盾判定时，相关对照不能支持采用。同一输入的复测结果与初测不符也可能影响建议。独立验收中，撤销错误判据后，需要用新的独立输入核实受影响的要求。连续指标的变化、重复试验次数和重装通过都不能补足这类证据。详见[验收依据](EVIDENCE.md)。

## 如何判断交付检查结果

运行记录的 `delivery` 保存各步状态。遇到失败时，先查看失败阶段、错误信息和已保存的任务记录。检查未通过时服务会保留诊断，停止提供该次交付包。

1. **安装 `install`**。服务逐项核对最终 ZIP 的路径和字节，用包内文件还原一个空白项目。新启动的离线原生进程核对版本、项目组件列表和每个入口路径。随后再从磁盘读取组件，核对文件、摘要与依赖。文件多出、丢失、被替换或变成符号链接都会使检查失败。
2. **任务复跑 `smoke`**。使用还原的组件逐项复跑候选已通过的公开试用和组件对照案例，按原有评分方案单独核对。复跑失败或无法判定时停止交付。没有可用任务时会标记 `uncertain`，包内说明也会注明未验证。复跑只检查重装后的候选，不增加两版对照的重复观测次数。
3. **卸载 `remove`**。服务移除本次安装的目录，核对空白项目的原始目录结构，再启动独立的离线进程确认无项目组件残留。即使任务复跑失败，也会尝试卸载。取消时清理临时项目，未完成的检查不计为通过。此步骤只覆盖空白项目，已有项目的同名备份仍需自行恢复。

Pi 通过离线 RPC 核对项目技能清单及路径，服务另行核对 `AGENTS.md` 的内容。OpenCode 和 DeepSeek Harness 在隔离会话中使用本机模拟接口，检查项目指令是否进入上下文，并逐个调用原生技能读取工具核对目录。DeepSeek Harness 的安装与终端探针固定使用本地 Chat Completions 协议。实际任务复跑沿用所选答题协议。安装与卸载检查不请求真实模型。任务复跑会使用配置的答题模型，可能执行 Python 或 Node.js 脚本。

包含 MCP 时，服务端的安装检查还会核对 ZIP 中的原生配置，将原始字节只读挂载到[对应的项目路径](#安装本地-mcp-服务)。**这一步会启动本地服务并检查工具注册**。Codex 在临时会话中查询服务状态，Pi 用 `pi mcp list --json` 检查项目服务和工具，OpenCode 和 DeepSeek Harness 从发给本机模拟接口的工具列表中核对每个服务。安装检查不会调用 MCP 业务工具。任务复跑可能调用这些工具，请另行核对[调用记录](SCRIPTS.md#reading-the-evidence)和任务结果。

交付清单只收录评估汇总。服务不会把私有验收任务、回答、修改说明、用户上传文件或下载的研究原件自动加入 ZIP。组件正文和随附文件会按原样交付，分享前请检查其中是否含有敏感内容。

## 交付失败后继续

用 `resume` 继续原运行。服务保留已完成的两版评测，在空白目录重新安装和卸载。仅卸载失败时，相同包中已通过的公开复测可以直接复用。上次已收到完整答卷但来不及评分时，可以接着判分。重装答错、结果未确认或缺少匹配回执时，需要重新试用，可能再次计费。

服务核对安装内容、依赖声明、底座和模型环境、公开输入及评分版本，再用执行回执核对答卷摘要。只调整交付建议和汇总数字不会改变安装内容。环境记录涵盖底座版本与路径、模型配置和运行平台，不能证明同一路径下的程序或远端模型从未被替换。旧记录缺少复用依据时会重新检查。

- `delivery.assessment` 保留重装前的评测建议。重装失败时没有已发布的交付决定。如果公开案例确实答错，后来重试通过，最终建议仍为 `review`，请比较两次答卷。
- `delivery.history` 按时间保存之前的安装、复测和卸载检查。当前结果在 `delivery` 顶层。历史中的 `trials` 保留实际复测记录，`reused` 用从 1 开始的案例序号和检查轮次指向复用依据。未完成的步骤可能没有状态，不能按通过计。
- 如果已写出声明的文件，但模型断流或异常退出，服务会尽可能把通过安全检查的文件保存在该次执行回执的 `unconfirmed` 中，供诊断使用。未确认文件不参与评分。若隔离进程已被终止、文件不安全或未收到文件清单，可能无法收回文件。

## 交付包完整性

服务在同一笔 SQLite 事务中保存最终运行记录、已核验的 ZIP 字节和 SHA-256 摘要。下载、选用和从运行导入插件时会重新核对。若文件缺失或摘要不符，请核对[离线备份](BACKUP.md)，历史的 `ready` 状态只说明发布时通过了检查。

升级到运行库架构版本 7 时，服务为已有归档按当时的字节建立摘要，保留原包和原始记录。这只能检测升级后的变化。摘要与归档存放在同一数据库，无法防止有权同时改写两者的人篡改记录。
