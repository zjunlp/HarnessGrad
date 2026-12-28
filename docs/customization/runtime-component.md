# 任务环境里的只读工具和依赖

管理员可以把一组工具、脚本和数据登记为 `runtime`，让多个[任务环境](environments.md)复用。每次作答在终端里看到自己的只读副本。登记和运行都在本地完成，无需模型、联网安装或下载包。服务端只接受已登记的环境 ID。

准备一台 Linux 主机、Node.js 26、标准的 `/usr/lib` 布局和可用的用户命名空间。下面的验收还需要 `/usr/bin/python3` 和支持 `--disable-userns` 及 `--size` 的 Bubblewrap。若默认启动器不兼容，先把 `HG_BWRAP_BIN` 设为可信版本的绝对路径。

## 登记一个查询库存的工具

在仓库根目录执行下列命令。示例用新建的临时目录演示完整流程。长期使用时，把它换成服务账号专用、位于定制状态目录之外的持久目录。不要直接复制个人主目录、完整虚拟环境或未经检查的项目树。

```bash
export demo="$(mktemp -d)"
export cli="$PWD/customization/tools/runtime-component.ts"
mkdir "$demo/app"
printf '42\n' > "$demo/stock.txt"
cat > "$demo/app/query.py" <<'PY'
from pathlib import Path
folder = Path(__file__).parents[1]
print(int((folder / 'deps' / 'stocklist').read_text()))
PY
node "$cli" hash "$demo/app"
node "$cli" hash "$demo/stock.txt"
```

审核文件后生成一份本机配置。工具读取与入口相邻的依赖目录。验收需要进程正常退出且标准输出与 `expected` 的 UTF-8 字节完全一致，包括最后一个换行符。

```bash
node --input-type=module <<'JS'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const { demo, cli } = process.env
function pin(source) {
  const result = execFileSync(process.execPath, [cli, 'hash', source], { encoding: 'utf8' })
  return { source, sha256: JSON.parse(result).sha256 }
}
const config = {
  ...pin(demo + '/app'), version: '1.0.0', runtime: 'python', entry: 'query.py',
  dependencies: [{ name: 'stocklist', ...pin(demo + '/stock.txt') }],
  probe: { args: [], expected: '42\n' }
}
const environments = [{
  id: 'inventory', title: '库存查询',
  components: [{ id: 'supply', type: 'runtime', config }]
}]
writeFileSync(demo + '/supply.json', JSON.stringify(config), { mode: 0o600 })
writeFileSync(demo + '/profiles.json', JSON.stringify({ environments }), { mode: 0o600 })
JS
node "$cli" lock supply "$demo/supply.json"
node "$cli" verify supply "$demo/supply.json"
export HG_CUSTOMIZATION_ENVIRONMENTS="$demo/profiles.json"
```

服务使用该环境变量启动后，在定制案例中选择 `inventory`。若已有注册表，请把该环境合并到已有的 `environments` 数组，保留其他配置。模型会收到命令 `/bin/python3 -EBS /tools/supply/payload/query.py` 和依赖路径 `/tools/supply/deps/stocklist`。其他组件可在注册顺序中引用这个只读挂载。演示用的两个配置文件都留在本机，不随交付包发送。

### 配置与运行约束

| 配置项 | 规则 |
| --- | --- |
| `source`、`sha256` | 本机文件或目录的规范绝对路径及 `hash` 输出的小写摘要。每个依赖单独固定。 |
| `version` | 面向收件人的版本标签。以字母或数字开头，可以包含点、加号、下划线和短横线。 |
| `runtime` | `python` 使用 `/bin/python3 -EBS`，`node` 使用 `/bin/node`，`native` 直接运行带执行位的程序，`data` 仅提供只读路径。 |
| `entry` | 目录内的相对文件名。提供目录形式的程序时必填。单文件直接挂载成 `payload`，省略此项。 |
| `dependencies` | 可选的 `{ name, source, sha256 }` 数组。名称唯一，组件 ID 和依赖名都以小写字母开头，后面可用小写字母、数字、下划线和短横线。 |
| `probe` | 可选的本地验收，字段为字符串数组 `args`、预期标准输出 `expected` 及可选的字符串 `stdin`。`data` 不执行验收。 |
| `produce` | 可选的任务交付物相对路径，如 `result.txt`。需把它列为案例交付物。工具通过受管 `run` 调用返回的标准输出须与该文件逐字节相同。`data` 不提供此项。 |

