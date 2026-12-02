# 领域 agent 如何让人参与工作

核查日期为 2026 年 12 月 2 日。六个案例分别覆盖旅行、资料研读、证据综述、数据分析、机械设计和音视频剪辑。调查使用厂商公开的操作指南、带界面图的发布说明、作者论文和项目仓库。商业产品的登录后步骤来自第一方操作文档，本次没有登录私人工作区，亦未提交真实订单、运行付费综述或剪辑项目。下文把厂商披露的实现和本项目可采用的实现分别说明。[带证据点的来源索引](product-sources.json)

## 案例索引

| 案例 | 界面中最重要的对象 | 人可以执行的关键操作 | 对下一步工作的影响 |
|---|---|---|---|
| [Mindtrip](#mindtrip) | 地点和按日编排的行程 | 把推荐加入指南、拖动地点顺序 | 作者确认的地点、日期和顺序成为可编辑、可分享的行程 |
| [NotebookLM / Gemini Notebook](#notebook) | 来源、引用段落、概念节点 | 指定回答可用的资料、从导图节点发问、从结论跳回原文 | 资料选择改变回答范围，节点选择指定追问主题 |
| [Elicit](#elicit) | 论文 × 提取字段，以及每一项判断的证据 | 定义字段、查看引文、覆盖筛选判断 | 字段定义传给提取流程，纳入的论文进入后续阶段 |
| [Data Formulator](#dataformulator) | 分析路径、数据表与对应的图 | 回到某一步重跑或分叉，调整视觉编码 | 选择沿用哪次分析的上下文，按需生成新的数据变换 |
| [Zoo Zookeeper](#zoo) | 可选择的三维几何与特征树 | 点选面或边、在视口上画标注、撤销模型修改 | 所选几何和标记成为编辑对象，产物仍是可编辑的参数模型 |
| [Descript Underlord](#descript) | 素材、场景、时间码、轨道图层 | 指定特定时刻或图层，预览后回退 agent 的编辑 | 精确限定编辑范围，并允许回退这一次操作 |

<a id="mindtrip"></a>

## Mindtrip · 旅行规划

用户要判断的是“这个地点值得加入周四下午的安排吗”。旅行者可以在交互地图上查看地点、调整行程并邀请同伴。创作者的指南编辑器有更明确的操作说明：可选择地图与内容分栏，以日期组织行程，从 Ask AI 的推荐逐项点加号采纳，再通过拖放或箭头调序。它还支持把链接、截图或 PDF 转为可编辑指南。拖放操作在此有创作者文档佐证，本文不把它泛化为每一个旅行者界面都采用相同操作。[旅行者 FAQ](https://resources.mindtrip.ai/travelers/help/traveler-faqs) · [创作者操作指南及演示](https://resources.mindtrip.ai/creators/creator-academy/how-to-create-and-edit-a-guide)

**可核实的实现行为。** 从导入输入提取地点，产出可以逐项编辑的对象。推荐和采纳分开，只有用户按加号的地点才进入这次手动挑选的指南。公开文档未说明地图 SDK、地名消歧算法或排序存储方式。**可移植的设计。** 在海洋采样规划中，把候选站与确认站画在同一张地图，点击站位显示坐标、来源和观测变量；用户点“加入断面”才更新交给 agent 的有序站位表。地点与站位对应，行程顺序与断面顺序对应。地图缩放留在本地。[Mindtrip 编辑流程](https://resources.mindtrip.ai/creators/creator-academy/how-to-create-and-edit-a-guide)

<a id="notebook"></a>

## NotebookLM / Gemini Notebook · 资料研读

Google 在 2026 年 7 月 16 日公布将 NotebookLM 更名为 Gemini Notebook，用户给的入口仍指向研究笔记产品。用户可以先指定这一问允许使用的来源，查看回答中的引文，点引文跳回出处并理解上下文。生成的思维导图保存在 Studio 中，可以缩放和展开分支；点选具体节点可以直接围绕该主题发问。保存回答为笔记会保留表格和可点击引文。[用户指定的产品入口](https://notebook.google.com/) · [Google 更名说明](https://blog.google/innovation-and-ai/products/gemini-notebook/notebooklm-gemini-notebook/) · [来源选择、引文和笔记](https://support.google.com/gemininotebook/answer/16179559?hl=en) · [导图节点交互](https://support.google.com/gemininotebook/answer/16212283?hl=en)

**可核实的实现行为。** 同一张导图有两种代价不同的操作：折叠节点只改变视图，从节点发问则开启有明确主题的一轮对话。引用能定位到材料内部；公开帮助页没有披露索引结构、文档分块方案或前端图组件。**可移植的设计。** 让分析结论中的“站 A、深度 20–30 m”直接定位到原始文件、记录或行区间；选中某层后，再由用户发起“解释这一层”。获取详情、调整缩放都不应启动新的模型轮次。[导图操作](https://support.google.com/gemininotebook/answer/16212283?hl=en) · [引用行为](https://support.google.com/gemininotebook/answer/16179559?hl=en)

<a id="elicit"></a>

## Elicit · 论文检索与证据综述

Elicit 有开放式 Research Agent、Research Report 和有固定步骤的 Systematic Review。Research Agent 可以产生研究表，在已有表上通过按钮追加列。Systematic Review 则先配置研究问题、筛选标准和提取字段，之后经过搜集、筛选、提取和报告。研究者可先在小批论文上试验列定义，检查输出是否符合预期，再启动全量提取。点击格子显示支持该回答的引文。系统性综述流程需要相应订阅。[工作流对照](https://support.elicit.com/en/articles/14757543-getting-started-with-elicit-which-workflow-should-i-use) · [列定义与输出格式](https://support.elicit.com/en/articles/14758162-create-and-save-columns-in-elicit) · [筛选与提取流程](https://support.elicit.com/en/articles/14759154-systematic-reviews-in-elicit)

**可核实的实现行为。** 提取列可以携带面向标注者的自然语言说明、单位和答案格式；这会影响模型对每篇论文提取什么。筛选阶段可调整阈值，也可以逐篇覆盖 Include/Exclude，排除时填写理由。双人审核流程另外记录独立意见与裁决。界面分别承载总体策略和逐项例外。**可移植的设计。** 海洋数据质检可以把规则与人工意见分列：保留算法建议、观测依据、人工决定和理由，后续分析读取确认后的观测集合。在 OSWorld-Science 可把同样的组件用在“任务证据是否足以支持这个结论”。[筛选、引文、人工覆盖及双审](https://support.elicit.com/en/articles/14759154-systematic-reviews-in-elicit) · [字段指令](https://support.elicit.com/en/articles/14758162-create-and-save-columns-in-elicit)

<a id="dataformulator"></a>

## Data Formulator · 数据分析

分析师在图表编辑器选择字段和视觉通道，用自然语言表达需要派生的量。Data Formulator 2 的数据路径视图把输入表、指令、结果表和图联系起来。用户能点击历史图继续探索、修改之前的指令并重跑，也能查看变换后的表及生成代码。单纯调整颜色、对调已有字段的编码等操作可以直接预览。[作者论文，第 3 节、图 3/8/9](https://arxiv.org/html/2408.16119) · [微软官方开源仓库](https://github.com/microsoft/data-formulator)

**已公开的实现。** 论文版本使用 React 前端、Python 数据变换服务和 Vega-Lite 图规格。数据节点附带当时的代码和对话，下一次修改可以从原始数据重算，从而支持改历史公式、生成替代方案。纯样式编辑直接更新图规格。当前仓库另有统一的 DataAgent、Data Thread 和基于 Flint 的图表引擎，复用旧论文架构时应记录所依据的版本。**可移植的设计。** 改图颜色即时生效；改温度梯度算法或观测集合时保存输入与规则版本，再创建新结果。两条分析路径能共享原始测量值，保留不同处理决定。[论文实现与迭代机制](https://arxiv.org/html/2408.16119) · [当前仓库与版本说明](https://github.com/microsoft/data-formulator)

<a id="zoo"></a>

## Zoo Design Studio / Zookeeper · 参数化 CAD

同一句“把这里加厚”，在有选择的三维工作台上可以指向确定的面、边、特征或零件。Zookeeper 可使用当前几何选择，Zoodle 可把用户在视口上画的标注交给 agent。特征树按建模顺序组织操作，点选可跳到对应代码，部分操作允许双击改参数。修改后的模型可以继续编辑或撤销，生成前后的几何可比较。[选择感知的 CAD agent](https://zoo.dev/docs/zoo-design-studio/zookeeper) · [视口标注与回退](https://zoo.dev/docs/zoo-design-studio/features/ml-ai) · [特征树与参数](https://zoo.dev/docs/zoo-design-studio/features/workspace/feature-tree)

**已公开的实现。** 图形操作和文本修改共享 KCL 参数化源文件。开源客户端说明建模命令通过 WebSocket 发往几何引擎，视口显示来自引擎的视频帧；客户端列出 React、XState 和 CodeMirror 等组件。这个设计同时保留可读源文件与服务端生成的视觉结果。**可移植的设计。** 具身界面可以绑定“画面上的对象—模拟器对象 ID—动作时刻”。用户选中杯子后请求“重规划到这个对象”，提交对象 ID 和帧号；成功与失败以新的环境观察来判断。视口截图用于定位，模拟状态用于验证。[开源客户端架构说明](https://raw.githubusercontent.com/KittyCAD/modeling-app/main/README.md)

<a id="descript"></a>

## Descript / Underlord · 音视频剪辑

编辑器同时显示逐字稿、可拖动播放头的时间线，并可切换到场景缩略图。要让 agent 只处理某一小段，用户可以在上下文选择器里附加文件、场景、时间码或特定图层，再说明需要的修改。Underlord 的改动可以在该轮操作下方执行 Revert。这些操作分别回答“哪里”“做什么”“改错了如何恢复”。[编辑器的时间线与分镜](https://help.descript.com/hc/en-us/articles/10164575118989-Auto-scrolling) · [具体上下文选择器](https://descript.canny.io/changelog/the-descript-telethon-begins-but-first-releases) · [按轮回退的发布说明](https://descript.canny.io/changelog/release-roundupfebruary-10th-2026)

**可核实的实现行为。** 上下文有类型，所指对象能精确到时间码或图层。撤销的入口与发起编辑的那一轮相邻；厂商没有在这些材料中公开它采用的内部版本控制算法。**可移植的设计。** OSWorld-Science 的轨迹播放条可以附加第 12 步的屏幕、活动窗口和输出文件，让用户要求“从这里解释结果”。对可恢复的模拟器检查点提供分支重跑，用户回看旧帧时只移动播放头。只有实际存在的检查点才提供恢复操作。[上下文附加工作流](https://descript.canny.io/changelog/the-descript-telethon-begins-but-first-releases) · [回退粒度](https://descript.canny.io/changelog/release-roundupfebruary-10th-2026)

## 把调研落实为前端交互

| 人的目的 | 最小界面 | 发给领域 agent 的内容 | 验收动作 |
|---|---|---|---|
| 看清楚某个观测、物体或历史帧 | 图、三维视口或时间线与详情联动 | 无。选中对象先停留在本地 | 缩放、移动播放头和查看原始行时，模型调用数保持不变 |
| 告诉 agent “只分析这一段” | 明确显示已选站位/层段、物体/帧、窗口/步骤，再点分析 | 任务、稳定对象 ID、输入版本、选择范围和单位 | agent 收到的 ID 与高亮对象一致。替换范围后图和详情同步更新 |
| 核对 agent 的判断 | 每个结果附来源定位、方法、输入状态，支持打开记录或标记异常 | 保存人工意见；使用意见重算时传递确认后的决策版本 | 连续查看两条不同结果，各自能打开对应观测或文件 |
| 比较一次改动的后果 | 旧版/候选方案、差异与采用或放弃入口 | 采用时传候选 ID 和父版本，重算时保留原始输入 | 相同数据、不同规则可并排对比，旧结果仍可查看 |
| 接手一次出错的任务 | 当前阶段、失败动作、上一次成功产物、可恢复边界 | 人修订的条件、要重试的步骤、可用检查点 | 只浏览历史不会重放动作。用户重试后产生新的运行记录 |

这张表是对本项目的设计建议。第一版最值得打通的是一条短路径：用户在领域视图选中对象 → 确认范围 → agent 根据该范围操作 → 界面返回带单位、来源和状态的结果 → 用户能回到原始观测核验。截图应同时拍到选择、结果与出处；少了其中一项，读者很难判断屏幕上的图和 agent 有没有真正发生交互。
