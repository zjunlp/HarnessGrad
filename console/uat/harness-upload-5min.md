# 五分钟上传一个 harness

这份示例只走本地 mock，不代表 benchmark 结果。

## 1. 先运行两个示例

```bash
printf '{"task_id":"demo","goal":"Write an answer."}\n' >/tmp/task.json
bash examples/bash-harness/run.sh --task /tmp/task.json --workdir /tmp/bash-result
HG_AGENT_BACKEND=mock python3 examples/python-react-harness/agent.py \
  --task /tmp/task.json --workdir /tmp/python-result
```

两个目录都会有 `answer.txt` 和 `trace.jsonl`。入口形状都是：

```text
<entrypoint> --task <task.json> --workdir <dir>
```

## 2. 打包并检查

```bash
tar -czf /tmp/bash-harness.tar.gz -C examples/bash-harness .
python3 tools/validate_harness.py examples/python-react-harness --smoke
```

入口一律以 `<python> <entrypoint>` 启动（`eval/run/runner.py`），所以 shell 入口会被当成 Python 解析并在第一行报 `SyntaxError`，`--smoke` 与真实运行都一样。`examples/bash-harness` 因此带一个 `run.py` 转接壳，真正的 harness 仍是 `run.sh`；手工验收仍然直接跑 shell：

```bash
bash examples/bash-harness/run.sh --task /tmp/task.json --workdir /tmp/bash-result
```

## 3. 启动 mock 提交服务

前端尚未构建时，从仓库根目录运行 `npm --prefix console/frontend ci` 和 `npm --prefix console/frontend run build`。

```bash
python3 console/uat/mock_submissions.py --port 4471
```

打开 [本机模拟提交页](http://127.0.0.1:4471/submit.html)，选择 `demo-valid` 和 `/tmp/bash-harness.tar.gz`。点击「核对提交」，在确认框中点击「上传并进入队列」，随后观察状态直到出分。页面和接口都由同一个模拟服务提供。刷新回执链接可恢复这次提交的状态。

页面显示的 mock `submission_id` 是服务本地的接口演示标识，例如 `sub-20261101T000000Z-1234abcd`；它不代表 benchmark 分数。`demo-invalid` 会显示 invalid 警告，`demo-unavailable` 会保持禁用。

真实服务仍是内网/邀请制。上传前先阅读 `docs/harness-submission-api.md` 和 `docs/writing_a_harness.md`。
