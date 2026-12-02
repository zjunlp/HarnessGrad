# 四域演示验收

[案例总览](prototype/cases.html) · [现场演示顺序](README.md) · [本机桥接与验证条件](prototype/BRIDGE.md)

## 验证的范围

| 工作台 | 实际验证 |
|---|---|
| 海洋观测 | 回归原有海洋 API、剖面采样、排除断点和独立变量处理。[原版浏览器验收](VALIDATION.md) |
| 具身搬运 | 真实 Firefox 操作了目标切换、场景变更、旧计划失效、预演、单步、连续与暂停。B 箱旧路线第 5 个动作会进入 D5，修改后重新规划 14 步；执行结束的交付记录可回查对应计划。[仿真回归](tests/embodied.test.cjs) · [仿真运行截图](prototype/embodied/preview.png) |
| 科学桌面 | 在 Firefox 中从质量检查定位 F06，对照源表、光变曲线和汇总文件，剔除并恢复后分别得到 +2.000%、−1.000%。另外用归算脚本从原始教学 CSV 生成文件，用 Python 从电子计数独立复算。[产物复现](prototype/science/README.md) |
| 形式逻辑 | 真值表、前提选择、反例定位和不相容前提均有独立检查。两道题全部 24 种前提组合，浏览器算法与 Python 工具逐行核对前提、结论与反例。[真值行交叉检查](tests/test_logic_case.py) |

## 复跑

从包含本目录的工作区运行。Python 测试会调用本机 Node，从真实前端领域模型获取未修改的快照，再经请求处理器与真实标准输入输出 MCP 子进程验证。模型回复部分使用命令行替身，测试不消耗模型额度。

```bash
python3 -I -B -m unittest discover -s HMI/tests -p 'test_*.py' -v
node --test HMI/tests/*.test.cjs
```

Codex CLI 实际读取了三个新增领域的 MCP 注册，Claude Code 的原生 MCP 握手也已列出各域工具。当前运行沙箱的回环监听返回 `Operation not permitted`，未进行需要在线模型的端到端问答。[多领域桥接测试](tests/test_case_mcp.py)

四个入口和缩略图在 Firefox 的 1440 px 与 390 px 宽度下均正常；三张新增工作台也在这两个宽度完成了实际操作。逻辑页另外验证了切换到链式蕴涵、删除一条前提、定位新反例和离线发送提示。共享交接面板以模拟 HTTP 响应验证过期快照、有效引用回跳、未知引用保留为文字、错误领域回执拒收，以及等待期间避免重复提交。
