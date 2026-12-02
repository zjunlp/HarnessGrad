# 三个领域的 agent 工作台应该让人动手做什么

调研日期为 2026-12-02。下表是给 HarnessGrad 的设计提案。后文分别列出已有产品的公开证据、拟接入的运行数据、用户操作及验收条件。本次核读了文档、论文、公开产品说明及代码接口，未启动第三方仿真器、科学桌面虚拟机或受限数据集。

| 领域 | 用户最需要看清的问题 | 最值得保留的一个交互 | 能证明动作生效的记录 |
|---|---|---|---|
| 海洋观测 | 一条异常梯度由哪两个采样点得到，结论是否依赖可疑观测？ | 在剖面上选中两层，切换质量规则，比较计算结果 | 两条来源记录、采用的变量和单位、前后两个计算版本 |
| 具身任务 | 上一个动作为什么没成功，接下来该去哪里看？ | 暂停在失败步，在当前可见场景中点击目标并提交下一步意图 | 操作者、动作前后观测、环境返回的成败和目标状态 |
| OSWorld-Science | agent 操作了专业软件，最后是否交出了可用的科研文件？ | 从截图时间轴点开那一步产生的文件，审阅具体图层或控制点 | 帧、动作、交付文件版本和评分器对应检查项 |

## 海洋观测 · 从地图上的点追到一条结论

