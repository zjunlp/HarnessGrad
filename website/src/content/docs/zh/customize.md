---
title: 定制 Harness
description: 用领域任务打磨 Harness，把它做成用户能试用的智能体，再根据反馈提出改动。
---

## 用领域任务开发和验证

如果领域基准只提供测试集，把它留到最后评测。根据领域资料另编开发题，写清楚每题怎样才算答对。用训练题定位问题，再用独立的验证题选择候选版本。

从基座 Harness 开始，在[插件库](https://github.com/zjunlp/HarnessGrad/blob/main/docs/harness-plugins.md)中选择兼容组件。如果任务需要调整工具、指令或控制流程，可以直接修改候选版本的源文件。完整流程见[领域定制指南](https://github.com/zjunlp/HarnessGrad/blob/main/docs/domain-customization.md)。

### 在本机试用

在 HarnessGrad 仓库中运行以下命令。

~~~bash
python -m pip install .
harnessgrad customize --help
~~~

要起草或导入任务包，可以选择已有的运行记录目录，启动 Console 后打开定制工作区。已有候选版本也可以在 Harness 编辑器中打开。要根据一条具体反馈修改候选版本，先选取相关文件，生成并审阅差异，再用开发题检验改动。参见[工作台指南](https://github.com/zjunlp/HarnessGrad/blob/main/console/WORKBENCH.md)和[改动提案指南](https://github.com/zjunlp/HarnessGrad/blob/main/docs/customization.md)。

## 把 Harness 做成用户能试用的智能体

选一项值得展示的领域能力，给它配上交互界面和示例问题，让用户既能看到答案，也能查看判断答案所需的证据。例如，Ocean Harness 让读者提出海洋科学问题，并沿着回答中的引用查看资料。设计智能体的交互方式时，也可以参考 PenguinHarness。[Ocean Harness 演示](https://github.com/zjunlp/HarnessGrad#customize-harness) · [PenguinHarness](https://github.com/Prism-Shadow/penguin-harness)

## 测试时演化

把 Harness 交给用户使用后，一条会话纠正就可能指出哪条指令或哪个技能需要调整。小绿的示例展示了怎样选取反馈，并在本地个人工作台审阅改动提案。[查看测试时演化指南](test-time-evolving/)