每次开工前重新核对文件并复制到独立临时目录，结束前复核副本。摘要覆盖按文件名排序、深度优先遍历的相对路径、目录、文件内容摘要和执行位。即使只有一个文件，也请用 `hash` 命令计算。锁还绑定组件 ID、版本、入口、依赖名、Linux 架构，以及适用的解释器版本和二进制摘要。变更后需重新审核并更新配置。可从封存证据核对此次执行使用的依赖。

目录树限普通文件和目录，名称使用 ASCII 字母、数字及 `_@.+-`，首字符限字母、数字或 `_@`。链接、隐藏文件、空树、凭据文件名、特殊权限及所有人可写的文件会被拒绝。外部依赖按原布局放在 `/tools/<id>/deps/<name>`，不会自动加入搜索路径。使用模块时可在程序内相对入口定位受控目录。系统库、内核、外部服务和未声明的依赖不随锁固定。原生程序需要兼容的架构和 ABI，请在目标主机重新验收。

验收和受管调用在隔离进程中进行，清空环境变量，禁用外网，程序及依赖只读。临时目录大小、单路输出上限和进程超时分别使用 `HG_CUSTOMIZATION_ANALYSIS_SCRATCH_MIB`、`HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES`、`HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS`。临时目录默认为 64 MiB，单路输出默认采用 Node 的二进制流缓冲区大小。未设置超时时仅受上层取消或截止时间控制。单独运行 CLI 时可用正整数毫秒数指定超时。

未配置 `probe` 时只检查运行时完整性，记录中的 `probe` 为 `not-configured`。离线 `verify` 只验证声明的工具和探针。环境目录的 `capabilities` 说明组件提供只读数据、终端命令或受管 `run` 工具。查询目录不会运行探针，也不会公开本机来源和探针参数。

未配置 `produce` 时，组件的 `verifies` 为 `integrity`，启动探针通过也只证明运行时就绪。例如，要求读取挂载文件中的数字时，请另外提供正文期望或评分判项。仅有非空答复和环境就绪记录时，任务结果保留为未核实。若用户只需核对环境完整性，可在 API 的 `fileTask` 中指定 `"environmentRequirement": "integrity"`，不需要正文时再指定 `"reply": "optional"`。

配置 `produce` 后，组件的 `verifies` 为 `artifact`。匹配的调用摘要可以核实文件来自本次受管命令。交付文件内容仍按对应的参考文件或路径判项核对。

### 调用受管命令和处理错误

要在上面的库存示例中启用 `run`，先在组件的 `config` 里加上 `"produce": "result.txt"`，并在任务交付清单中声明 `result.txt`。答题者可以在终端执行下列命令。先写临时文件，等命令成功后再覆盖交付文件。

```bash
/bin/node /run/task-client.mjs env supply run '{"args":[]}' --bytes > /tmp/stock-result &&
  cat /tmp/stock-result > /work/result.txt
```

省略 `--bytes` 时，标准输出中的 JSON 在成功时含 `dataBase64` 和公开操作事实 `facts`，工具拒绝调用时含 `error` 和 `facts`。使用 `--bytes` 时，客户端只将解码后的原始字节写到标准输出，失败诊断写到标准错误。两种模式失败时都以非零状态退出。客户端发现 JSON 语法错误会在发送请求前退出，平台不会记录一次工具调用。

平台记录受管调用的成功状态、耗时和原因码，保留参数和结果的摘要。调用记录不包含原始命令行、标准输入或程序的标准错误。

| `facts.reason` | 处理方式 |
| --- | --- |
| `invalid_input` | 检查 `args` 是否为字符串数组、可选的 `stdin` 是否为文本。 |
| `command_failed` | 根据返回的退出码检查参数、输入和依赖。 |
| `command_output_limit` | 减少单次输出量，包括程序写到标准错误的内容。 |
| `command_timeout`、`command_signalled` | 检查单次工作量和资源占用。 |

若 `facts.recovery` 含 `run`，可修正输入后重新调用。受管进程只写临时空间，`facts.effect` 为 `none` 时仍可能已生成合格的输出。系统将交付文件与成功受管调用的标准输出逐字节核对，直接运行脚本无法获得这份调用记录。业务答案是否正确还需要独立的内容验收。

## 交付与离线还原

[定制交付](delivery.md)的轻量包在 `manifest.json` 的 `taskEnvironments[].runtimes` 中保存公开锁。下面的独立工具默认也仅导出锁。

```bash
node "$cli" export supply "$demo/supply.json" "$demo/lock-only"
```

管理员确认**程序及全部依赖**的分发授权后，可以单独生成带文件的离线目录。应用真实授权时，先核对 `lock` 给出的整份锁的顶层 `sha256`，填写需要随包提供的完整公开许可说明。以下示例只适用于上面自行创建的样例。授权只在导出进程生效。