**真实产品做了什么。** Copernicus 的 MyOcean Light 可以在地图上选点，查看时间序列、垂直剖面及特定时间、深度的数值，导出 CSV、NetCDF 或图像。切到 Pro 会保留地点、时间、深度和图层。Pro 还支持沿线断面、区域平均和多图比较。Light 的 Blu 助手可通过帮助入口打开；公开说明能确认这两种功能同在一个产品中，尚无证据表明每次地图选择都会传进 Blu。我们的前端可以把这一步做显式。 [MyOcean Light 操作图解](https://help.marine.copernicus.eu/en/articles/9418874-introduction-to-myocean-light-viewer) · [MyOcean Pro 功能矩阵](https://help.marine.copernicus.eu/en/articles/4794675-overview-of-myocean-pro-features)

**为何需要保留原观测。** Argo 的 Euro-Argo Selection Tool 允许按浮标、区域、时间、参数及质量模式选取剖面。GDAC 提供 NetCDF；一个周期的数据可能含多套采样方案。实测参数、调整值、质量标志和调整误差各有对应字段，BGC 参数还需逐参数检查数据模式。地图点因此要能追到具体文件、周期、剖面索引、层索引和选用的变量名。 [Argo 数据入口与选择工具](https://argo.ucsd.edu/data/data-from-gdacs/) · [Argo 剖面文件指南](https://argo.ucsd.edu/data/how-to-use-argo-files/)

### 首屏和交互

| 屏上对象 | 用户动作与即时反馈 | 送给 agent 的内容 |
|---|---|---|
| 站位图与浮标轨迹 | 点选一个周期，同时定位观测表和剖面；需要比较时钉住第二个周期。地图平移仅改变视图。 | 用户提交后发送浮标号、周期、采样方向、时间、经纬度、文件版本及两次选择所代表的参数。 |
| 温度或盐度剖面、逐层观测表 | 纵轴向下。点任一观测，两处同时高亮该行；选择相邻两层，直接显示两个端点、差值、间距和有符号梯度。 | 传稳定样本 ID、数值、单位、轴类型及派生方法。下一次回答可引用具体行，点击引用返回观测。 |
| 质量标记及过滤规则 | 调整可接受的 QC 集合，保留被排除点的轮廓和原因；显示有效行数、受影响的层及重算前后差异。缺测或端点不可用时在曲线上断开。 | 传过滤前后版本、排除的行、用户备注。研究者自己的备注与数据提供方原始 QC 分栏保存。 |
| 交接记录 | 批注可疑层，导出采用的记录与计算。换剖面后，旧结论仍指回原数据。 | 已确认的选择集合及导出物引用成为下一轮上下文。报告能列出本次排除和仍待核对的观测。 |

**实现选择。** Python 侧可用 argopy 取所选剖面并变成 xarray，按数据模式选原始或调整值，配对相应 QC；给浏览器返回带稳定行 ID 的薄表。画图、表格和提交按钮共享同一份选择状态。有压力和纬度时，可按 TEOS-10 把海水压力换算为高度，取负值得到向下为正的深度。只取得压力时，轴保留 dbar，结果写 °C/dbar。观测数据本身提供米制深度时可直接按米计算。 [argopy API 与过滤操作](https://argopy.readthedocs.io/en/latest/api.html) · [TEOS-10 压力、高度与纬度](https://www.teos-10.org/pubs/gsw/html/gsw_z_from_p.html)

**验收。** 给线性剖面两组温度和米制深度，点击两层后，图、表和交付报告显示相同的端点与梯度。删除中间温度、重复深度或使 QC 淘汰一个端点，相应层应显示无法计算并保留原因。换到压力剖面时检查所有单位。将同一条剖面切换为调整值后，导出记录必须能还原使用了哪个变量及其标志。工作区已有两组示例动作和一组长度不一致的输入，可用于第一个回归测试。 [已有海洋工具回放证据](domain-designs.html#ocean-evidence)

## 具身任务 · 把观察、建议和实际动作分开

**真实交互。** AI2-THOR 的公开演示支持移动、转动视角、点击附近物体和暂停。其 Python 接口每执行一步返回一个环境事件，包含图像和动作成败；启用实例分割后还能得到可见实例的掩膜或框，并映射到对象 ID。物体出现在图像中、被模拟器判为可见以及能执行指定动作，是三个不同条件。Habitat 的人机协作框架分别实现相机控制和角色控制，能够在有真实人参与的仿真中采集交互。其最小应用的 `sim_update` 分开设置相机姿态和推进环境，适合借鉴。 [AI2-THOR 交互演示](https://ai2thor.allenai.org/demo/) · [事件与掩膜](https://ai2thor.allenai.org/ithor/documentation/environment-state/) · [可见性与可交互性](https://ai2thor.allenai.org/ithor/documentation/concepts/) · [Habitat HITL 最小实现](https://github.com/facebookresearch/habitat-lab/blob/main/habitat-hitl/README.md)

**本项目先能接什么。** HarnessGrad 当前 ALFWorld 环境通过单独的 relay 暴露文字观察、可用命令、胜利、结束与步号。`look` 读取上一条环境回执，`do` 才消耗一步。上游 ALFWorld 同时覆盖对齐的文字环境和视觉环境，接口示例中特别注明 THOR 后端不提供文字环境的可用命令列表。接现有 relay 可以立即做轨迹与已观察物体关系；需要相机帧和可点击掩膜时，再对接有这些字段的后端。 [HarnessGrad ALFWorld 适配器](https://github.com/zjunlp/HarnessGrad/blob/4f30759b71d6e9a083f64f528e29555ac077d9f1/data/datasets/alfworld.py) · [ALFWorld 上游接口](https://github.com/alfworld/alfworld)

### 从一处失败走到一次可验证的纠正

| 屏上对象 | 用户动作与即时反馈 | 送给 agent 的内容 |
|---|---|---|
| 当前观测和物体清单 | 文字模式选一句环境观察，定位该物体最后一次出现的步；视觉模式点图像，按当前帧 ID 和实例掩膜选取目标。 | 只传该步已观察的对象或原句、方向和用户标注。观察范围外的地图、对象真值不进入普通任务上下文。 |
| 动作时间轴和前后视图 | 定格在一次失败，左右看动作前后的图像或文字；查看环境错误和持有物变化。滚动历史回放不占用任务步数。 | 需要重规划时，发送失败的动作、环境回执和当时可见证据；回放游标与实时运行步号独立。 |
| 目标指派与接管 | 点选“请先观察桌面”提交建议，让 agent 决定下一步。需要亲手操作时暂停在步边界，进入人工演示，交还后显示实际新状态。 | 建议带目标和观测版本；实际动作另记操作者、参数、前后步号。存在人工操作的轨迹标记为协作运行。 |
| 计划与任务进展 | “去桌边、观察、拾取”各自有提议、执行、环境确认状态；点击“拾取失败”展示失败原文。 | agent 可以提出子目标，环境信号或具名检查项确认完成。语句中的“已拿到”单独出现时仍是自述。 |

**实现选择。** 视觉后端以 episode、step、frame ID 对齐 RGB 和实例映射，以模拟器的 `controller.step` 回执更新状态；低帧率及时降采样显示，原始步骤仍按顺序记入日志。帧过期、场景切换或实例已不可见时，请用户重新选取。文字后端以环境输出重建局部关系，并给每条边附“第几步看到”的依据。只保留当前后端能提供的控制。LLM 规划接受环境的成功/失败和用户澄清来恢复的做法，已有具身闭环研究给出实验依据。 [AI2-THOR Python Event 源码](https://github.com/allenai/ai2thor/blob/main/ai2thor/server.py) · [Inner Monologue 论文](https://proceedings.mlr.press/v205/huang23c/huang23c.pdf) · [Habitat 3.0 人机协作论文](https://proceedings.iclr.cc/paper_files/paper/2024/file/430894999584d0bd358611e2ecf00b15-Paper-Conference.pdf)

**验收。** 拖动十次回放、旋转旁观相机、仅选定对象，三者均不得改变环境步数。一个已被遮挡的对象被用户指派后，显示真实的拒绝或重新定位请求。执行一次人工动作后，步数只增加一次且执行者明确；恢复 agent 时，它看到的是该动作产生的最新观测。纯文字模式用原文、命令和步号独立完成上述适用检查。最有信息量的展示是一张失败步的前后对照图，旁边给出操作者和模拟器回执。

## OSWorld-Science · 同时审阅屏幕操作与科研文件

**选型与版本。** 用户写的 OSWorld-Science 有确切对应项目。它在真实科学软件中按文件和应用状态评分。首发论文报告 146 个任务、7 个科学领域；v1 数据卡列出其中 6 个 QGIS 任务，涵盖数字化、植被指数和地理配准。v2 单独发布新增任务，数据卡本次核读列 57 项、5 个 runner 目录，两版任务互不重叠。这里选 v1 的 QGIS 工作流。通用 OSWorld 研究桌面操作，HarnessGrad 现有的 ScienceWorld 则为文字科学环境，所需的前端和运行数据各不相同。 [首发论文](https://arxiv.org/abs/2609.39903) · [v1 数据卡](https://huggingface.co/datasets/SciAILab/OSWorld-Science-data) · [v2 数据卡](https://huggingface.co/datasets/SciAILab/osworld-science-v2) · [通用 OSWorld](https://osworld-v1.xlang.ai/) · [HarnessGrad ScienceWorld 适配器](https://github.com/zjunlp/HarnessGrad/blob/4f30759b71d6e9a083f64f528e29555ac077d9f1/data/datasets/scienceworld.py)

**可直接复用的轨迹协议。** 运行指南列出了每步开始时的图像、实际送入模型的截图、`agent/trace.jsonl` 中的操作和执行回执，以及交付物目录和分项评分。它特别列出 Codex 初始截图 `agent/shots/seed.png` 和 MCP 日志。界面应区别“当前人看到的桌面”“该次调用实际送入模型的图像”和“已生成的科研文件”。Agent 自述结束、环境中断、交付缺失、评分部分通过各有自己的状态。官方的 `claude-cua` 属于该 benchmark 的计算机操作 agent；若使用 Claude Code 宿主，需要单独接其会话事件。 [OSWorld-Science 运行与产物布局](https://github.com/DiscoAILab/OSWorld-Science/blob/main/docs/user_guide/running.md) · [官方仓库与评估流程](https://github.com/DiscoAILab/OSWorld-Science)

### 以 QGIS 地理配准为例

下表是依据该任务族和 QGIS 实际交互拟定的工作台。公开数据卡可阅读，任务文件与 VM 的下载需要同意数据集访问条件；此处没有使用特定试题的私有答案或声称复现其成绩。QGIS 原生配准器允许在栅格影像与地图之间配对控制点、查看偏差、设置目标坐标参考系（CRS），并输出带变换参数、残差的报告；残差的像素或地图单位需要在界面中注明。 [QGIS 3.44 配准操作与控制点](https://docs.qgis.org/3.44/en/docs/user_manual/managing_data_source/georeferencer.html) · [OSWorld-Science v1 数据卡及访问条件](https://huggingface.co/datasets/SciAILab/OSWorld-Science-data)

| 屏上对象 | 用户动作与即时反馈 | 送给 agent 的内容 |
|---|---|---|
| 科学桌面截图与操作时间轴 | 选择一次按钮点击，查看动作前的截图、坐标、下一次实际截图和回执。只有前帧时显示“待后续观测”。 | 复核建议引用运行 ID、步骤、图像哈希及图像坐标系；同一屏幕缩放后仍可定位该点。 |
| 交付文件清单与图层叠加 | 打开已收集的输出栅格，切换原图/结果，可调透明度、检查范围和 CRS。文件尚未产生时展示待生成。 | 用户选中的图层、区域、产物路径和内容哈希，以及希望重看的原因。地图平移或调透明度仅用于查看。 |
| 控制点、残差表与标注 | 选中残差较大的点，同时定位原图像素和目标坐标；框选有疑问区域，请 agent 检查点对，下一版成果可和上一版并排。 | 传控制点 ID、源/目标坐标、CRS、单位、用户意图及上一版产物哈希；由工具重新生成新版本并记录来源。 |
| 交付检查与评分 | 运行中显示公开交付清单，例如文件可打开、CRS 可读。评测结束后展开评分器的每项结果，定位关联文件。 | 在人机协作模式下传公开检查与批注。在独立 benchmark 运行中，私有参考与事后评分只出现在评审视图。 |

**实现选择。** 第一阶段写一个只读运行目录导入器，优先适配已公开的 `shots/`、`trace.jsonl`、`submission/collect.json` 和 `score.json`。以步骤和文件内容哈希建立关系；不同 agent 未产出某类截图时直接显示缺失。GIS 产物可由服务端使用 GDAL 读取尺寸、CRS、仿射变换和预览瓦片，前端联动图层、表格和屏幕时间轴。接入运行中控制时，在协作分支的下一轮把人工批注交给 Codex 或 Claude Code，再独立采集动作和产物；模型上下文所见图像、实时桌面和交付物的来源分别记录。 [GDAL 栅格数据模型](https://gdal.org/en/stable/user/raster_data_model.html) · [QGIS 配准器](https://docs.qgis.org/3.44/en/docs/user_manual/managing_data_source/georeferencer.html) · [官方运行目录协议](https://github.com/DiscoAILab/OSWorld-Science/blob/main/docs/user_guide/running.md)

**验收。** 同一目录导入两次，步骤、截图数量和产物哈希一致。再给一个截图看似完成但交付文件缺失的目录，界面保留最后截图、标出缺件，并按实际可用回执显示评分状态。还应测试一次文件已生成但 CRS 不符，以及一次运行中断但留下部分文件。只用界面上的引用，可以从一个控制点一路追到其数据文件和问题发生的步骤。科研成果是否正确以文件和对应检查为准。

## 三个领域如何共用 Codex / Claude Code 前端

| 共用交互 | 必须保存的状态 | 各领域可独立实现的内容 |
|---|---|---|
| 查看、选择、提交给 agent | 当前运行、可定位的对象、所见版本、用户实际提交的意图 | 一层海水、一个场景物体、一处地理控制点 |
| 暂停、回放、继续 | 回放步与实时步分开；新回合读取被接受的最新状态 | 样本集版本、仿真步和持有物、桌面帧与交付物 |
| 检查结果并返回依据 | 工具名、输入快照、真实输出、采集时间和产物键 | 梯度单位与 QC、模拟器成败与步号、文件检查与分项评分 |

优先走通“点击证据 → 提交给 agent → 从 agent 或工具的实际回执跳回原对象”。鼠标悬停、打开详情、调整图层透明度等浏览操作留在客户端。进入下一轮的反馈至少包含所选对象的稳定标识、原始证据引用和用户意图。若该对象已更新，展示新版并明确本条建议针对的版本。这样，同一套宿主会话能承载三种领域交互，前端也能解释某次结论究竟来自工具、用户还是模型。
