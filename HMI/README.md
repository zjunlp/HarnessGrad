# HarnessGrad 领域工作空间

在浏览器里使用当前项目的 Codex 或 Claude Code。左侧保持同一段对话，右侧是能直接操作的领域对象。每条模型消息保存提交当时的证据。改动采样层、曝光或路线后，可以在原会话里继续追问。

## 启动与第一次操作

在 HarnessGrad 仓库根目录运行，打开终端打印的本机地址。已有旧服务时，先在原终端按 Ctrl+C，再启动下面的命令和刷新网页。新界面左侧有常驻输入框，右上角有「会话历史」，右侧有「项目文件」和「Git 变更」。

```bash
python3 HMI/prototype/server.py
```

默认地址是 `http://127.0.0.1:8765/`。使用已登录的本机 CLI。基座由启动环境和项目适配器确定，可以通过 `/status` 查看。手动打开 [HTML](prototype/index.html) 可使用领域图表和本地指令；原生会话、项目文件与模型需要服务。使用另一台电脑的浏览器访问计算节点时可走 SSH 本地端口转发。

1. 打开海洋页，在左侧输入 `/layer 125 SA`，按 Enter。右侧剖面高亮 125 dbar，读数切到该层绝对盐度，下一个问题会使用这个选区。
2. 输入 `@`，用方向键和 Enter 插入采样引用，然后问「和 250 dbar 相比，哪一段盐度变化最大？请引用原始读数」。也可直接在输入框粘贴截图。文字、工具动作和基座需要你确认的操作归在同一轮。回复引用可定位回观测。
3. 在右侧选 250 dbar，排除这个盐度值。五个有效相邻区间减少到三个，温度的五个区间仍可用。继续追问「我的修改影响哪两个区间？」或从顶部历史恢复这段会话。

可用 `--domain embodied`、`--domain science` 或 `--domain logic` 更换启动页。需要亲自在浏览器里操作项目 shell 时加 `--terminal`，打开终端打印的完整地址。[启动参数与数据存储](prototype/BRIDGE.md)

## 适合现场演示的四个案例

| 工作空间 | 在对话或图上操作 | 看什么 |
|---|---|---|
| [海洋温盐剖面](prototype/index.html) | 选择 250 dbar 的绝对盐度，排除后恢复；用 `/compare on` 叠加参考线 | 深度、原始读数、决定与有效梯度联动。[GSW 示例数表](https://teos-10.org/pubs/gsw/html/gsw_stabilise_SA_CT.html) |
| [恒星差分测光](prototype/science/index.html) | `/exposure F06` 定位曝光，`/exclude` 剔除这帧 | 教学序列的凌星深度从 −1.000% 变为 +2.000%，曲线、汇总 CSV 和检查项同步更新 |
| [具身搬运](prototype/embodied/index.html) | `/block D5` 移动挡块，`/replan` 重算，在时间线预演并确认、单步执行 | B 箱原先的 10 步路线失效，新路线需要 14 步；可查看实际执行回执 |
| [形式逻辑](prototype/logic/index.html) | `/row 01` 定位反例，`/premise +H3` 采用补充前提 | 真值行和证明结果同步改变，原先的反例不再满足前提 |

海洋使用 GSW 文档提供的输入数表；测光使用本地可重新生成的教学数据；搬运使用二维确定性仿真。科学桌面的示例实现了一个可复算任务，完整 OSWorld-Science 虚拟机集成属于后续工作。

## 研究与实现

[产品案例索引与原始来源](research/product-cases.md) · [三个领域的交互设计](research/domain-designs.md) · [模板库](prototype/library.html) · [商业产品与组件实现对照](prototype/templates.html) · [DeepSeek Harness 与本版会话机制](prototype/BRIDGE.md) · [验收与复跑](CASES-VALIDATION.md) · [桌面截图](preview.png) · [手机截图](mobile.png)
