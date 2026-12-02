# 领域 agent 的人机交互

[打开交互模板库](prototype/cases.html) · [模板设计、商业产品依据与接入示例](prototype/templates.html) · [投屏预览](cases-preview.png) · [调研索引](index.html) · [海洋案例](prototype/index.html)

本轮核对了 Mindtrip、NotebookLM（现名 Gemini Notebook）、Elicit、Data Formulator、Zoo Zookeeper、Descript Underlord 六例。产品报告按“显示的对象、可执行的动作、反馈到哪里、公开可知的实现”展开。领域报告给出海洋、具身与 OSWorld-Science 各四个组件及验收办法。当前可操作的案例覆盖海洋观测、具身搬运、科学桌面测光和命题逻辑。[产品案例](research/product-cases.html) · [一手来源清单](research/product-sources.json) · [三个领域的设计](research/domain-designs.html)

## 可复用的交互模板

模板库首页可以直接对照两份盐度观测、在小场景中重新规划路线，或改一条前提检查反例。从预览进入工作台会带上当时的压力层、挡块位置或补充前提。进入对应工作台后，完整的观测序列、可预演动作时间线和证据矩阵均有键盘操作。顶栏的「切换工作台」支持按领域或任务名称查找。当前案例的 Agent 审阅抽屉保留未提交的问题，并可从引用回到工作对象。

[观测序列组件](prototype/data-evidence.js) 在海洋和测光中使用。[受控时间线](prototype/embodied/timeline.js) 接收阶段和位置，允许宿主接管播放。[证据矩阵](prototype/logic/evidence-matrix.js) 接收行、列、选择和回调。新的领域在这些组件之外实现自己的计算、确认规则与证据解释。[公开产品操作与本地实现对照](prototype/templates.html)

## 现场演示顺序

打开总览后，四个案例都可以离线操作。需要真实模型时，在已登录 Codex 的本机运行 `python3 HMI/prototype/server.py`，浏览器打开 `http://127.0.0.1:8765/cases.html`。每个案例都会列出发送的证据；手动发送后才产生模型请求。

| 案例 | 请观众做的操作 | 当场应看到的变化 |
|---|---|---|
| [海洋剖面](prototype/index.html) | 选 125–250 dbar 区间，暂不采用 250 dbar 的盐度 | 盐度有效梯度从 5 段变为 3 段，温度仍有 5 段，原始读数保留 |
| [具身搬运](prototype/embodied/index.html) | 默认选 B 箱。把 B7 的挡块拖到 D5，点击“重新规划”，在时间线预演后确认执行 | 旧的 10 步计划失效，新路线绕开障碍，需要 14 步。预演不改变箱子位置，执行产生逐步回执 |
| [恒星测光](prototype/science/index.html) | 点 F06 看当前与预期深度，排除这帧，再切换汇总 CSV；可撤销或拖动选择另一段曝光 | 合成输入的教学凌星深度从 −1.000% 变成 +2.000%。曲线、汇总文件和复核清单同步重算，可直接下载 |
| [命题逻辑](prototype/logic/index.html) | 在“观测反推”中定位反例，点 Q→P 加入前提，再切换到“判定有变” | `P=0, Q=1` 原先使所有前提为真而结论为假。补上 `Q→P` 后该赋值违反新前提，反例从 1 个变成 0 个。额外采用 `¬Q` 可观察前提不相容 |

这组演示验证同一个引擎如何接入不同领域、以及人改变领域状态后证据如何随之改变。具身为确定性二维仿真，科学桌面是本地生成 CSV / SVG 的教学计算，逻辑结果覆盖题中有限的全部布尔赋值。四个领域的视图和工具均按任务编写，模型能力、benchmark 分数和新领域界面的自动生成需要另行评估。