```bash
grant="$(node --input-type=module <<'JS'
import { readFileSync } from 'node:fs'
const { sha256 } = JSON.parse(readFileSync(process.env.demo + '/lock-only/manifest.json', 'utf8'))
console.log(JSON.stringify({ 'runtime:supply': { sha256, notice: 'Local example. Redistribution permitted.' } }))
JS
)"
HG_CUSTOMIZATION_REDISTRIBUTION="$grant" node "$cli" export supply "$demo/supply.json" "$demo/media" --include > "$demo/receipt.json"
cat "$demo/receipt.json"
```

保留目录结构和执行位。通过可信独立渠道传递收据中的 `bundleSha256`，它绑定公开锁和许可说明。只信任经过审核的分发源，摘要本身无法证明来源。下例在同一台机器上演示离线安装，目标目录必须尚不存在。

```bash
expected="$(node -p 'require(process.env.demo + "/receipt.json").bundleSha256')"
node "$cli" install "$demo/media" "$demo/installed" "$expected"
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs'
import { installedRuntime } from './customization/src/environments/runtime-delivery.ts'
const dir = process.env.demo + '/installed'
const lock = JSON.parse(readFileSync(dir + '/manifest.json', 'utf8'))
const config = installedRuntime(dir, lock)
config.probe = { args: [], expected: '42\n' }
writeFileSync(process.env.demo + '/restored.json', JSON.stringify(config), { mode: 0o600 })
JS
node "$cli" verify supply "$demo/restored.json"
```

安装只复制已核对的程序、依赖、锁及许可说明。新建的 `restored.json` 可用作目标机器注册表中的 `config`。本机绝对路径、私有探针参数与结果由收件人自行配置。新注册表的环境摘要可能因路径或探针配置不同而变化，应以公开运行时锁核对分发内容。卸载前先停用该环境并等待使用中的任务结束，再移除专用安装目录。

**公开范围**包含程序、数据及依赖的全部字节，以及命令入口和依赖名。轻量包只提供公开锁。工具会拦截部分敏感标记，管理员仍须逐项检查来源、文件内容和许可说明，尤其是二进制内嵌的构建路径和凭据。不要将私有测试、服务配置或密钥放入挂载树。程序可读取传给自身的探针输入，探针也应使用合成数据。

排查时先用 `hash` 检查来源和执行权限，再用 `lock` 检查依赖名与固定值。若 `verify` 失败，核对启动器、入口、运行库、探针输入和换行符。错误信息不会回显探针输出。新主机上的解释器或架构不一致时，安装会拒绝写入目标。

## 环境包和独立包

服务端使用与上述 CLI 相同的 `HG_CUSTOMIZATION_REDISTRIBUTION` 授权。管理员需在生成交付报告和下载完整 ZIP 时都提供 `runtime:<id>` 的运行时锁摘要与完整许可说明。每次展开都会回查服务端注册表中的对应工具，并重新核对读到的内容。缺少授权、来源有变、目标平台不符或同名工具的锁互相冲突都会阻止完整导出。已登记的其他组件（如网页服务、仓库和模拟器）需要另行部署，包含这些组件时不提供独立包。

环境包与独立包在 `runtime/tools/<id>/` 提供工具、依赖、`manifest.json`、`LICENSE.txt` 和执行权限清单。对应的运行时锁摘要和离线安装摘要见 `environment.json` 的 `tools`。按可信下载摘要核对完整包后，可把该工具目录作为上文 `install` 的输入，使用对应的 `bundleSha256`。独立包还需要已授权底座。Node 工具须另行授权相同摘要的 `node`，Python 工具依赖用户提供相同摘要的 `/usr/bin/python3` 和对应标准库。

用 `sh start.sh --check` 检查展开文件的校验和及适用的 Python 摘要。正常启动后，底座可以通过 `HG_TASK_TOOLS_ROOT` 定位工具目录。实际命令见包内 `README.md`。展开目录没有服务端的只读挂载和受管调用记录。若程序使用固定的 `/tools` 路径或依赖受管验收，请在目标服务重新登记。

用 `node customization/src/deploy.ts verify environment.zip --format environment --json` 独立复验。验证独立包时使用 `--format standalone`。复验使用受信任的本机底座，按内嵌的轻量清单在内存中重建工具摘要，校验完整 ZIP、文件布局、执行位和适用的解释器，不需要服务器注册表或再分发许可。它不会运行归档内的工具、启动器或私有探针。只复验轻量包时，程序核对其中的公开清单并检查插件安装。复现原业务试验时才需要匹配的任务环境。
