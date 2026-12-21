import { useEffect, useRef, useState } from 'react';
import type { DeliveryEvaluation } from '../../../../../customization/src/delivery-field';
import type { Harness, Run } from '../../../../../customization/contract';
import { ApiError, asRecord, postJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import { usePollingResource } from '../../core/resources';
import { harnessName, isHarness, legacyHarness } from './answerHarness';
import { AnswerConfiguration } from './AnswerConfiguration';
import { DeliveryTryout } from './DeliveryTryout';
import { AdviceRisks } from './AdviceRisks';
import { runsPath, settingsSaved } from './service';
import { reserveWorkbenchTab } from './workbenchTab';

type Action = 'open' | 'stop';
type Active = {
  sha256: string;
  harnessVersion: string;
  disk: 'verified' | 'changed' | 'no_dependencies' | 'no_harness' | 'no_codex';
};
type Status = {
  state: 'stopped' | 'running' | 'starting' | 'unavailable';
  active?: Active;
  sidebar?: string;
  direct?: boolean;
  suggested?: string;
  sidebars?: { key: string; title: string; digest: string }[];
  evaluation?: DeliveryEvaluation & { sha256: string };
  code?: string;
  model?: string;
  comparison?: import('../../../../../customization/src/delivery-contract').DeploymentComparison;
  taskEnvironment?: 'tools' | 'external' | 'both';
};
const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function DeliveryWorkbench({ run }: { run: Run }) {
  const { t } = useI18n();
  const digest = run.delivery?.archiveSha256;
  const report = run.delivery?.report;
  const harness = run.harness ?? legacyHarness;
  const isolatedAllowed = run.operationPermissions
    ? run.operationPermissions.isolatedUse.allowed
    : (run.stage === 'ready' && Boolean(run.downloadUrl?.startsWith('/api/customization/')));
  if (!isolatedAllowed || run.stage !== 'ready' ||
      !isHarness(harness) || report?.target.harness !== harness ||
      !isDigest(digest) || report.archiveSha256 !== digest) return null;
  if (typeof window !== 'undefined' && !['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)) {
    return <p className="text-muted">{t('To use the workbench or simulate a business task, open Console on the same machine via localhost.',
      '请在运行 Console 的机器上通过 localhost 打开此页，使用工作台或模拟业务试用。')}</p>;
  }
  return <Workbench key={run.id + '/' + digest} id={run.id} archiveSha256={digest} harness={harness}
    hasMcp={report.entries.some(e => e.kind === 'mcp')} verified={run.delivery?.status === 'ready'} />;
}

type Props = { id: string; archiveSha256: string; harness: Harness; verified: boolean; hasMcp: boolean };

function PackagedVersion({ evaluation: e }: { evaluation: DeliveryEvaluation }) {
  const { t } = useI18n();
  const next = {
    trial: t('Limited trial only', '仅建议有限试用'), use: t('Conditional use', '建议按条件使用'),
    avoid: t('Hold off on use', '建议暂不使用'), multiple: t('Multiple conditional recommendations', '按不同条件有多条使用意见'),
    undecided: t('Future use undecided', '后续使用未定'),
  };
  const change = {
    replace: t('Switch to candidate', '建议换用候选版'), retain: t('Keep original', '建议保留起始版'),
    split: t('Use by circumstance', '建议按条件分开使用两版'), multiple: t('Multiple conditional replacement views', '按不同条件有多条换版意见'),
    undecided: t('Replacement undecided', '是否替换起始版未定'),
  };
  const isActive = (item: { validity?: string }) => !item.validity || item.validity === 'valid';
  const scopedReuse = (e.reuseChoices ?? []).filter(item =>
    isActive(item) && (item.condition || (item.side === 'candidate' ? e.reuse === 'multiple' : e.originalReuse === 'multiple')),
  );
  const scopedReplacement = (e.replacementChoices ?? []).filter(item =>
    isActive(item) && (item.condition || e.replacement === 'multiple'),
  );
  const count = e.passed + e.failed + e.unverified + e.missing;
  return <p id="workbench-version" className="text-xs text-muted">
    <strong className="text-ink">{t(`Candidate version ${e.version}`, `候选第 ${e.version} 版`)} · {next[e.reuse]} · {change[e.replacement]}</strong>
    {e.originalReuse && <span className="block">{t('Starting version', '起始版')} · {next[e.originalReuse]}</span>}
    {scopedReuse.map((item, i) => <span key={'r-' + i} className="block">
      {item.side === 'candidate' ? t('Candidate', '候选版') : t('Starting version', '起始版')}
      {item.condition ? ` (${item.condition})` : ''} · {next[item.action]}
    </span>)}
    {scopedReplacement.map((item, i) => <span key={'p-' + i} className="block">
      {t('Replacement', '换版')}{item.condition ? ` (${item.condition})` : ''} · {change[item.action]}
    </span>)}
    <AdviceRisks evidence={e} />
    {' '}{t(`Across ${count} first attempts, ${e.passed} passed, ${e.failed} failed, ${e.unverified} unverified, ${e.missing} missing.`,
      `候选版首答共 ${count} 项。系统判定通过 ${e.passed} 项，未通过 ${e.failed} 项，另有 ${e.unverified} 项未核实、${e.missing} 项缺测。`)}
    {t(` For this batch, the reviewer recommended ${e.ready + e.reviewed} for use, put ${e.hold} on hold and left ${e.open} undecided.`,
      `本批首答建议可用 ${e.ready + e.reviewed} 份，暂缓 ${e.hold} 份，未确认 ${e.open} 份。`)}
    {e.reviewed > 0 && t(` This includes ${e.reviewed} unverified submissions cleared by the reviewer. They do not count as system passes.`,
      `未核实项中有 ${e.reviewed} 项经验收者补核后建议可用，不计入系统通过数。`)}
    {e.reviewedPairs && t(` The recommendation includes ${e.reviewedPairs} comparison${e.reviewedPairs === 1 ? '' : 's'} that required reviewer checks.`,
      `换版建议中有 ${e.reviewedPairs} 组同题对照依靠验收者补核才有结论。`)}
    {e.repeats > 0 && t(` Results from ${e.repeats} repeat attempts are separate.`, `候选版同题复测 ${e.repeats} 项另计。`)}
    {!e.original && t(' The original was not tested.', '本轮未测起始版。')}
    {t(' See the acceptance report for conditions.', '适用条件请查看验收报告。')}
  </p>;
}

function Installation({ active, harness, mismatch }: { active: Active; harness: Harness; mismatch: boolean }) {
  const { t } = useI18n();
  const { sha256, harnessVersion, disk } = active;
  const codex = harness === 'codex';
  const check = disk === 'verified' ? t('Verified', '通过')
    : disk === 'changed' ? t('Files differ from the delivery', '文件与交付记录不一致')
    : disk === 'no_dependencies' ? t('Interpreter or dependencies unavailable', '解释器或组件依赖不符合要求')
    : disk === 'no_harness' || disk === 'no_codex' ? t('Required harness unavailable', '指定版本的底座不可用')
    : t('Unconfirmed', '未确认');
  return <div id="workbench-installation" className="grid gap-1 text-xs text-muted">
    <p className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <span>{t('Version at launch', '启动版本')} <strong className="text-ink">{harnessVersion}</strong></span>
      {isDigest(sha256) && <code>SHA-256 {sha256.slice(0, 12)}…</code>}
      <span className={disk === 'verified' ? undefined : 'text-warn'}>{t('Last disk check', '本次磁盘检查')} {check}</span>
    </p>
    {mismatch ? <p className="text-warn" role="alert">{isDigest(sha256)
      ? t('This workbench was started from a different package. Stop it before opening the current delivery.',
        '工作台启动时的交付包与当前交付包不同。请先停止旧版本，再打开当前交付包。')
      : t('Cannot identify the running package. Refresh the status.', '无法确认启动时的交付包，请刷新状态。')}</p>
      : <p>
        {codex ? t('Codex uses a read-only copy of the components verified at launch.',
          'Codex 使用启动时已核验的只读组件副本。')
          : t('The installation is checked before each message. A failed check blocks the next task.',
            '每次发送前都会核对安装目录，检查未通过时会阻止任务运行。')}
        {disk !== 'verified' && <strong className="font-medium text-warn">{t(
          ' You can reopen to view conversations and download files. Restore the verified installation before a new launch.',
          '可重新打开查看会话、下载文件。下次启动前请恢复与交付记录一致的安装环境。')}</strong>}
      </p>}
  </div>;
}

function Workbench({ id, archiveSha256, harness, verified, hasMcp }: Props) {
  const { t } = useI18n();
  const name = harnessName(harness);
  const [direct, setDirect] = useState(false);
  const [sidebar, setSidebar] = useState<string>();
  const [action, setAction] = useState<Action>();
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const path = runsPath + '/' + encodeURIComponent(id) + '/workbench';
  const status = usePollingResource<Status>(path, 2000, {
    enabled: !action,
    shouldPoll: (data, failure) => !failure && data?.state === 'starting',
  });
  useEffect(() => {
    window.addEventListener(settingsSaved, status.refresh);
    return () => {
      window.removeEventListener(settingsSaved, status.refresh);
      request.current?.abort();
    };
  }, [status.refresh]);

  // Only display known diagnostics. Never echo an unexpected response or launch URL.
  function diagnostic(code: unknown) {
    switch (code) {
      case 'not_built': return t('Build the workbench on this machine, then retry.', '请先在本机构建工作台，然后重试。');
      case 'blocked': return t(
        'Launch is blocked by an active material revocation or failed required supplemental check on this package.',
        '当前版本存在生效的材料撤权或同包补验失败限制，已阻止启动。');
      case 'outbound_blocked': return t(
        'Current outbound policy prohibits sending requests to the remote answer model.',
        '当前外发策略已禁止向远端答题模型发送请求。');
      case 'failed_checks': return t(
        'Resolve failed build, installation, terminal or permission checks in the delivery report, then retry.',
        '请先处理交付报告中失败的构建、安装、终端或权限检查，再重试。');
      case 'no_dependencies': return t(
        'Check the local interpreter and component dependencies against the delivery lock. Provide the required Python packages in the directories specified by HG_CUSTOMIZATION_SKILL_PACKAGES.',
        '请按交付锁检查本机解释器和组件依赖，所需的 Python 包需在 HG_CUSTOMIZATION_SKILL_PACKAGES 中提供。');
      case 'no_size':
      case 'no_disable_userns':
      case 'no_bwrap_features': {
        const flags = code === 'no_size' ? '--size' : code === 'no_disable_userns' ? '--disable-userns'
          : t('--size and --disable-userns', '--size 和 --disable-userns');
        return t(
          `Bubblewrap lacks ${flags}. Upgrade Bubblewrap or set HG_BWRAP_BIN to the absolute path of a compatible executable, then restart the customization service.`,
          `当前 Bubblewrap 不支持 ${flags}。请升级 Bubblewrap，或将 HG_BWRAP_BIN 设为兼容版本的可执行文件绝对路径，再重启定制服务。`,
        );
      }
      case 'no_codex':
      case 'no_harness': return t(`Check the ${name} version used for this delivery and the sandbox.`,
        `请检查交付时使用的 ${name} 版本和隔离环境是否可用。`);
      case 'wrong_model': return t(`Check the answer model, API protocol for ${name} and reasoning effort in Settings.`,
        `请在设置中检查答题模型、${name} 的接口协议和思考强度。`);
      case 'unsupported': return t('This delivery cannot run in the workbench.', '此交付版本无法在工作台运行。');
      case 'changed': return t('Check the package, installed components and dependencies for changes. Your project is preserved.',
        '请核对交付包、已安装的组件和依赖是否变化。原项目已保留。');
      case 'startup_failed': return t('Startup failed. Check the sandbox and workbench build.', '启动失败，请检查隔离环境和工作台构建。');
      default: return t('Check the local customization service and try again.', '请检查本机定制服务后重试。');
    }
  }
  const data = status.error ? undefined : status.data;
  const state = data?.state;
  const running = state === 'running';
  const selected = data?.active ? data.sidebar ?? '' : sidebar ?? data?.suggested ?? '';
  const starting = state === 'starting';
  const active = running || starting ? data?.active : undefined;
  const mismatch = !!active && active.sha256 !== archiveSha256;
  const evaluation = !mismatch && data?.evaluation?.sha256 === archiveSha256 ? data.evaluation : undefined;
  const environment = mismatch ? undefined : data?.taskEnvironment;
  const trialResources = environment === 'tools' ? t('read-only task tools in /tools', '只读任务工具（/tools）')
    : environment === 'external' ? t('external task components', '外部任务组件')
    : environment === 'both' ? t('read-only task tools in /tools and external task components', '只读任务工具（/tools）和外部任务组件')
    : undefined;
  const busy = !!action || status.loading || status.refreshing;
  const missingSidebar = !!selected && !data?.sidebars?.some(item => item.digest === selected);
  const canOpen = !busy && !mismatch && (running || (state === 'stopped' && !missingSidebar));
  const canStop = !busy && (running || starting) && (!active || isDigest(active.sha256));
  const description = [evaluation && 'workbench-version', active && 'workbench-installation', trialResources && 'workbench-scope'].filter(Boolean).join(' ');
  const unavailable = !status.loading && !running && !starting && state !== 'stopped';
  const code = status.error instanceof ApiError ? asRecord(status.error.payload)?.code : data?.code;

  async function change(next: Action) {
    if (request.current || !(next === 'open' ? canOpen : canStop)) return;
    if (next === 'stop' && !window.confirm(mismatch ? t(
      'Stop the previous workbench? This interrupts its active tasks. Its project and conversations will be kept.',
      '确认停止旧版本的工作台？正在执行的任务会中断，原项目和会话会保留。') : t(
      'Stop the workbench? This interrupts active tasks. Your project and conversations will be kept.',
      '停止工作台会中断正在执行的任务，项目和会话会保留。确认停止？'))) return;
    const tab = next === 'open' ? reserveWorkbenchTab(t('Opening workbench…', '正在打开工作台…')) : undefined;
    if (next === 'open' && !tab) {
      setError(t('Allow pop-ups for Console and try again.', '请允许 Console 打开新标签页后重试。'));
      return;
    }
    const controller = request.current = new AbortController();
    setAction(next);
    setError('');
    try {
      const { signal } = controller;
      const target = next === 'stop' && active ? active.sha256 : archiveSha256;
      const result = await postJson<Status & { url?: string }>(path, { action: next, archiveSha256: target, ...(next === 'open' && !running && data?.sidebars && { sidebar: selected, direct: !!selected && direct }) },
        { signal, cache: 'no-store', redirect: 'error' });
      signal.throwIfAborted();
      const confirmed = next === 'stop' ? result?.state === 'stopped' : result?.state === 'running' &&
        (!result.active || result.active.sha256 === archiveSha256) && tab?.navigate(result.url);
      if (!confirmed) {
        tab?.close();
        setError(t('Could not confirm the action. Check the status and retry.', '操作未确认，请核对工作台状态后重试。'));
      }
    } catch (reason) {
      tab?.close();
      if (!controller.signal.aborted) setError(diagnostic(reason instanceof ApiError && asRecord(reason.payload)?.code));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) {
        setAction(undefined);
        status.refresh();
      }
    }
  }

  return <section id="customization-workbench" className="grid min-w-0 gap-2 rounded-lg bg-inset p-3">
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="font-semibold">{name} {t('workbench', '工作台')}</h3>
      <span role="status" className={running && !busy && !mismatch && (!active || active.disk === 'verified')
        ? 'badge badge--ok' : 'text-xs text-muted'}>
        {action === 'stop' ? t('Stopping…', '正在停止…') : action === 'open' ? t('Opening…', '正在打开…')
          : busy ? t('Checking…', '正在检查…') : starting ? t('Starting…', '正在启动…') : unavailable ? t('Unavailable', '暂不可用')
          : running ? t('Running', '运行中') : t('Stopped', '已停止')}
      </span>
      {data?.sidebars && <label className="flex items-center gap-2 text-xs">
        {t('Domain sidebar', '领域侧栏')}
        <select className="rounded-md border bg-surface p-1" value={selected} disabled={busy || !!active}
          onChange={event => { setSidebar(event.target.value); setDirect(false); }}>
          <option value="">{t('Chat only', '仅会话')}</option>
          {missingSidebar &&
            <option disabled value={selected}>{t('Package unavailable', '绑定包不可用')}</option>}
          {data.sidebars.map(item => <option key={item.digest} value={item.digest}>{item.title} · {item.key}</option>)}
        </select>
      </label>}
      {selected && !missingSidebar && <label className="flex items-center gap-1 text-xs">
        <input type="checkbox" disabled={busy || !!active} checked={active ? !!data?.direct : direct}
          onChange={event => setDirect(event.target.checked)} />
        {t('Allow direct sidebar edits', '允许 Agent 直接修改侧栏内容')}
      </label>}
      <div className="ms-auto flex flex-wrap gap-2">
        <DeliveryTryout id={id} archiveSha256={archiveSha256} name={name} diagnostic={diagnostic} />
        <button type="button" className="btn btn--sm" id="workbench-refresh" disabled={busy}
          onClick={() => { setError(''); status.refresh(); }}>
          {unavailable ? t('Retry', '重试') : t('Refresh status', '刷新状态')}
        </button>
        {(running || starting) && <button type="button" className="btn btn--sm" disabled={!canStop} onClick={() => void change('stop')}>
          {mismatch ? t('Stop previous workbench', '停止旧版本') : t('Stop workbench', '停止工作台')}
        </button>}
        {!unavailable && <button type="button" className="btn btn--primary btn--sm" disabled={!canOpen}
          aria-describedby={description || undefined} onClick={() => void change('open')}>
          {running && !mismatch ? t('Reopen workbench', '重新打开工作台') : t('Open workbench', '打开工作台')} <span aria-hidden="true">↗</span>
        </button>}
      </div>
    </div>
    {!mismatch && data?.comparison && <AnswerConfiguration comparison={data.comparison} />}
    {evaluation && <PackagedVersion evaluation={evaluation} />}
    {active && <Installation active={active} harness={harness} mismatch={mismatch} />}
    {trialResources && <p id="workbench-scope" className="text-xs text-muted">
      <strong className="text-warn">{t(`The lightweight package omits the trial’s ${trialResources}. `,
        `轻量包不会挂载试用时的${trialResources}。`)}</strong>
      {t('The workbench supports chat, project files and bundled components. It does not connect to business systems. Follow the delivery instructions to set up the full toolset separately.',
        '工作台支持聊天、项目文件和包内组件，不连接业务系统。完整工具请按交付说明另行准备。')}
    </p>}
    <p className="text-xs text-muted">
      {!verified && <strong>{t('Delivery checks are incomplete. ', '交付验证尚未全部通过。')}</strong>}
      {t('Chat in a separate project in the workbench or simulate a single business task with mock data. Sending a message shares context with the current answer model',
        '工作台支持在独立项目中连续对话。模拟业务试用每次用模拟数据执行一个任务。发送消息时，会话上下文将交给当前答题模型')}
      {!mismatch && typeof data?.model === 'string' && <strong className="ms-1 text-ink">{data.model}</strong>}
      {t(' and may incur charges. Keep the workbench link private.', '，并可能产生费用。工作台仅限本机使用，请勿分享链接。')}
    </p>
    {hasMcp && <p className="text-xs text-muted">{t(
      `${name} can call the bundled MCP tools in isolation without further prompts.`,
      `${name} 可在隔离环境中直接调用包内 MCP 工具，无需逐次确认。`)}</p>}
    {(unavailable || error) && <p role="alert" className="text-xs text-bad">
      {unavailable ? diagnostic(code) : error}
      {unavailable && code === 'not_built' && <code className="ms-2 select-all">cd customization/workbench &amp;&amp; npm ci &amp;&amp; npm run build</code>}
    </p>}
  </section>;
}