三个新增页面共用 [审阅交接组件](prototype/case-review.js)。[本地服务](prototype/server.py) 按已注册的领域提供隔离的工具集。每个请求使用用户发送时的冻结快照，模型回复中的有效证据 ID 可以返回当前对象，并显示当时的证据内容。桌面文件、仿真回执和逻辑赋值使用各自的证据 ID。[四域验收](CASES-VALIDATION.md)

## 先试一个可以改变结果的动作

1. 打开海洋工作台，默认定位低盐扰动示例中的 **250 dbar**。右侧记录显示绝对盐度 **31.0472 g/kg**。点图上的采样点、点选深度轨道，或在轨道上用方向键选择压力层。
2. 在“相邻梯度”点选 **125–250 dbar**，该段盐度梯度约为 **−0.03183 (g/kg)/dbar**。对 250 dbar 的盐度点“排除 250 dbar 的绝对盐度”，该段立即标明端点不可用。展开“查看本次上下文”，盐度的有效梯度从五段变成三段，温度仍有五段。恢复采用可以重算，用户的决定和意见有各自的修订记录。
3. 切到温盐图查看同一采样，或切到参考剖面对照。两份输入都是 GSW 公开函数文档中的示例数组。纵轴的 dbar 表示海水压力，示例没有站位和采集日期。[参考剖面数表](https://teos-10.org/pubs/gsw/html/gsw_SA_CT_interp.html) · [低盐扰动数表（Example 1）](https://www.teos-10.org/pubs/gsw/html/gsw_stabilise_SA_CT.html)
4. 导出 JSON 可以得到当前快照。要让 Codex 或 Claude Code 回复，需在已安装并登录对应 CLI、可访问模型的本机终端，从含有本目录的工作区根目录启动服务，再打开其打印的地址。选择引擎后按“发送”。在模型回复里点有效的样本引用，例如 `[GSW-QC@250:SA]`，可以定位当前原表并查看**发送当时**的值、标记和备注。[桥接运行说明](prototype/BRIDGE.md)

```bash
python3 HMI/prototype/server.py
```

## 如何把同一做法移到其他 agent

| 边界 | 这个海洋原型实际做的事 | 换领域时要换的部分 |
|---|---|---|
| 可定位的证据 | 每个数值由剖面、压力、变量共同标识，原始值可回查 | 具身用 episode、观测步和可见对象。科学桌面用动作步、产物版本、图层或控制点。 |
| 本地视图与判断 | Canvas 和采样表共享选择；复核按变量和修订保存。窗内相邻梯度由原始数据确定性重算 | 换成真实的模拟器观测及动作回执，或科学软件的截图、文件和验收输出。 |
| 交给 agent | 浏览器只在主动提交时发送领域请求和证据快照；选择显示方式、浏览和导出都可离线 | 两种 CLI 通过同一结构收到任务，各领域自行定义证据结构、工具和领域指令。 |
| 回复回到原对象 | 文本中与发送快照匹配的证据编号才能成为可点击引用；旧回复保留原修订 | 依据当时的帧或文件版本解释反馈，当前状态更新时提示差异。 |

[证据状态与梯度实现](prototype/review.js) · [前端交互](prototype/ocean.js) · [领域规程](prototype/ocean-brief.md) · [前端验收记录](VALIDATION.md)

每次模型调用都有一份独立的只读快照。Codex 和 Claude Code 可以通过本地 MCP 的 `ocean_sample` 读取样本、标记和引用编号，通过 `ocean_gradient` 从原始样本重算相邻区间。前端收到的调用事件与最终文字分开展示。[领域工具](prototype/ocean_mcp.py) · [桥接与验证](prototype/BRIDGE.md)

在工作区根目录运行以下命令，可重跑 Python 桥接与真实标准输入输出工具测试，以及 JavaScript 的梯度、来源和状态持久化测试。无需模型账号。

```bash
python3 -B -m unittest discover -s HMI/tests -p 'test_*.py' -v
node --test HMI/tests/*.test.cjs
```
