# 项目组件交付与检查

已交付的 Codex、Pi、OpenCode 和 DeepSeek Harness 项目均可在 Console [打开独立工作台](workbench.md)，无须手动解压或修改个人底座配置。也可在交付页选择[模拟业务试用](tryout.md)，用自己的文件和私有模拟接口或网页完成一次任务。

轻量包可直接用于安装。打开下载包里的 `README.md` 和 `manifest.json`，核对目标环境、版本、依赖、附件和许可。可以用下方命令预检和安装。手动安装时按包内说明把完整的 `skills/<name>/` 目录复制到项目的 `.agents/skills/<name>/`，按需安装[项目指令和 MCP 配置](#哪些组件需要额外安装)。同名旧目录请事先移走并备份。重新打开目标环境，确认列表，再用自己的输入试用。手动卸载时只移除本次新增的配置和目录，恢复旧版备份并再次检查列表。

## 按部署目标选择交付形式

本人下载条件满足时，可以反复下载同一版本。Console 默认列出可用格式。展开「不可用的格式及原因」可以查看其他格式的限制。个人下载权限限制会单独显示。下载接口为 `GET /api/customization/runs/<id>/download`。未指定 `format` 时始终返回这次重装使用的原始轻量 ZIP。

| 参数 | 归档内容 | 在目标机器准备 |
| --- | --- | --- |
| `?format=lightweight` | 组件、配置、锁和准备命令 | 兼容底座、解释器和声明的依赖 |
| `?format=environment` | 原轻量 ZIP、已展开的 `project/`、运行清单、校验和、启动器及获准附带的运行文件 | 对应 Linux 架构、兼容系统库、`sh`、`sha256sum` 和指定版本的底座 |
| `?format=standalone` | 完整环境包加固定底座的运行文件和许可说明 | 相同的宿主条件，可省去另装底座这一步 |
| `?format=report` | 本人可见的署名意见（`opinions`，含私人留言）、证据与缺口（`evidenceReport`）、统一操作许可（`operationPermissions`）、成绩、业务评价、限制与重装关联（独立 JSON） | 所有已结束的 `ready` 与 `unchanged` 运行（含裸底座、无包、历史快照归档与 `publicationBlocked`）均可下载查阅 |

ZIP 内的 `manifest.json` 和 `README.md` 仅记录组件、依赖、适用环境、安装、使用与卸载等稳定事实，成绩、业务评价和建议见 JSON 报告。作者更正意见不会改变已验 ZIP 的内容和 SHA-256。所有形式均需要自行配置模型和凭据。可离线展开不代表模型可离线运行。服务不会附带个人主目录、模型密钥、任务输入、参考答案或评分脚本。下载前仍应审阅组件本身的内容和许可。

Console、CLI、HTTP、报告、试用与工作台都按 `operationPermissions` 展示和执行获准操作。自动沿用基线和用户指定基线分别核对 `useAsBaselineAuto` 和 `useAsBaselineExplicit`。
- 下载 ZIP 时核对 `selfDownload`（以及项目/公开发布时的 `shareProject`、`releasePublic`）与必需安装条件，并在响应头返回 `X-HarnessGrad-SHA256`、`X-HarnessGrad-Delivery-Format`、`X-HarnessGrad-View-Source`、`X-HarnessGrad-View-Seq`、`X-HarnessGrad-Auth-Generation` 和 `X-HarnessGrad-Scope`（当前适用范围、操作许可摘要、署名意见与已知限制）。Console 代理（`console/customization/proxy.py`）透传全部上述响应头，CLI 与 Console 前端在正式保存文件前均流式/字节核对 `X-HarnessGrad-SHA256`（含动态组包的完整环境包、完整独立包及 JSON 报告）。
- `?format=report`（`reportDownload`）属于只读交付报告，适用于全部已结束的 `ready` 和 `unchanged` 运行（包括裸底座、无交付包、已执行 `block_publication` 或来自历史快照归档的运行），透明呈现当前操作许可、署名意见与限制。
- `block_publication`（`publicationBlocked`）阻止 ZIP 导出（`selfDownload`）与项目/公开发布（`shareProject`、`releasePublic`），但不阻止本机隔离试用或工作台（`isolatedUse`）、项目本机选用（`selectForProject`）以及只读交付报告（`reportDownload`）。
- 许可待核实的外部组件可在授权范围内隔离试用。正式选用、个人下载、项目共享或公开发布时分别核实[该版本的许可依据](library.md#隔离试用与许可证)。明确标为 `trialOnly: true` 的来源仍限隔离试用。试用后弃用不影响其他方案。
- 本人下载时，服务核对包摘要、安装、卸载以及实际适用的终端、权限和入口检查。纯静态组件无需验证无关的终端能力。缺少必需入口的调用记录时，若符合取回条件，仍可下载核对。
- 本人项目选用时，若许可、包身份、安装、加载、移除、运行环境和权限均符合要求，仅缺装后成功调用证据或随包脚本用途未说明，可以在核对缺口后确认选用，也可先从原委托[重新交付](#重新交付)。已确认的必需入口失败和未完成的必要检查仍会阻止选用。无关的可选入口失败会在确认时列出。保留原版时检查实际选用的原包，裸底座无需交付包。
- 调用成功只证明入口在该条件下能运行。扩大分享还需核对用法、必需入口的实际调用和独立输出、接收范围与第三方许可。本人确认选用不改变这些条件。

对于项目组件，完整包目前支持指令、资料、模板及只依赖已授权 Node.js 和内置模块的脚本。项目组件若依赖 Python 解释器和标准库、第三方包、MCP、外部服务、未封存的命令或待复核依赖，会阻止完整包导出。服务不会将请求静默改成其他形式。各 ZIP 在响应头 `X-HarnessGrad-SHA256` 中给出自身摘要，完整包内的 `environment.json` 另列轻量 ZIP 摘要。扩展包的响应头 `X-HarnessGrad-Scope` 用 `lightweightSha256` 标明来源轻量包，用 `verification: "integrity-only"` 表示新增内容只核过完整性。轻量包的安装记录与意见不能证明扩展包的启动器或目标机可用。CLI 和 Console 保存前核对返回格式和文件摘要，扩展包还要有可核对的来源与验证范围。

管理员登记的[任务运行时及依赖](runtime-component.md#环境包和独立包)单独管理。轻量包在 `taskEnvironments[].runtimes` 中保存公开锁。安装和独立复验轻量包只需插件本身的运行条件。复现原业务试验时再准备对应任务环境。环境包与独立包按 `runtime:<id>` 的运行时锁摘要和授权附带工具文件，Node 工具还需解释器授权，Python 工具需目标机提供相同摘要的系统解释器。其他任务环境组件需要另行部署，存在这类组件时不能生成独立包。

公开任务声明的环境即使没有通过复测的案例，也要列入交付清单。若包内缺少公开环境或环境摘要不符，仍可下载原始轻量包，但不能据此导出环境包或独立包。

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

在可信的 HarnessGrad 仓库中，使用 [已准备的本地答题底座](README.md) 和对应版本的隔离工具执行以下命令。它会在临时项目中执行底座及包内服务，请先审阅来源。复验不修改已有项目，不调用线上模型。它与服务交付和交付重试共用 `deploy.ts install`、`check-installed` 和 `remove` 的安装器。手动复制、合并配置和个人终端的使用效果需要在实际项目中另行确认。

```sh
node customization/src/deploy.ts verify plugin.zip --json
node customization/src/deploy.ts verify plugin.zip --probes probes.json --json
node customization/src/deploy.ts verify project-environment.zip --format environment --json
node customization/src/deploy.ts verify project-standalone.zip --format standalone --json
```

完整包复验需要目标机另有同版本的可信底座。程序先用可信文件重建归档，逐字节核对完整包，再从内嵌的 `lightweight.zip` 安装项目，使用本机底座检查加载与卸载。它不会运行下载的启动器或原生二进制文件。报告绑定所传完整包的摘要。用户终端实际加载的个人配置、模型与授权仍需在部署后确认。

独立复验沿用 `HG_CUSTOMIZATION_TIMEOUT_SECONDS` 设置的整体时限。MCP 探针沿用隔离分析的内存、单次时限和输出配置（`HG_CUSTOMIZATION_ANALYSIS_MEMORY_MIB`、`HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS`、`HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES`）。未设置时限时，不另外设置计时器。验证可能长时间运行的组件时，请按目标机器的资源预算配置时限。

便携 MCP 探针在启动 Bubblewrap 前设置 `prlimit --nproc=2048`。Linux 按实际用户 ID 合计线程数，同一用户的其他并行任务也可能影响探针。若入口的 `permissions` 提示资源暂不可用，请检查该用户的进程与线程总数和系统限制，减少同时运行的任务后重新复验。此提示本身无法确认具体是哪项限制。隔离检查失败时不执行该入口的工具探针。

`--probes` 接收独立的公开测试向量，每个已登记入口最多一项。为所有必需入口准备样例，按需加测可选脚本。脚本输出沿用[文件任务](file-tasks.md)的核对规则。CSV 按行列和字段核对，JSON 按结构核对，可用 `evaluators` 覆盖默认规则，二进制文件还需提供 `encodings`。验收端保留预期输出和判定方式，报告只记录探针的 SHA-256 摘要和核对结果。`argv` 可省略，按数组逐项传递公开参数，各项可包含空格。各底座的本地 MCP 均可用便携 stdio 命令初始化、查找和调用指定工具，逐字核对一条文本结果。请在 `tool` 中填写服务对外提供的原始工具名，例如 `run`，省略底座添加的前缀。下面示例需根据自己的组件名、入口和工具参数调整。

```json
[
  {
    "component": "convert-file",
    "entry": "scripts/main.py",
    "argv": ["in.txt", "out.txt"],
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

只需确认脚本能否成功调用时，例如脚本只向终端打印结果，可将 `outputs` 明确写成 `{}`。没有输入文件时，`inputs` 也填 `{}`。下例适用于无需参数的脚本。

```json
[
  { "component": "show-version", "entry": "scripts/version.py", "inputs": {}, "outputs": {} }
]
```

脚本只核实调用时不比对终端文字或文件内容。MCP 可省略 `expectedText` 以仅核实调用。两者都不能证明输出正确，也不会改变服务端的选用许可。

`verify` 对整包验装。请用 `--probes` 为声明的必需入口逐一提供样例，包括共享工具、MCP 和本版必需的普通 Skill 脚本。缺少其中任何一项时，安装本身可能通过，整包仍会返回 `ok: false` 和非零退出码。辅助脚本可以省略。本地复验只生成本地结果。

普通 Skill 的必需入口清单 `requiredEntries` 随候选版本和 ZIP 固定，按组件名列出脚本路径，例如 `{"convert":["scripts/main.py"],"guide":[]}`。空数组 `[]` 表示该用法无需调用此组件的脚本，已声明的工具和 MCP 入口仍然必需。未声明用途且有脚本的普通 Skill 会列入 `report.usageUnknown`。这时只能确认已检查的部分，不能据此断定整包仅含静态说明。

- `build`、`install`、`remove` 分别记录归档、空白项目中的安装识别和卸载核对。`target` 列出底座和版本、平台与架构，适用时附底座、Node.js 和依赖的摘要。`archiveSha256` 对应本次传入的 ZIP。完整包从用户机器删除的动作需要自行完成。
- `terminal` 和 `permissions` 记录实际适用的运行条件。纯静态组件无需终端验证。随包脚本、运行时和能归因到组件的调用可能需要终端检查。服务用真实 CLI 和本机模拟接口核对文件访问和网络隔离。MCP 入口另查其进程隔离。与交付包无关的检查可标为 `not-applicable`。轻量包不会把受管终端的隔离策略带到用户机器。
- `entries` 列出必需入口，以及 Skill 正文指明、显式选择复验或复测时确实调用的脚本。`attachments` 列出其余随附脚本。文件位于 `scripts/` 目录本身不代表它能作为命令单独使用。可显式指定普通 Skill 的 `scripts/` 下的脚本，不能借此调用共享工具或 MCP 的内部文件。
- `entries[].permissions` 记录脚本共用的终端权限或 MCP 服务的隔离检查。即使这一项通过，入口也可能从未运行。查看 `entries[].invocation` 可确认实际调用。证据可来自独立检查，也可来自有完整执行回执、能归因到该安装版和入口的装后业务实测。
- `entries[].replay` 统计公开任务复测时，该入口能归因的成功、失败和结果不明的调用次数。三项均为 0 表示未确认调用。读取 Skill、执行未标明入口的 Python 命令、其他阶段的试用都不计入。MCP 按服务入口汇总。重试复用已有复测记录时，同一条调用只计一次，来源见 `delivery.reused`。独立复验命令没有业务复测记录。
- `entries[].tool` 记录独立输出检查结果，`tools` 汇总各项工具核查。调用成功但输出不符时，`invocation` 为 `pass`、`tool` 为 `fail`。登记了仅核实调用的样例并成功调用时，`tool` 为 `not-applicable`。没有独立检查时，输出仍可能为 `uncertain`。
- `replay.unrecovered` 统计同次作答中失败后未观察到该入口再次成功的情况。即使另一次调用成功，原失败也保留在业务记录中。已有可靠证据表明入口可调用时，一次业务调用失败不会单独阻止选用。必需入口调用明确失败、权限检查未通过或登记的必要输出检查尚未完成时，仍须补齐对应条件。
- `task` 仅涵盖交付流程中允许复测的公开任务。独立命令没有业务委托，标为 `not-applicable`。报告不会代替用户选择。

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

`manifest.json` 中的 `dependencyLock` 记录组件用到的解释器、入口和依赖。只用 Node.js 的组件核对 Node.js 版本和可执行文件摘要，无需系统 Python。Python 组件使用系统 `/usr/bin/python3`，主次版本须与受测版本相同，并满足组件声明的版本范围。使用第三方包时还需匹配受测平台。混合组件同时检查两者。兼容性检查通过后，仍需在目标机器上试用才能确认任务表现。

第三方 Python 包按锁重建。随包 `README.md` 列出各组件所需的版本和来源。重建时请在可信的 `PATH` 中提供 `uv`。安装器核对依赖文件的路径、内容、所有者执行位及各发行包的元数据，无法匹配时停止安装，不自动更换版本。

- 默认离线。可用已核实的本机缓存或将 `HG_CUSTOMIZATION_WHEELHOUSE` 设为本地 wheel 目录的绝对路径，备齐直接和间接依赖。该目录也可用于恢复匹配的 PyPI 依赖。设置此目录后，即使允许下载也只使用本地资源。
- 仅当依赖锁的来源是 PyPI 且本地文件不足时，才需要考虑在线下载。确认允许向 `pypi.org` 和 `files.pythonhosted.org` 发送依赖查询和下载请求后，在本次 `install` 或 `verify` 命令中加 `--allow-package-download` 即可。无需配置定制服务。来自本地目录的依赖只能离线恢复。
- `check` 始终离线。本机缺少所需缓存和 wheel 时，预检无法确认运行条件。

用 `--json` 读取路径、错误和提醒。退出码 0 表示未发现阻断项，1 表示需要处理。预检沿用 `HG_CUSTOMIZATION_IMPORT_BYTES`，默认 1 MiB，检查 ZIP 和展开后的总大小。较大的可信包可显式调高该值。旧包如缺少组件摘要，请重新导出再检查。

**自动安装仅适用于 Linux 上没有冲突的项目**。确认来源可信、许可证允许使用，并审阅脚本和项目指令。关闭目标项目的会话，避免与其他写入并发，再执行安装。

```sh
node customization/src/deploy.ts install "$archive" "$project"
```

如需按锁从 PyPI 获取缺少的包，可改用以下命令。

```sh
node customization/src/deploy.ts install "$archive" "$project" --allow-package-download
```

命令会重复预检。它只新建组件、必要的原生配置和项目私有依赖，拒绝合并旧目录、覆盖配置或沿符号链接写入。安装本地 MCP 时会创建[对应底座的项目配置](#安装本地-mcp-服务)。启动已授权的项目可能自动运行其中的服务。安装后请保留原 ZIP 和 `.agents/.harnessgrad-<摘要>.json` 回执。

自动安装对 Skill 的 `scripts/` 子树中首行指定 `#!/usr/bin/python3`、`#!/bin/python3` 或 `#!/usr/bin/env python3` 的 `.py` 文件授予所有者读取与执行权限（`0500`）。同一目录下的 `.mjs` 和 `.cjs` 文件首行指定 `#!/usr/bin/node`、`#!/bin/node` 或 `#!/usr/bin/env node` 时同样处理。解释器行使用 LF 换行且不附加选项。其余文本组件文件和安装回执以 `0600` 创建，二进制数据文件以 `0400` 创建。自动安装不会照搬 ZIP 的权限位。手动解压或复制的文件可能缺少执行位。

**同组件内的模块导入。** 自动安装会在包含多个 Python 文件的普通组件的源码目录下预留空的只读 `__pycache__` 目录。以普通用户运行脚本、导入同组件模块时，Python 不会在安装目录中写入字节码。这里如有新增文件，核验和移除会提示检查，程序不按扩展名猜测哪些文件可以删除。

**启动含 Python 脚本的项目。** 标准库脚本和使用第三方包的脚本共用项目启动器。MCP 服务单独启动。安装器在 `.agents/.hgpy-<ZIP 摘要>/` 下生成项目私有运行目录，按组件保留锁定的依赖文件及清单。依赖文件只保留所有者读取权限和原有的所有者执行权限，供组件按路径调用自带的辅助程序。无需全局安装，也无需保持定制服务运行。在项目根目录执行安装命令打印的「项目启动方式」。使用 `--json` 时也可从核对结果的 `launcher` 字段取出启动器路径。以下示例适用于含 Python 脚本的 Codex 交付包。

```sh
result=$(node customization/src/deploy.ts check-installed "$archive" "$project" --json) &&
launcher=$(printf '%s' "$result" | node -p 'JSON.parse(require("fs").readFileSync(0)).launcher || ""') &&
test -n "$launcher" && (cd "$project" && "./$launcher" codex)
```

启动器只为该会话调整 `PATH`。底座终端用 `python3 .agents/skills/<组件名>/scripts/<脚本名>.py` 直接运行脚本时，项目解释器入口使用本机系统 Python 和对应组件的锁定依赖，不写入字节码缓存。试答和安装后的脚本使用相同的依赖选择方式。启动器不会处理 `.pth` 文件，也不会把 wheel 自带的命令加入 `PATH`。支持常用的解释器选项，包括 `-u`、`-B`、`-O`、`-W` 和 `-X`，例如 `python3 -u .agents/skills/<组件名>/scripts/<脚本名>.py`。脚本路径之后的参数原样传递。普通 Python 命令仍按原来的 `PATH` 选择解释器。绝对解释器路径、固定解释器的脚本首行、`python3 -m`、主动重设 `PATH` 的终端不在此保证范围。不同组件可以加载不同版本的包，同一项目下的内容对项目用户可见。

服务试用和[工作台](workbench.md)从交付 ZIP 准备各自的受管项目。重新打开工作台时核对安装回执和已装文件，保留会话工作文件。重装后的脚本检查与业务复测使用安装好的项目文件，通过上述启动器加载普通组件的 Python 脚本。独立的 `verify` 命令用本机模拟接口让底座执行指定脚本样例，不核实个人环境中的启动配置或日常模型是否会自主选择该工具。

### 核对现有安装与卸载

在恢复备份、切换工作环境或重新进入已有项目时，可用原始 ZIP 静态核对自动安装结果。

```sh
node customization/src/deploy.ts check-installed "$archive" "$project"
```

`check-installed` 核对安装回执、组件目录和内容、需直接运行的脚本权限、已知同名遮蔽文件、所需命令和依赖。检查只读，不运行用户项目中的脚本，也不能证明个人 CLI 实际加载了哪些组件。组件脚本缺少执行位时，可用 `python3` 或 `node` 调用，或审阅后只恢复该脚本的所有者执行权限。项目启动器及其 `bin/python3` 需要所有者执行权限。依赖文件的执行权限须与锁定版本一致。发现文件被修改、目录多出文件或配置发生冲突时，请先备份并核对差异。手动复制的组件没有安装回执，需要自行核对。

安装或卸载后请重新启动目标底座并新建会话，确认显示的技能名称和来源。旧对话可能仍有之前的指令、工具输出和文件引用。Console 中的工作台使用[独立项目](workbench.md)，不会自动沿用个人 CLI 的对话与文件。

要卸载，关闭会话并执行以下命令。

```sh
node customization/src/deploy.ts remove "$archive" "$project"
```

核对和卸载使用同一 ZIP 的回执、组件内容与项目私有依赖文件，无需再次访问包源或下载缓存。文件有改动、目录内多了文件或缺少回执时，请手动检查并保留自己的修改。卸载只删除本包添加的文件和本次创建的空目录。安装与移除涉及多个文件，强制中断后请核对磁盘状态。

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

**DeepSeek Harness 需要在每次启动时显式加载补丁。** 自动安装和手动安装都适用。请在目标项目根目录执行以下命令，替换任务内容。如果安装器打印了项目启动器路径，在下列命令前加上该路径。该命令会使用你配置的模型，可能产生费用。只需离线验装时，使用上文的 `deploy.ts verify`。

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
| `dependencyLock` | 需要脚本运行条件时记录解释器、组件入口及依赖文件摘要。含第三方 Python 包时，按组件核对包版本和相应的锁定来源 |
| `origin`、`derivedFrom`、`history` | 原始目录条目、派生来源及历史组件的名称和摘要。来源可包含版本、作者、许可、上游标识、HTTPS 链接或仓库相对路径 |

[组件摘要](../../customization/src/components.ts)覆盖名称、正文、附件路径和字节、类型、入口、依赖及运行环境。修改随附许可文件也会改变摘要。目录重新发布时，作者、来源链接等元数据可能改变，因此摘要不参与验证发布者身份。来源链接不会被交付过程访问。请自行确认作者、授权和再分发条件。

单独导出的库组件可声明外部依赖。请先补齐必需依赖，核对摘要再安装。单组件导出包未经整组重装和任务检查。单独下载 MCP 时，未选择底座则沿用组件的 `runtime.harness` 限制，无限制时默认生成 Codex 配置。选择底座不会改变组件本身的运行要求或摘要。

## 如何决定是否采用

先看 `selectedAttempt`、`baselineId` 和报告中的 `archiveSha256`，确认本次实际检查的版本。交付候选版时，即使有人建议保留起始版，ZIP 仍装的是候选版。只核对已有版本或裸底座时，无需为它另做交付包。

打开交付报告的 `opinions`，按 `author`、`purpose` 和 `target` 区分主 Agent 的建议、验收 Agent 的独立复核和用户意见。`decision` 只属于提出建议的那条意见。验收 Agent 可以按用途列出 `action`、`condition` 和引用，说明哪些场景可用、哪些还应核实。没有建议时，直接查看答卷和试验记录。

沿意见引用查看原卷、实际判据和后来发生的变化。`counterexamples` 列出相关反例，需核对同题关系和条件差异。另查 `evidenceReport.items` 和 `evidenceReport.gaps` 中的指定检查与缺口。一次答对、未测到反例或通过验装都不能证明新任务上的表现。

| 你想确认的事情 | 要查看的证据 |
| --- | --- |
| 指定任务是否完成 | 逐项查看所需输入、输出和次数，区分失败、仅观察和缺测。 |
| 已知故障是否修复 | 核对同一故障在起始版和候选版的复现与复测记录，并查看原有行为的保持情况。 |
| 是否值得换版 | 查看相同条件下的配对结果、退步和成本。只测候选版不能证明优于起始版。 |
| 是否适合更多日常任务 | 核对未参与改版或选版的新输入及适用范围，区分首答与同题复答。 |

选用前检查 `selectionReview` 中的目标、当前项目版本和限制，按 `operationPermissions.selectForProject` 的结果操作。`technical.entries` 列出必需入口的调用和输出、其他入口的失败，以及用法未说明的组件已有的入口记录。`technical.usageUnknown` 列出尚未说明脚本用途的组件。确认选用改变后续适用委托的默认对照，不改写验证结果，也不会下载安装。续作快照的 `baselineLimitations` 列出对应起始版的交付限制。详见[验收依据](evidence.md)。

## 单独检查组件并安排重装复验

主 Agent 在定版前可用 `list_candidates` 查看 `deliveryChecks.entries`。各入口有 `candidate`、`component`、`path` 和是否必需的 `required`。`registered` 表示已登记检查。必需入口的 `missingPlan` 分别提示尚未安排的调用（`invocation`）和独立输出检查（`output`）。技术检查或可归因到安装版的实际业务调用都可提供调用依据。可选脚本试跑或登记后仍为可选。

主 Agent 可以在 `finish` 前用 `bind_delivery_probe` 试验已保存候选的 Python、Node.js 脚本或便携 MCP 入口。组件在空白项目中独立运行。可用公开文件案例（`source: public`）或自拟小样例（`agent`）。这类检查只证明入口在给定输入上的表现，不能证明答题底座在原任务中使用过该入口。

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

- 候选和公开试用都从 1 编号。支持本轮用户提供的公开文件题（`source: user`）、主 Agent 直接构造或委托生成的开发试验（`source: agent`）以及同伴复核构造的开发试验（`source: reviewer`），交付时按稳定的案例标识 `caseId` 与内容摘要匹配（不依赖数组顺序）。历史回归、其他候选的答卷和调试产物都不能作为参考。通过 `example` 引用案例时，Agent 不能改写案例、预期、判据和脚本。
- `argv` 可省略。可按脚本约定传选项、数值、含空格的文本及案例声明过的输入输出路径，如 `["--limit", "12", "--title", "五月 汇总"]`。值无需出现在源码中。省略解释器与脚本名，禁止凭据、路径穿越和 Shell 表达式。同一候选的同一入口再次登记会替换前一次安排。`probe_script` 的调试试跑不会自动登记。
- 每个目标文件都要有已锁定的内置文件判据，支持文本、字节、CSV 和 JSON 比较。判据缺失、仍有争议或未经验证时不能直接登记。验装沿用原题的收件方式。开放收件允许多交其他普通文件，找不到对应路径但收到了其他文件时，目标标为未核实。固定清单要求文件逐项匹配。两种方式都要核对目标文件内容。
- 案例使用 Python 评分脚本（即使声明了文件路径）、需要模型评分（包括仅评分答复）或联合核对答复与文件时，请用下文的 `fixture` 单独提供输入和预期输出。Python 插件仍可照常调用。完整任务保留原有评分方式，需要核实装后业务表现时按授权单独实测。

若公开案例还包含浏览器、服务或任务环境，独立检查只能复用其中的文件。入口需要服务响应等其他数据时，请用合成样例。完整操作流程另行安排装后业务实测。

**自拟单测**。使用 `fixture` 代替 `example`。下例只适用于将输入转为大写的脚本。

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

脚本的 `fixture` 也可指定文件 `evaluators` 和 `encodings`。检查 MCP 时改用 `{"tool":"convert","arguments":{"text":"aB"},"expectedText":"AB"}`，保留组件名和入口路径，省略 `argv`。只核实调用时，脚本可传 `"outputs": {}`，MCP 可省略 `expectedText`。仅使用可公开的合成数据，勿转录私有材料、凭据或历史答案。

- `mode: test` 仅试跑。`test_and_bind` 在试跑通过后才登记。自拟单测默认 `test_and_bind`。引用公开文件案例默认 `bind`，即只安排重装时执行。
- 交付时服务核对本轮运行、底座、选定候选、整组组件摘要、入口、参数和样例。即使候选尚未试答，服务也会在保留的公开案例中查找同一份已登记材料，重新核实来源授权和评分版本。独立验装不会为此追加业务作答或把未测案例计入成绩。无法唯一匹配、判据失效或授权已撤回时，登记检查保持未核实。每次重装都重新执行适用的组件检查。
- 真实底座通过本机模拟接口运行脚本。脚本只收到公开输入及登记的参数，MCP 只收到工具调用。预期和评分程序由服务端单独保管。登记记录、案例、参数及产物不随 ZIP 发布。报告中的 `entries[].probeSha256` 标识本次绑定，逐项结果见 `tool`。必需入口检查明确失败时会限制取回和使用。可选脚本检查失败仍会记录。

### 重新交付

如果只想自行核对，运行本地 [`verify`](#在空白项目独立复验)。结果保存在本地，不会改变服务端报告或解锁旧包。

已交付但缺少入口检查记录时，若该版本可作为对照，可在 Console 选择「继续定制并重新验装」。也可把原运行编号同时用作续作来源和对照版本，写明需要补齐的检查。交付未通过时见[交付失败后继续](#交付失败后继续)。

```sh
node customization/src/cli.ts continue "$RUN" --baseline "$RUN" \
  --goal "沿用本版获准组件。为必需入口补齐调用与输出样例，重新交付。" --follow
```

通过 HTTP 提交时，用 `parentId` 关联原委托，`baselineId` 指定获准的原包。要重新交付原版组件，主 Agent 需通过 `propose_candidate` 指定 `baseCandidate: 0` 并显式 `retain` 所需组件，为该候选安排入口检查。直接锁定 `candidate: 0` 会保留起始版。服务按本次实际交付包验装并另出报告。续作可能产生模型费用，原报告和项目选用保持不变。

## 如何判断交付检查结果

`run.stage` 为 `ready` 表示已生成交付版本。`delivery.status` 记录技术验装结果。`ready` 表示构建、安装、卸载、适用的权限和运行条件、必需入口调用及相应的登记检查已核实。`unverified` 表示仍有技术条件未核实。`report.unresolvedBindings` 列出未能执行的登记项数。仅检查调用时，输出可能标为 `not-applicable`。查看 `operationPermissions` 判断能否下载或选用。装后业务结果单列。

默认验装不调用答题模型。需要知道装好后的任务表现时，可在 Console 委托中指定研发案例及次数，或在 HTTP 请求和 CLI 的 JSON 输入中填写 `installationTrials`。例如，以下清单要求主试用作答两次，编号为 `sample-a` 的补充研发案例作答一次。

```json
[{"samples": 2}, {"caseId": "sample-a"}]
```

- `caseId` 对应本次提交的 `trialId` 或研发组 `cases[].id`。省略编号指主试用，省略次数指一次。案例只写一项，次数为正整数。可选择研发阶段没测过的可选输入，也可核实之前失败的案例。
- 清单为 `[]` 表示不委托任何装后作答。省略字段时，主 Agent 可以在确需核实装后表现时用 `finish.installationTrials` 选择公开案例。例如 `[{"example": 2, "samples": 2}]` 表示锁定当前公开案例 2，在包安装后作答两次。系统在锁定版本时记录案例身份与版本，Agent 不得改写用户指定的范围。未安排则跳过。续作要重新指定业务实测，澄清同一委托时保留原设置。
- 每次作答都可能产生模型费用或任务环境中的实际操作。实测只针对安装后的候选，单列于研发与独立复核之外。没有交付包就不会执行装后任务。
- 主试用的 `trialMode: "observe"` 和其他指定案例的 `mode: "observe"` 同样适用于装后实测。即使附有参考答案或文件判据，装后首次作答和复答也只记录输出，不判分。
- `delivery.business.requestedBy` 区分用户和主 Agent，`cases` 记录计划次数及缺口 `gap`。`delivery.trialLinks` 按 `caseId`、同题序号 `repetition` 列出实际执行、可关联的研发执行、结果和来源。只有观察、没有判分的答卷标为 `observed`。缺答标为 `missing`，证据不足标为 `uncertain`。未派发的缺口在案例上说明。
- 未安排业务实测时，`report.task` 为 `not-applicable`，没有 `smoke` 成绩。安排后，`task.detail` 列出计划、通过、失败、仅观察和未核实次数。任一次失败都保留失败判定，全部有判据且核实通过才计为通过。仅观察不算通过。判断建议适用范围时，请同时查看失败和未核实的缺口。

1. **安装 `install`**。服务和交付重试都从实际 ZIP 读取组件、依赖锁和原生配置，在空白项目中执行自动安装，生成回执和适用的项目启动器。新启动的离线底座检查组件列表与路径。服务再用原包核对已装目录、文件、执行位和依赖。多出文件、缺件、替换文件或改用符号链接都会使相应检查失败。
2. **终端、权限和工具 `report`**。核对隔离边界，执行已登记的脚本和 MCP 入口检查。逐个检查入口是否实际调用成功、回收文件清单是否完整、全部产物是否符合要求。
3. **按需实测 `smoke`**。只对选定的任务在上述安装项目中作答，沿用有效判据并保存回执与产物。重试时核对 ZIP、运行条件、输入与判据，区分重新作答、沿用答卷重新判分和沿用既有结果。
4. **卸载 `remove`**。服务移除本次安装的目录，核对空白项目的原始目录结构，再启动独立的离线进程确认无项目组件残留。即使任务复跑失败，也会尝试卸载。取消时清理临时项目，未完成的检查不计为通过。此步骤只覆盖空白项目，已有项目的同名备份仍需自行恢复。

Codex 和 Pi 通过离线 RPC 核对项目技能清单及路径。服务另行核对 `AGENTS.md` 的内容及卸载后的文件移除情况，这两种底座的验装探针未检查模型请求中的项目指令。OpenCode 和 DeepSeek Harness 在隔离会话中使用本机模拟接口，核对项目指令是否进入上下文、卸载后是否消失，并调用原生技能读取工具核对目录。包含项目指令的包会在安装和卸载回执中说明检查范围。DeepSeek Harness 的安装与终端探针固定使用本地 Chat Completions 协议。实际任务复跑沿用所选答题协议。安装与卸载检查不请求真实模型。任务复跑会使用配置的答题模型，可能执行 Python 或 Node.js 脚本。

包含 MCP 时，服务端的安装检查还会核对项目中已安装的原生配置与 ZIP 是否一致，将该文件只读挂载到[对应的项目路径](#安装本地-mcp-服务)。**这一步会启动本地服务并检查工具注册**。Codex 在临时会话中查询服务状态，Pi 用 `pi mcp list --json` 检查项目服务和工具，OpenCode 和 DeepSeek Harness 从发给本机模拟接口的工具列表中核对每个服务。安装检查不会调用 MCP 业务工具。任务复跑可能调用这些工具，请另行核对[调用记录](scripts.md#reading-the-evidence)和任务结果。

评估汇总随 JSON 报告提供。服务不会把验收 Agent 的试验输入、答卷、修改说明、用户上传文件或下载的研究原件自动加入 ZIP。组件正文和随附文件会按原样交付，分享前请检查其中是否含有敏感内容。

## 交付失败后继续

交付核验结束后，服务依据已锁定的受测对象、已有意见和实际交付记录结案。装后实测通过 `delivery.trialLinks` 关联可核实的研发执行。复用既有结果时，`reusedFromAttempt` 指明来源轮次。

安装、卸载或执行中断时，可在运行支持恢复的情况下选择「重试交付」或用 `resume` 继续原运行。已保存的验收结果和执行配置可复用时，服务在空白目录重新安装和卸载。仅卸载失败时，可沿用同包、同环境、同一案例及作答序号已经核实的成功、失败或观察记录。沿用结果不会增加实际作答次数或重复登记反例。上次已封存完整答卷但来不及评分时，可以接着判分。

装后任务判定失败时，服务将反证与原始意见并列展示。可在报告的 `delivery.counterevidence`、`delivery.trialLinks` 与 `delivery.history` 查看结果和来源。技术检查完备且有权带走时，仍可下载该包用于修复。要改进该版本，可发起续作。

如果交付失败后需要改组件，例如已安装的工具能启动却写错了输出文件，可在 Console 选择「从草稿继续定制」，或用以下命令另开关联委托。

```sh
node customization/src/cli.ts continue "$RUN" --reuse-draft --follow
```

HTTP 请求使用 `parentId` 和 `reuseDraft: true`。新委托沿用仍获准的原需求、材料和用例，包括可选用例。主 Agent 可以查看原交付轮次的错误和技术检查报告，从候选 1 开始修改组件，按新候选重新安排验装。原委托的试验成绩和验装样例不会直接计入新版本。需要装后业务实测或独立复核时请重新指定。

候选 0 仍是本次对照版，可另行指定已交付的可用版本或裸底座。未通过交付检查的草稿不能用作对照版。草稿续作与固定组件复测、组件对照互斥。新委托不改变原报告和原包的重试状态。

服务会先检查历次未完成的重装试用。若上次派发仍未确认结束，或已发起业务写入但没有答卷和明确的拒绝记录，服务会暂停。复测列表缺行时，服务可按交付轮次、样本序号、包、环境和检查版本找回已有的封存答卷。

即使答卷已封存或包已改变，服务也会在再次派发前检查同一任务的写入记录。[受管网页](web-component.md)按站点与账号核对重置和授权。自定义组件登记过写入、未登记拒绝时，原任务不能自动重发。请先核对业务回执并准备隔离数据。允许重试时，缺少可核实记录的任务可能需要重新作答和计费。

复用前，服务按 `archiveSha256` 核对交付 ZIP，再核对依赖声明、底座和模型环境、公开输入、评分版本及执行回执中的答卷摘要。只调整交付建议和汇总数字不会改变安装内容。环境记录涵盖底座版本与路径、模型配置和运行平台，不能证明同一路径下的程序或远端模型从未被替换。缺少核验复用所需的证据时，服务会重新检查。

- 核对署名意见时，分别查看作者当时引用的执行和装后业务实测。若两次结果不同，请先检查安装版本、输入和执行条件。
- `delivery.counterevidence` 记录重装后实际答错的公开任务，按从 1 开始的 `attempt` 和 `sample` 查找交付轮次和具体案例。重试通过后仍保留反例和原始意见，可沿引用核对受影响的范围。
- `delivery.history` 按时间保存之前的安装、复测和卸载检查。当前结果在 `delivery` 顶层。下载报告时，历史中的 `trialLinks` 指向实际作答及复用来源，`reused` 用从 1 开始的案例序号和检查轮次指向复用依据。未完成的步骤可能没有状态，不能按通过计。
- 如果已写出声明的文件，但模型断流或异常退出，服务会尽可能把通过安全检查的文件保存在该次执行回执的 `unconfirmed` 中，供诊断使用。未确认文件不参与评分。若隔离进程已被终止、文件不安全或未收到文件清单，可能无法收回文件。

## 交付包完整性

服务在同一笔 SQLite 事务中保存最终运行记录、已核验的 ZIP 字节和 SHA-256 摘要。下载、选用和从运行导入插件时会重新核对。若文件缺失或摘要不符，请核对[离线备份](backup.md)，历史的 `ready` 状态只说明发布时通过了检查。

摘要与归档存放在同一数据库，无法防止有权同时改写两者的人篡改记录。
