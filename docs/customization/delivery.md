# 项目组件交付与检查

已交付的 Codex、Pi、OpenCode 和 DeepSeek Harness 项目均可在 Console [打开独立工作台](workbench.md)，无须手动解压或修改个人底座配置。也可在交付页选择[模拟业务试用](tryout.md)，用自己的文件和私有模拟接口或网页完成一次任务。

轻量包可直接用于安装。打开下载包里的 `README.md` 和 `manifest.json`，核对目标环境、版本、依赖、附件和许可。可以用下方命令预检和安装。手动安装时按包内说明把完整的 `skills/<name>/` 目录复制到项目的 `.agents/skills/<name>/`，按需安装[项目指令和 MCP 配置](#哪些组件需要额外安装)。同名旧目录请事先移走并备份。重新打开目标环境，确认列表，再用自己的输入试用。手动卸载时只移除本次新增的配置和目录，恢复旧版备份并再次检查列表。

## 按部署目标选择交付形式

同一轮定制通过重装检查后，可以反复下载同一版本。下载接口为 `GET /api/customization/runs/<id>/download`。未指定 `format` 时始终返回这次重装使用的原始轻量 ZIP。

| 参数 | 归档内容 | 在目标机器准备 |
| --- | --- | --- |
| `?format=lightweight` | 组件、配置、锁和准备命令 | 兼容底座、解释器和声明的依赖 |
| `?format=environment` | 原轻量 ZIP、已展开的 `project/`、运行清单、校验和、启动器及获准附带的运行文件 | 对应 Linux 架构、兼容系统库、`sh`、`sha256sum` 和指定版本的底座 |
| `?format=standalone` | 完整环境包加固定底座的运行文件和许可说明 | 相同的宿主条件，可省去另装底座这一步 |
| `?format=report` | 当前有效结论、签名意见（`opinions`）、多条件建议（`choices`）、统一操作许可（`operationPermissions`）、成绩、业务评价、限制、重装关联与同包补验汇总（独立 JSON） | 所有已结束的 `ready` 与 `unchanged` 运行（含裸底座、无包、历史快照归档与 `publicationBlocked`）均可下载查阅，严格排除 `user_only` 核验结果 |

ZIP 内的 `manifest.json` 和 `README.md` 仅记录组件、依赖、适用环境、安装、使用与卸载等稳定事实，不内嵌可变的成绩、业务评价或采纳建议；更新建议或追加正式意见更正不会改变已验 ZIP 的内容和 SHA-256。所有形式均需要自行配置模型和凭据。可离线展开不代表模型可离线运行。服务不会附带个人主目录、模型密钥、任务输入、参考答案、仅供用户核验结果或私有评分逻辑。下载前仍应审阅组件本身的内容和许可。

服务通过统一的 `operationPermissions`（覆盖 `isolatedUse`、`selfDownload`、`reportDownload`、`selectForProject`、`shareProject`、`releasePublic`、`regrade`、`useAsBaselineAuto`、`useAsBaselineExplicit`）在 Console、CLI、HTTP、报告、试用与工作台间同步治理展示与执行：
- 下载 ZIP 时核对 `selfDownload`（以及项目/公开发布时的 `shareProject`、`releasePublic`）与必需安装条件，并在响应头返回 `X-HarnessGrad-SHA256`、`X-HarnessGrad-Delivery-Format`、`X-HarnessGrad-View-Source`、`X-HarnessGrad-View-Seq`、`X-HarnessGrad-Auth-Generation` 和 `X-HarnessGrad-Scope`（当前适用范围、操作许可摘要、有效意见与已知限制）。Console 代理（`console/customization/proxy.py`）透传全部上述响应头，CLI 与 Console 前端在正式保存文件前均流式/字节核对 `X-HarnessGrad-SHA256`（含动态组包的完整环境包、完整独立包及 JSON 报告）。
- `?format=report`（`reportDownload`）属于只读交付报告（严格排除 `user_only` 核验结果），适用于全部已结束的 `ready` 和 `unchanged` 运行（包括裸底座、无交付包、已执行 `block_publication` 或来自历史快照归档的运行），透明呈现当前操作许可、有效意见与限制。
- `block_publication`（`publicationBlocked`）阻止 ZIP 导出（`selfDownload`）与项目/公开发布（`shareProject`、`releasePublic`），但不阻止本机隔离试用或工作台（`isolatedUse`）、获准的内部复评（`regrade` / `regrade-scoped`）、项目本机选用（`selectForProject`）以及只读交付报告（`reportDownload`）。
- 打包完成后再执行 `share_user_cases`（`sharedAfterPackaging: true`）用于为后续迭代提供输入，不会追溯限制重新下载已打包的原 ZIP。
- 自动检索导入、尚未核实再分发许可的第三方插件标为 `trialOnly: true`。改名、派生或在另一次运行中复用均保留试用限制。选入本版后不能导出或选用该组合，试用后弃用不影响其他方案。
- 本人下载、存入本机库和项目选用都要求交付包摘要与重装报告相符，构建、安装、终端、权限及卸载检查通过，明确登记的入口检查有效。补验证实必要技术条件失败时，同一包暂停相应操作。裸底座不需要交付包。
- 如果某个工具没有登记独立输出样例，且必要权限和安装检查通过，可按许可取回包自用。未经核实的必要入口限制推荐和扩大分享。扩大分享还需核对实际接收范围与第三方许可。

对于项目组件，完整包目前支持指令、资料、模板及只依赖已授权 Node.js 和内置模块的脚本。项目组件若依赖 Python 解释器和标准库、第三方包、MCP、外部服务、未封存的命令或待复核依赖，会阻止完整包导出。服务不会将请求静默改成其他形式。各 ZIP 在响应头 `X-HarnessGrad-SHA256` 中给出自身摘要，完整包内的 `environment.json` 另列轻量 ZIP 摘要。完整包只继承相同的组件内容，验证范围需逐包查看。

管理员登记的[任务运行时及依赖](runtime-component.md#环境包和独立包)单独管理。轻量包在 `taskEnvironments[].runtimes` 中保存公开锁。环境包与独立包按 `runtime:<id>` 的运行时锁摘要和授权附带工具文件，Node 工具还需解释器授权，Python 工具需目标机提供相同摘要的系统解释器。其他任务环境组件需要另行部署，存在这类组件时不能生成独立包。

公开任务声明的环境即使没有通过复测的案例，也要列入交付清单。仅供私有验收使用的环境不列入。旧包若缺少公开环境或环境摘要不符，仍可下载原始轻量包，但不能据此导出环境包或独立包。

完整包采用 ZIP32，最多 65,535 个条目，每个条目的 UTF-8 路径最多 65,535 字节。服务在内存中生成和核对完整归档。为保证同一工具能重新读入，归档大小含文件头和目录，受 ZIP32、Node.js 的 Buffer 及单文件读取能力共同限制。当前 Node.js 26 的 `fs.readFileSync` 最多读取 2,147,483,647 字节，实际可处理的大小还取决于可用内存。内嵌轻量 ZIP 仍适用下文的导入配置。

将完整包解压到新建的空目录并保留可执行权限和相对符号链接。核对来源与下载摘要，审查 `start.sh`、许可和组件后，运行 `sh start.sh --check` 核对文件，再运行 `sh start.sh`。启动器在 `project/` 下启动底座，不接管用户配置。DeepSeek Harness 使用 `headless` 模式，可用 `sh start.sh "你的任务"` 传入单次任务。环境包从 `PATH` 查找 `dsh`，独立包使用随包的 Node.js 和 DSH。核验前不要在该目录放置其他启动文件。关闭会话、备份新增文件后即可删除该目录。要安装到已有项目或导回插件库，请使用其中的 `lightweight.zip`。

### 管理员批准附带运行文件

默认不允许随包再分发底座、Node.js 或任务运行时。管理员确认授权范围、适用平台及许可附带义务后，可在服务启动前设置 `HG_CUSTOMIZATION_REDISTRIBUTION`。它的值是 JSON 对象，按 `codex`、`pi`、`opencode`、`deepseek-harness`、`node` 或 `runtime:<id>` 精确指定授权。下例中的占位符不会匹配真实文件。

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

便携 MCP 探针在启动 Bubblewrap 前设置 `prlimit --nproc=2048`。Linux 按实际用户 ID 合计线程数，同一用户的其他并行任务也可能影响探针。若入口的 `permissions` 提示资源暂不可用，请检查该用户的进程与线程总数和系统限制，减少同时运行的任务后重新复验。此提示本身无法确认具体是哪项限制。隔离检查失败时不执行该入口的工具探针。

`--probes` 接收独立的公开测试向量，每个已登记入口最多一项。只提供希望验证的入口即可。脚本输出沿用[文件任务](file-tasks.md)的核对规则。CSV 按行列和字段核对，JSON 按结构核对，可用 `evaluators` 覆盖默认规则，二进制文件还需提供 `encodings`。验收端保留预期输出和判定方式，报告只记录探针的 SHA-256 摘要和核对结果。`argv` 可省略，仅允许简单字面参数。各底座的本地 MCP 均可用便携 stdio 命令初始化、查找和调用指定工具，逐字核对一条文本结果。请在 `tool` 中填写服务对外提供的原始工具名，例如 `run`，省略底座添加的前缀。下面示例需根据自己的组件名、入口和工具参数调整。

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
- `entries` 列出共享工具、MCP 声明的入口，以及 Skill 正文指明、显式选择复验或复测时确实调用的脚本。`attachments` 列出其余随附脚本。文件位于 `scripts/` 目录本身不代表它能作为命令单独使用。可显式指定普通 Skill 的 `scripts/` 下的脚本，不能借此调用共享工具或 MCP 的内部文件。
- `entries[].replay` 统计公开任务复测时，该入口能归因的成功、失败和结果不明的调用次数。三项均为 0 表示未确认调用。读取 Skill、执行未标明入口的 Python 命令、其他阶段的试用都不计入。MCP 按服务入口汇总。重试复用已有复测记录时，同一条调用只计一次，来源见 `delivery.reused`。独立复验命令没有业务复测记录。
- `entries[].tool` 核对独立样例的实际输出，`tools` 汇总各项工具核查。一次调用成功并不能证明其输出正确。若业务复测中确认入口调用失败，即使另一次单独核对成功或模型通过其他方式答对，仍会阻止交付。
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

[DeepSeek Harness](deepseek-harness.md) 从最近包含 `.git` 的目录发现项目技能。没有该目录时使用当前工作目录。请在项目根目录安装和启动。DSH 优先读取 `.dsh/skills/`，也识别平铺的 Markdown。预检会报告与本包同名的 `.dsh/skills/<name>`、`.dsh/skills/<name>.md` 和 `.agents/skills/<name>.md`。若其他目录的文件头也声明了相同名称，仍需手动核实实际来源。没有 MCP 时，可使用 `dsh --profile headless "你的任务"` 启动。

需要检查 Python 版本时，若 `PATH` 中的 `python3` 指向系统解释器，程序使用固定的 `/usr/bin/python3 -IBS --version` 核对完整版本号。自定义解释器或包装程序不会被执行，请根据预检提示在可信环境中手动核对版本和依赖。隔离 MCP 服务使用固定的系统解释器。

如需第三方 Python 包，在预检前按[插件库的运行条件](library.md)设置 `HG_CUSTOMIZATION_SKILL_PACKAGES`。多个预供目录用冒号分隔。清单有 `dependencyLock` 时，预检会比对解释器版本、摘要、各组件脚本入口以及包文件内容摘要。受管终端按入口选择已声明的只读文件子集。预检不改写项目的 Python 搜索路径，安装前还需确认用户项目中的解释器可以加载对应版本。即使原运行环境已不可用，仍可凭完整 ZIP 和安装回执移除。

用 `--json` 读取路径、错误和提醒。退出码 0 表示未发现阻断项，1 表示需要处理。预检沿用 `HG_CUSTOMIZATION_IMPORT_BYTES`，默认 1 MiB，检查 ZIP 和展开后的总大小。较大的可信包可显式调高该值。旧包如缺少组件摘要，请重新导出再检查。

**自动安装仅适用于 Linux 上没有冲突的项目**。确认来源可信、许可证允许使用，并审阅脚本和项目指令。关闭目标项目的会话，避免与其他写入并发，再执行安装。

```sh
node customization/src/deploy.ts install "$archive" "$project"
```

命令会重复预检。它只新建组件文件和必要的原生配置，拒绝合并旧目录、覆盖配置或沿符号链接写入。安装本地 MCP 时会创建[对应底座的项目配置](#安装本地-mcp-服务)。启动已授权的项目可能自动运行其中的服务。安装后请保留原 ZIP 和 `.agents/.harnessgrad-<摘要>.json` 回执。

自动安装对 Skill 的 `scripts/` 子树中首行指定 `#!/usr/bin/python3`、`#!/bin/python3` 或 `#!/usr/bin/env python3` 的 `.py` 文件授予所有者读取与执行权限（`0500`）。解释器行使用 LF 换行且不附加选项。其余文件以 `0600` 创建，包括普通 Python 源码、数据、Node.js 模块、指令和回执。自动安装不会照搬 ZIP 的权限位。手动解压、复制和旧安装可能缺少执行位。

如需第三方包，请在确认过依赖的项目解释器环境内运行 `python3 -B .agents/skills/<组件名>/scripts/<脚本名>.py`，替换实际路径并按组件说明传参。`-B` 可避免导入辅助模块时在组件目录生成字节码缓存。直接执行首行指定 `/usr/bin/python3` 的脚本会使用系统解释器，即使已启用虚拟环境。仅设置 `HG_CUSTOMIZATION_SKILL_PACKAGES` 不会给用户项目安装包或配置模块搜索路径。

### 核对现有安装与卸载

在恢复备份、切换工作环境或重新进入已有项目时，可用原始 ZIP 静态核对自动安装结果。

```sh
node customization/src/deploy.ts check-installed "$archive" "$project"
```

`check-installed` 核对安装回执、组件目录和内容、需直接运行的脚本权限、已知同名遮蔽文件、所需命令和依赖。检查只读，不运行用户项目中的脚本，也不能证明个人 CLI 实际加载了哪些组件。缺少执行位时，可用 `python3` 调用脚本，或审阅后只恢复该脚本的所有者执行权限。发现文件被修改、目录多出文件或配置发生冲突时，请先备份并核对差异。手动复制的组件没有安装回执，需要自行核对。

安装或卸载后请重新启动目标底座并新建会话，确认显示的技能名称和来源。旧对话可能仍有之前的指令、工具输出和文件引用。Console 中的工作台使用[独立项目](workbench.md)，不会自动沿用个人 CLI 的对话与文件。

要卸载，关闭会话并执行以下命令。

```sh
node customization/src/deploy.ts remove "$archive" "$project"
```

卸载前会核验同一 ZIP 的回执、已安装文件内容和组件目录。文件有改动、目录内多了文件或缺少回执时，请手动检查并保留自己的修改。卸载只删除本包添加的文件和本次创建的空目录。安装与移除涉及多个文件，强制中断后请核对磁盘状态。

### 哪些组件需要额外安装

- **项目指令**。根目录的 `AGENTS.md` 按提案顺序组合各条指令。项目已有同名文件时，把本包带有名称标记的区块合并进去。重新启动底座后核实指令已加载。卸载时只移除这些区块。
- **本地 MCP 服务**。除组件目录外，还需安装对应底座的项目配置并授予项目访问权限。具体步骤见下节。
- **其他组件**。Skill、共享 Python 工具、参考资料和输出模板随各自目录安装。入口和依赖见清单。

导回[插件库](library.md)时请选择完整 ZIP 或已完成的交付记录。根清单里保存着类型、来源和依赖，只复制安装目录会丢失这些信息。

### 安装本地 MCP 服务

同一个未限定 `runtime.harness` 的 Python stdio 组件可用于四个底座。含 MCP 的轻量包只生成本次答题底座的配置。请核对包内脚本、启动参数和服务名，确认与项目及用户配置没有冲突。只在审阅通过后授权项目。

| 答题底座及示例版本 | ZIP 根目录文件 | 目标项目中的位置 | 服务配置 |
| --- | --- | --- | --- |
| Codex 0.180.0 | `codex-mcp.toml` | `.codex/config.toml` | `mcp_servers` |
| Pi 1.12.0 | `pi-mcp.json` | `.pi/mcp.json` | `mcpServers` |
| OpenCode 2.6.7 | `opencode-mcp.json` | `opencode.jsonc` | `mcp.servers` |
| DeepSeek Harness 0.3.0-rc.5 | `deepseek-mcp.yml` | `.dsh/harnessgrad-mcp.yml` | Cordis 补丁中的 `insert` 项，启动时指定 `--patch` |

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
| `components[].path`、`files` | 组件目录和目录内的完整文件列表，包括 `SKILL.md`、脚本、资料及随附的许可和声明 |
| `kind`、`entry`、`runtime` | 组件类型、资料、模板或脚本入口及声明的运行环境 |
| `requires` | 必需依赖须一起安装。包内依赖固定到对应组件的 `sha256`。标记了 `optional` 的依赖可能未随包提供 |
| `components[].dependencies` | 已声明或识别出的 Python 版本范围、发行包、命令、服务和网络要求。归档原件及排除路径不进入安装包 |
| `dependencyCheck` | 需要第三方包时记录打包时核对的发行名称、要求和版本。核对范围仅限元数据，不代表目标机器能加载这些包 |
| `origin`、`derivedFrom`、`history` | 原始目录条目、派生来源及历史组件的名称和摘要。来源可包含版本、作者、许可、上游标识、HTTPS 链接或仓库相对路径 |

[组件摘要](../../customization/src/components.ts)覆盖名称、正文、附件路径和字节、类型、入口、依赖及运行环境。修改随附许可文件也会改变摘要。目录重新发布时，作者、来源链接等元数据可能改变，因此摘要不参与验证发布者身份。来源链接不会被交付过程访问。请自行确认作者、授权和再分发条件。

单独导出的库组件可声明外部依赖。请先补齐必需依赖，核对摘要再安装。单组件导出包未经整组重装和任务检查。单独下载 MCP 时，未选择底座则沿用组件的 `runtime.harness` 限制，无限制时默认生成 Codex 配置。选择底座不会改变组件本身的运行要求或摘要。

## 如何决定是否采用

运行状态 `ready` 表示可以下载受测版本的 ZIP。先看运行详情中受测版本和起始版本各自满足了哪些要求、同题表现有什么变化，再看 `decision` 的建议。选用版本需要你在项目中确认。

| 建议 | 含义 |
| --- | --- |
| `adopt` | 建议采用受测候选版，查看已验证的收益和适用范围。 |
| `keep` | 建议保留起始版本。若本次还评测了候选版，下载的 ZIP 装的是候选版。 |
| `alternatives` | 建议按用途和条件在两版间选择。请分别核对适用范围和失败项。 |
| `no_selection` | 未选定替换方案。独立试用仍可能有针对特定用途的使用建议。结合评估方式、证据缺口和交付检查判断原因。 |

新包清单的 `comparison` 取值 `project` 表示指定项目版本，`bare` 表示无组件底座。请在运行详情核对具体编号和受测配置。同一版本/侧别在不同条件下可并存多条独立意见（`choices.reuse[]`、`choices.replacement[]`，各带自然语言 `condition`），仅陈述事实或疑点时不强迫填写推荐方向（`action` 可省略或填 `defer`）。署名意见列表 `opinions` 汇总主 Agent 选版理由、验收发现与结案后更正/反驳（`POST /api/customization/runs/:id/opinions` 或 CLI `add-opinion`）：原作者用 `supersedes` 更正自己当前仍有效的意见且不影响其他意见，其他角色用 `rebuts` 提出反驳且不改写原作者记录。当新事实出现时——例如重装或同包补验的必需入口失败、正式重判推翻所引案例结果（含复测翻转）、两侧实际部署相同、直接材料撤权或用户视图中必检 `user_only` 核验失败/未完成——系统仅按依赖关系将受影响的意见标为 `invalidated` 或 `pending_review`，不清空干净文本，也不连带清除无关意见；只有触及真实受保护凭据或受限路径的条目才会按访问边界标为 `withheld_access`（不因字面措辞或未核实条件隐藏建议）。历史 ZIP 的内容和摘要不追溯改写，使用旧包前请核对当前运行详情。

**独立试用的 ZIP 始终交付受测候选版。** 例如，`decision` 为 `keep` 且 `passed` 与 `checked` 都是 1 时，建议保留起始版，候选版有一次通过的首答。要核实起始版成绩，请查看 `fieldResults.original.first`。仅评估起始版时没有候选版交付包。独立试用建议不构成操作授权。

`fieldResults.candidate.number` 对应本轮的候选版本号。`candidate` 和 `original` 都将首答 `first` 与同题复测 `repeats` 分开统计。每组列出通过 `passed`、未通过 `failed`、已作答但无法判定 `unverified`、未取得可核实答卷 `unmeasured`。顶层 `checked` 只合计候选版首答的通过和未通过。`candidateOnly` 表示仅安排候选版的任务数。

独立试用建议有限试用、按条件使用或选用某版时，Console 会在建议旁提示该版本有多少项未通过、未核实或缺测。交付页、包内 README 和工作台也会显示这些提示。候选版分列首答与复测，起始版合计两者。统计覆盖本轮该版本的全部记录，可能包含建议范围以外的任务。请回到 Console 概览对照验收意见、引用的答卷和适用条件。提示不改变判分或选版。旧包中的 README 保持原样。

即使 `passed` 与 `checked` 相等，仍可能有条件缺测。例如，两个公开任务都通过了，独立验收却缺少有效判据。此时仍可能拿到供检查的 ZIP，但没有足够依据推荐其中一版。

| 评估方式 | 怎样解读建议 |
| --- | --- |
| 仅试用 `trial` 或[组件对照](contrasts.md) | 记录 `no_selection`，由你检查实际交付和两版差异。 |
| 指定要求 `specified` | 建议只适用于已核对的指定要求。 |
| 修复 `repair` | 在指定故障上核实起始版失败、候选版通过。若要说明保留了其他能力，需另有相应对照。 |
| 独立验收 `independent` | 查看[评测计划](process.md#read-the-case-plans)中对用户承诺的工作是否完成、各项要求是否独立核实。只测候选版能判断该版本是否达标。若用户要求优于原版，须另有对应的配对证据。组件使用情况单独记录。 |

验收 Agent 在终审时明确提出使用建议或说明不推荐的原因。程序核对证据和版本是否匹配。没有建议、主动不推荐和建议已过期都可能显示 `no_selection`。可在 `assessment.recommendation` 中区分这几种情况。项目的实际选用记录和 ZIP 的下载状态各自独立。

同一评分版本对相同材料给出矛盾判定时，相关对照不能支持采用。同一输入的复测结果与初测不符也可能影响建议。撤销错误判据后，先核对仍有效且未泄露的独立证据，只补测缺少依据的要求。重装通过或事后模拟反例不增加独立样本数。详见[验收依据](evidence.md)。

## 单独检查组件并安排重装复验

提交、试用候选或用 `list_candidates` 查看指定候选时，`deliveryChecks.entries` 给出可单独核查的 `candidate`、`component`、`path`。`required` 表示交付核验需要该入口的输出结果，`registered` 表示已登记复验。普通 Skill 中的辅助脚本可按需单独检查。能直接复用公开文件题时，Agent 只需指定案例和参数，无需另写测试。

主 Agent 可以在 `finish` 前用 `bind_delivery_probe` 试验已保存候选的 Python、Node.js 脚本或便携 MCP 入口。组件在空白项目中独立运行，无法访问原业务服务。报告区分公开案例（`source: public`）、Agent 自拟单测（`agent`）和用户补验（`operator`）。这些检查只能证明入口在所给输入上的行为，不会增加独立验收样本，也不能证明脚本在原任务中被使用。

**复用公开案例**。下例要求候选 2 包含指定脚本，公开案例 1 提供 `in.txt` 并要求交付 `out.txt`。

```json
{
  "candidate": 2,
  "component": "convert-file",
  "path": "scripts/main.py",
  "example": 1,
  "argv": ["in.txt", "out.txt"]
}
```

- 候选和公开试用都从 1 编号。支持本轮用户提供的公开文件题（`source: user`）、主 Agent 直接构造或委托生成的开发试验（`source: agent`）以及同伴复核构造的开发试验（`source: reviewer`），交付时按稳定的案例标识 `caseId` 与内容摘要匹配（不依赖数组顺序）。`user_only` 核验材料、历史回归、其他候选的答卷和调试产物都不能作为参考。通过 `example` 引用案例时，Agent 不能改写案例、预期、判据和脚本。
- `argv` 可省略。只用案例文件路径或组件说明、入口源码中已有的简单字面参数，不能包含解释器、脚本名、空白或 Shell 表达式。同一候选的同一入口再次登记会替换前一次安排。`probe_candidate_script` 的调试试跑不会自动登记。
- 所有交付文件都需要已锁定的内容判据。服务沿用文件任务的比较规则及已验证的确定性文件判项，支持有明确文件路径的 Python 评分脚本。只有文件名、仅部分文件有判据、文件内容需要模型判断、评分有争议或未完成时均不能登记。脚本探针只核对文件，正文要求由任务复跑核对。

**从混合任务选取输入**。若案例涉及浏览器、交互服务或任务环境，必须显式说明脚本需要哪些数据。在上例加上 `"getFiles": {"data.json": "/data"}`，即可把同一次公开试用中本地服务实际返回的 GET 响应作为 `data.json` 提供给脚本。若脚本需要该文件名，请相应调整 `argv`。可用 `executionId` 指定已完成的公开执行，省略时优先使用本候选的试用记录。仅需要原有文件时用 `"getFiles": {}`。程序核对执行编号、输入和答卷摘要，拒绝未访问、成功读取多次、非公开或覆盖既有文件的内容。不会重发请求、执行写操作或复制网页和登录信息。报告的 `executionId` 标明所依据的执行记录。

**自拟单测**。如果业务任务没有能单独核对的文件输出，可用 `fixture` 代替 `example` 和 `getFiles`，用独立构造的小样例检查组件。下例只适用于将输入转为大写的脚本。

```json
{
  "candidate": 2,
  "component": "convert-file",
  "path": "scripts/main.py",
  "argv": ["in.txt", "out.txt"],
  "fixture": { "inputs": { "in.txt": "aB" }, "outputs": { "out.txt": "AB" } },
  "mode": "test_and_bind"
}
```

脚本的 `fixture` 也可指定文件 `evaluators` 和 `encodings`。检查 MCP 时改用 `{"tool":"convert","arguments":{"text":"aB"},"expectedText":"AB"}`，保留组件名和入口路径，省略 `argv`。仅使用可公开的合成数据，不得转录私有材料、凭据或历史答案。

- `mode: test` 仅试跑。`test_and_bind` 在试跑通过后才登记。混合任务与自拟单测默认先试跑。纯文件公开案例默认 `bind`，即只安排重装时执行。
- 交付时服务核对本轮运行、底座、选定候选、整组组件摘要、入口、参数和样例。公开案例还核对评分版本。版本变动后须重新登记，未纳入最终公开案例集的材料不会复用。每次重装都重新执行组件检查，即使业务任务可以复用先前结果。
- 真实底座通过本机模拟接口运行脚本。脚本只收到公开输入、交付路径及登记的参数，MCP 只收到工具调用。预期和评分程序由服务端单独保管。登记记录、案例、参数及产物不随 ZIP 发布。报告中 `entries[].probeSha256` 标识本次绑定，逐项结果见 `tool`。交付时观察到调用失败、文件缺失、多交或内容不符会阻止发布。

### 为已交付的 ZIP 追加检查

缺少绑定或仍有入口未核实时，可在服务运行期间提交一份[公开检查样例文件](#在空白项目独立复验)。从原始轻量 ZIP 计算摘要后，在仓库根目录执行以下命令。

```sh
SHA=$(sha256sum plugin.zip | cut -d' ' -f1)
node customization/src/deploy.ts verify-run "$RUN" --sha256 "$SHA" --probes probes.json --json
```

该命令调用 `POST /api/customization/runs/:id/delivery-checks`，提交 `archiveSha256` 和 `probes` 数组。服务从本地记录读取 ZIP，拒绝摘要不符的请求。它在空白项目重新安装、核对权限、检查所选入口并卸载，不重放原业务环境或联系线上模型。补验任务登记在统一活动操作表（`GET /api/customization/operations`）中，客户端断开连接不会取消进行中的补验；如需显式终止，调用 `POST /api/customization/operations/:operationId/cancel`。仅当本次指定入口及相关检查均通过时，命令才以零退出。单项失败会保留在记录中，无法核实的情况标为 `uncertain`。

每次补验在运行详情的 `delivery.supplements` 和下载报告的 `supplements` 中按时间追加。原始历史交付报告与 ZIP 字节保持不可变；若补验证明安装、权限或必需入口失败，服务会写入 `delivery.supplementRestriction`，立即限制该包可用性声明与推荐，并阻止新的导出、选用、试用和工作台启动。报告仅保存检查摘要，若要复现，请自行保管样例文件。

## 如何判断交付检查结果

每次安装检查开始时，`delivery.eligibleTrials` 记录可供业务复测的公开案例数。当 `eligibleTrials === 0` 时，系统仍完整执行安装、终端、权限、必查入口和卸载检查，在交付报告中将 `report.task` 标为 `uncertain`（并注明未执行公开业务复测，`skipped: "no_passing_public_case"`）；只要全部必需技术安装检查均通过，不会仅因无公开案例可复测而撤回已成立的独立证据或有效意见。已经复测但无法判分的情况单独说明，均不能宣称业务复测通过。

运行记录的 `delivery` 保存各步结果。`delivery.status` 为 `ready` 表示构建、安装、终端、权限、公开任务复测、卸载及必查入口均通过。没有可复跑的公开任务、复测结果不满足要求或检查不完整时，查看 `unverified` 下各项记录。`report.unresolvedBindings` 表示未能执行的登记项数。是否允许本人下载以当前 `downloadUrl`、必要技术检查和授权为准。完整适用限制在 JSON 交付报告中。超过响应头容量的限制会在 `X-HarnessGrad-Scope` 中标明总数和查阅方式。

例如，一个 Skill 附带可选的计算脚本。重装后两项公开任务都通过，安装和其他必查项也通过，交付状态可以为 `ready`。若脚本未单独核对输出，报告中该入口仍为 `uncertain`。实际调用情况另见 `replay`。

1. **安装 `install`**。服务逐项核对最终 ZIP 的路径和字节，用包内文件还原一个空白项目。新启动的离线原生进程核对版本、项目组件列表和每个入口路径。随后再从磁盘读取组件，核对文件、摘要与依赖。文件多出、丢失、被替换或变成符号链接都会使检查失败。
2. **终端、权限和工具 `report`**。核对隔离边界，执行已登记的脚本和 MCP 入口检查。逐个检查入口是否实际调用成功、回收文件清单是否完整、全部产物是否符合要求。
3. **任务复跑 `smoke`**。用还原的组件按原评分方案复测公开任务，业务失败或无法判定会限制推荐。没有可复跑任务时标为 `uncertain`。复跑只检查重装后的候选，不增加两版对照的重复观测次数。
4. **卸载 `remove`**。服务移除本次安装的目录，核对空白项目的原始目录结构，再启动独立的离线进程确认无项目组件残留。即使任务复跑失败，也会尝试卸载。取消时清理临时项目，未完成的检查不计为通过。此步骤只覆盖空白项目，已有项目的同名备份仍需自行恢复。

Pi 通过离线 RPC 核对项目技能清单及路径，服务另行核对 `AGENTS.md` 的内容。OpenCode 和 DeepSeek Harness 在隔离会话中使用本机模拟接口，检查项目指令是否进入上下文，并逐个调用原生技能读取工具核对目录。DeepSeek Harness 的安装与终端探针固定使用本地 Chat Completions 协议。实际任务复跑沿用所选答题协议。安装与卸载检查不请求真实模型。任务复跑会使用配置的答题模型，可能执行 Python 或 Node.js 脚本。

包含 MCP 时，服务端的安装检查还会核对 ZIP 中的原生配置，将原始字节只读挂载到[对应的项目路径](#安装本地-mcp-服务)。**这一步会启动本地服务并检查工具注册**。Codex 在临时会话中查询服务状态，Pi 用 `pi mcp list --json` 检查项目服务和工具，OpenCode 和 DeepSeek Harness 从发给本机模拟接口的工具列表中核对每个服务。安装检查不会调用 MCP 业务工具。任务复跑可能调用这些工具，请另行核对[调用记录](scripts.md#reading-the-evidence)和任务结果。

交付清单只收录评估汇总。服务不会把私有验收任务、回答、修改说明、用户上传文件或下载的研究原件自动加入 ZIP。组件正文和随附文件会按原样交付，分享前请检查其中是否含有敏感内容。

## 交付失败后继续

交付核验结束后，服务依据已锁定的受测对象、已有意见和实际交付记录直接结案，不再增加固定总结 LLM 回合或自动返修循环。每次重装复测的执行回执会通过 `delivery.trialLinks` 关联回原开发执行记录（并标明是否复用自早先重装尝试 `reusedFromAttempt`）。

安装、卸载或执行中断时，可在运行支持恢复的情况下选择「重试交付」或用 `resume` 继续原运行。已保存的验收结果和执行配置可复用时，服务在空白目录重新安装和卸载。仅卸载失败时，相同包中已通过的公开复测可以直接复用。上次已封存完整答卷但来不及评分时，可以接着判分。

公开案例在试用时通过，重装后得到失败判定时，服务撤回相应的采纳建议并记录反证。可在 `delivery.counterevidence`、`delivery.trials` 与 `delivery.history` 查看结果和来源。技术检查完备且有权带走时，仍可下载该包用于修复。要改进该版本，可发起续作。

固定版本复用和组件对照从提交时即锁定对象，不触发改版。

服务会先检查历次未完成的重装试用。若上次派发仍未确认结束，或已发起业务写入但没有答卷和明确的拒绝记录，服务会暂停。复测列表缺行时，服务可按交付轮次、样本序号、包、环境和检查版本找回已有的封存答卷。

即使答卷已封存或包已改变，服务也会在再次派发前检查同一任务的写入记录。[受管网页](web-component.md)按站点与账号核对重置和授权。自定义组件登记过写入、未登记拒绝时，原任务不能自动重发。请先核对业务回执并准备隔离数据。允许重试时，重装答错或缺少匹配依据的案例需要重新试用，可能再次计费。

服务核对安装内容、依赖声明、底座和模型环境、公开输入及评分版本，再用执行回执核对答卷摘要。只调整交付建议和汇总数字不会改变安装内容。环境记录涵盖底座版本与路径、模型配置和运行平台，不能证明同一路径下的程序或远端模型从未被替换。缺少核验复用所需的证据时，服务会重新检查。

- `delivery.assessment` 保存重装前的评测汇总。当前建议由服务根据交付检查和有效反证单独呈现。
- `delivery.counterevidence` 记录重装后实际答错的公开任务，按从 1 开始的 `attempt` 和 `sample` 查找交付轮次和具体案例。此时 `adopt` 或 `alternatives` 会调整为 `no_selection`。重试通过后仍保留这条反例，查看最终建议时请一并核对。
- `delivery.history` 按时间保存之前的安装、复测和卸载检查。当前结果在 `delivery` 顶层。历史中的 `trials` 保留实际复测记录，`reused` 用从 1 开始的案例序号和检查轮次指向复用依据。未完成的步骤可能没有状态，不能按通过计。
- 如果已写出声明的文件，但模型断流或异常退出，服务会尽可能把通过安全检查的文件保存在该次执行回执的 `unconfirmed` 中，供诊断使用。未确认文件不参与评分。若隔离进程已被终止、文件不安全或未收到文件清单，可能无法收回文件。

## 交付包完整性

服务在同一笔 SQLite 事务中保存最终运行记录、已核验的 ZIP 字节和 SHA-256 摘要。下载、选用和从运行导入插件时会重新核对。若文件缺失或摘要不符，请核对[离线备份](backup.md)，历史的 `ready` 状态只说明发布时通过了检查。

摘要与归档存放在同一数据库，无法防止有权同时改写两者的人篡改记录。
