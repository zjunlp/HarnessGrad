import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { Tooltip } from '../../components/primitives/Feedback';
import Select from '../../components/primitives/Select';
import { ApiError, postJson } from '../../core/http';
import { navigate, updateConsoleQuery, useConsoleLocation, useNavigationGuard } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import { closeOnBackdrop, useDialog } from '../../shell/useDialog';
import type { Harness, Run, RunSummary, Status } from '../../../../../customization/contract';
import CustomizationCatalog from './CustomizationCatalog';
import { ContrastPreview, useContrastPreview } from './ContrastPreview';
import { components, incompatibleWith, requiredHarness } from './componentTypes';
import { availableWires, defaultHarness, harnessName, legacyHarness, wireOptions, type ActorWire } from './answerHarness';
import { CaseFields, ReferenceField } from './CustomizationFields';
import { baselines, changeTrial, checkIssue, componentRequest, harnessOptions, inheritedExpectations,
  initialInput, startRequest, unusedTools, type Draft, type Edit } from './customizationInput';
import { beginSubmission, completeSubmission, receipts, type Submission } from './customizationOperations';
import CustomizationSettingsDialog from './CustomizationSettingsDialog';
import ServiceError from './ServiceError';
import { describeSearch } from './searchStatus';
import { thinkingIssue, thinkingLabel } from './modelThinking';
import { needsCriteriaReview } from './customizationState';
import { nativeSearchTested, problem, projectStatusPath, runHref, runsPath, settingsSaved } from './service';

type ComposerProps = Edit & {
  status: ReturnType<typeof useResource<Status>>;
  onCreated: (run: Run) => void;
  onClose?: () => void;
};

export function policyOptions(t: ReturnType<typeof useI18n>['t']) {
  return [
    { value: 'independent', label: t('Independent validation', '独立验证'),
      detail: t('Check for improvement on tasks held back during customization.', '用未参与定制的任务检验改善。') },
    { value: 'specified', label: t('Specified checks', '指定验收'),
      detail: t('Assess only the requirements you provide.', '只核对你给出的验收项和试用预期。') },
    { value: 'repair', label: t('Fix a failure', '修复错误'),
      detail: t('Fix the first failure and preserve prior passes.', '修复首条试用的错误，复查原先通过的任务。') },
    { value: 'trial', label: t('Trial only', '仅试用'),
      detail: t('Compare outputs without extra validation.', '只看试用结果，不追加验收或推荐。') },
  ] as const;
}

export function Models({ config }: { config: Status | Run }) {
  const { t } = useI18n();
  const offline = config.mode === 'offline';
  const model = (label: string, name: string, level: Run['plannerThinkingLevel']) => {
    if (!name || (offline && !level)) return null;
    const strength = level && thinkingLabel(level, t);
    return <span>{label} {name}{strength && t(` (Thinking ${strength})`, `（思考强度 ${strength}）`)}</span>;
  };
  const native = 'search' in config && config.search?.provider === 'native' && describeSearch(config.search, t);
  return <>
    {offline && <span>{t('Offline simulation, no live model calls', '离线模拟，未调用真实模型')}</span>}
    {model(t('Customization', '定制'), config.planner, config.plannerThinkingLevel)}
    {model(t('Answers', '答题'), config.actor, config.actorThinkingLevel)}
    {!offline && native && <Tooltip description={native.detail}><span tabIndex={0}>{native.label} {native.status}</span></Tooltip>}
  </>;
}

const receiptChanged = 'customization-submission-change';
function subscribe(listener: () => void) {
  window.addEventListener(receiptChanged, listener);
  return () => window.removeEventListener(receiptChanged, listener);
}

// Only look up a receipt. The original request may still be in flight when a
// lookup returns 404. Never retry a paid job based on a failed read.
export function SubmissionRecovery({ parentId }: { parentId?: string }) {
  const { t } = useI18n();
  const id = useSyncExternalStore(subscribe, () => receipts().find(row => row.parentId === parentId)?.id);
  const lookup = useResource<{ id: string }>(id ? '/api/customization/operations/' + encodeURIComponent(id) : null,
    { timeoutMs: 8000 });
  if (!id) return null;
  const runId = lookup.data?.id;
  const release = () => {
    completeSubmission(id);
    window.dispatchEvent(new Event(receiptChanged));
  };
  return <div className="flex flex-wrap items-center gap-2 rounded-lg bg-panel p-2 text-sm" role="status">
    <span className="mr-auto">{runId ? t('Your previous request was accepted.', '上次提交已受理。')
      : lookup.loading ? t('Checking previous submission…', '正在核对上次提交…')
        : t('Submission unconfirmed. Retry with the same input to reuse its ID.', '上次提交尚未确认。用相同内容重试会沿用原请求。')}</span>
    {runId ? <button type="button" className="btn btn--sm" onClick={async () => {
      if (await navigate(runHref(runId))) release();
    }}>{t('Open run', '打开该运行')}</button>
      : <button type="button" className="btn btn--sm" disabled={lookup.loading}
        onClick={lookup.refresh}>{t('Check again', '再次核对')}</button>}
    <button type="button" className="btn btn--sm btn--ghost" disabled={lookup.loading} onClick={release}>
      {t('Start fresh next time (may incur charges)', '下次独立新建（可能重复计费）')}
    </button>
  </div>;
}

export default function CustomizationComposer(props: ComposerProps) {
  const { status, onCreated, parent, reuseSkill, omitSkill, clarify = false, onClose } = props;
  const edit = { parent, reuseSkill, omitSkill, clarify };
  const { t } = useI18n();
  const settingsLink = useConsoleLocation().searchParams.get('settings') === '1' && !parent;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [original] = useState(() => initialInput(edit));
  const [draft, setDraft] = useState(original);
  const [confirmed, setConfirmed] = useState<Draft>();
  const [withTrial, setWithTrial] = useState(Boolean(reuseSkill || original.trial || original.expected));
  const [withReference, setWithReference] = useState(Boolean(original.reference));
  const nextCheck = useRef(original.checks.length);
  const contrast = componentRequest(edit, draft.pruneUnusedTools);
  const allowChecks = !contrast && draft.policy !== 'trial';
  const withCheck = allowChecks && draft.checks.length > 0;
  const issue = !contrast && checkIssue(draft);
  const review = clarify && needsCriteriaReview(parent);
  const inherited = !contrast && parent ? inheritedExpectations(original, draft, review) : [];
  const history = useResource<RunSummary[]>(runsPath, { enabled: !!parent && !contrast });
  const tools = omitSkill ? unusedTools(parent?.skills ?? [], omitSkill) : [];
  const [version, setVersion] = useState(parent?.harnessVersion || '');
  const parentHarness = parent ? parent.harness ?? legacyHarness : undefined;
  const [choice, setChoice] = useState<Harness | undefined>(parentHarness);
  const [wireChoice, setWireChoice] = useState<ActorWire>();
  const [pending, setPending] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const goalField = useRef<HTMLTextAreaElement>(null);
  const request = useRef<AbortController | null>(null);
  const leaving = useRef(false);
  const config = status.data;
  const options = harnessOptions(config);
  const initialHarness = parentHarness ?? defaultHarness(options);
  const harness = choice ?? initialHarness;
  const wires = availableWires(options, harness);
  const initialWire = (harness === parentHarness ? parent?.actorWireApi : undefined) ?? wires[0];
  const wire = wireChoice ?? initialWire;
  const label = harnessName(harness);
  const fixed = reuseSkill && parent ? components(parent) : [];
  function incompatibility(target: Harness) {
    const item = incompatibleWith(fixed, target);
    if (!item) return;
    const allowed = harnessName(requiredHarness(item)!);
    return t(item.name + ' requires ' + allowed, item.name + ' 仅支持 ' + allowed);
  }
  const versions = options.find(row => row.id === harness)?.versions ?? [];
  const selected = version || versions[0] || '';
  const choices = parent ? baselines(history.data ?? [], parent, harness, selected) : [];
  const missingBaseline = !!draft.baselineId && !choices.some(row => row.id === draft.baselineId);
  const missing = Boolean(config && !versions.includes(selected));
  const busy = pending || reading;
  const dirty = (Object.keys(draft) as (keyof Draft)[]).some(key => key === 'checks'
    ? draft.checks.length !== original.checks.length || draft.checks.some((row, i) =>
      row.prompt !== original.checks[i].prompt || row.expected !== original.checks[i].expected
      || row.exact !== original.checks[i].exact || row.files !== original.checks[i].files
      || row.scoring !== original.checks[i].scoring || row.reuseScoring !== original.checks[i].reuseScoring)
    : draft[key] !== original[key])
    || harness !== initialHarness || wire !== initialWire
    || (!!version && version !== (parent?.harnessVersion || versions[0]));
  const startLabel = clarify ? t('Continue customization', '继续定制')
    : reuseSkill ? t('Compare answers', '开始对比') : t('Start customization', '开始定制');
  const unavailable = status.error ? problem(status.error, t('Could not check service status.', '无法获取服务状态。'))
    : config && !config.available ? config.problem || t('Customization unavailable.', '定制服务暂不可用。') : '';
  const thinking = config?.available && thinkingIssue(config, harness, t, contrast ? parent : undefined, wire);
  const invalid = incompatibility(harness) || thinking || (missing ? t(`This ${label} version is no longer installed.`, `这个 ${label} 版本已不在安装列表中。`)
    : missingBaseline ? history.loading ? t('Checking baseline…', '正在核对对照版本…')
      : t('Choose an available baseline.', '请选择可用的对照版本。')
    : draft.expected.trim() && !draft.trial.trim() ? t('Add the input for this expected result.', '请补充这份预期结果对应的试用输入。')
      : issue ? {
        specified: t('Add a private check or a trial with an expected result.', '请添加验收题，或填写试用输入和预期结果。'),
        repair: t('Enter the task that previously failed.', '请在试用输入中填写需要修复的任务。'),
        incomplete: t('Fill in the private input and expected result.', '请填写验收题的输入和预期结果。'),
        duplicate: t('A check repeats a trial or another check. Change the prompt or input files. Changing only the expected result still repeats the input.',
          '验收题与试用题或另一条验收题输入相同。请更换题面或输入文件，只改预期结果仍是同一输入。'),
        trial: t('Describe the file task.', '请在试用输入中说明要完成的文件任务。'),
        scoringTrial: t('Add a test input for the custom scoring plan.', '请为自定义评分填写试用输入。'),
        scoring: t('Check the custom scoring plan for each input.', '请核对各题的自定义评分方法。'),
        output: t('Add an input file or a deliverable.', '请添加输入文件或交付文件。'),
        reply: t('With no answer text, remove the expected text and specify a deliverable.',
          '禁止答复正文时，请清空预期正文并指定交付文件。'),
        path: t('Use a relative file name with no hidden paths.', '请填写文件名或相对路径，不能使用隐藏路径。'),
        collision: t('Use a different path for each input and output file.', '输入文件和预期文件的路径不能重复。'),
        binary: t('Check the uploaded file encoding.', '请检查上传文件的编码。'),
        evaluator: t('Use a valid file rule and non-negative tolerances.', '请检查文件比对方式，容差需要是非负数。'),
      }[issue] : '');
  const requirement = status.loading ? t('Checking service…', '正在检查服务…')
    : unavailable || invalid || (!draft.goal.trim() ? t('Enter a goal', '请填写定制需求')
      : clarify && !review && !draft.reply.trim() ? t('Reply to the question', '请补充问题的答案')
        : inherited.length && confirmed !== draft ? t('Check the previous expectations.', '请核对沿用的预期。')
        : reuseSkill && !draft.trial.trim() ? t('Enter a test input', '请填写试用输入') : '');
  const preview = useContrastPreview(contrast, !status.refreshing && !requirement ? config : undefined);
  const disabled = !config?.available || busy || status.refreshing || Boolean(requirement) || (!!contrast && !preview.components);

  useNavigationGuard(dirty || busy ? () => leaving.current ? null : pending
    ? t('Submission in progress. Leave this page?', '正在提交，确定离开此页吗？')
    : t('Discard your edits?', '要放弃尚未提交的修改吗？') : null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    window.addEventListener(settingsSaved, status.refresh);
    window.addEventListener(nativeSearchTested, status.refresh);
    return () => {
      window.removeEventListener(settingsSaved, status.refresh);
      window.removeEventListener(nativeSearchTested, status.refresh);
    };
  }, [status.refresh]);

  function update(patch: Partial<Draft>) {
    setDraft(value => ({ ...value, ...patch }));
    setError('');
  }

  function addCheck() {
    update({ checks: [...draft.checks, {
      key: nextCheck.current++, prompt: '', expected: '', scoring: '', reuseScoring: false, exact: false, files: undefined,
    }] });
  }

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current || disabled) return;
    const body = startRequest(draft, edit, selected, t('My answer', '补充说明'), harness, wire);
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setError('');
    let submission: Submission | undefined;
    try {
      submission = beginSubmission(body);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
      const run = await postJson<Run>(runsPath, { ...body, operationId: submission.id }, { signal });
      if (controller.signal.aborted) return;
      if (!run?.id) throw new Error();
      leaving.current = true;
      onCreated(run);
      if (await navigate(runHref(run.id))) completeSubmission(submission.id);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (!submission) {
        setError(t('Could not save the retry ID. Check browser storage and try again.',
          '无法保存重试编号。请检查浏览器存储设置后重试。'));
      } else if (reason instanceof ApiError) {
        if ([400, 413, 422].includes(reason.status)) completeSubmission(submission.id);
        setError(reason.status === 413
          ? t('Request too large. Shorten the reference or inputs.', '提交内容过大，请缩短参考资料或输入。')
          : problem(reason, reason.status < 500 ? t('Could not start the run.', '无法启动运行。') : ''));
      }
    } finally {
      leaving.current = false;
      request.current = null;
      if (!controller.signal.aborted) setPending(false);
      window.dispatchEvent(new Event(receiptChanged));
    }
  }

  function fillExample() {
    if (!config?.example) return;
    update({ goal: config.example.goal, trial: config.example.trial });
    setWithTrial(true);
    goalField.current?.focus();
  }

  const fields = { draft, update, busy, onReading: setReading };
  const dialog = useDialog(Boolean(parent));
  const form = <form autoComplete="off" aria-busy={busy} onSubmit={start} onKeyDown={event => {
    if (event.key !== 'Enter' || (!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey ||
        event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat && !disabled) event.currentTarget.requestSubmit();
  }}>
    <div className={parent ? 'grid gap-4' : 'customization-composer card grid gap-3 rounded-3xl p-4'}>
      {!reuseSkill && <label className="grid min-w-0 gap-1.5">
        <span className={parent ? 'field__label' : 'sr-only'}>{t('Customization goal', '定制需求')}</span>
        <textarea id="customization-goal" className={parent ? 'textarea text-sm' : 'customization-goal'} rows={clarify ? 2 : 4}
          ref={goalField} autoFocus={Boolean(parent && !clarify)} required readOnly={busy} value={draft.goal}
          placeholder={t(`Describe the task, the rules ${label} should follow and the result you want.`,
            `写下你希望 ${label} 做的事、要遵守的规则和期望的输出格式…`)}
          onChange={event => update({ goal: event.currentTarget.value })} />
      </label>}
      {clarify && !review && <label className="field">
        <span className="field__label [overflow-wrap:anywhere]">{parent?.question || t('What else should we know?', '还需要补充哪些信息？')}</span>
        <textarea id="customization-reply" className="textarea text-sm" autoFocus rows={3} required value={draft.reply}
          readOnly={busy} onChange={event => update({ reply: event.currentTarget.value })}
          placeholder={t('Your answer becomes part of the goal. Use the private check fields for validation.',
            '回答会写入需求。验收题和答案请单独填在“验收题”中。')} />
      </label>}
      {reuseSkill && draft.reference && !contrast && <details className="text-sm text-muted">
        <summary>{t('Keep the reference from this version', '沿用此版本的参考资料')}</summary>
        <p className="mt-2 max-h-28 overflow-auto whitespace-pre-wrap rounded-lg bg-inset p-2 [overflow-wrap:anywhere]">{draft.reference}</p>
      </details>}
      {contrast && <div className="grid gap-1 text-sm [overflow-wrap:anywhere]">
        <p>{t('Starting combination', '起始组合')} #{contrast.parentId?.slice(0, 7)}</p>
        {(contrast.omitSkill ? [contrast.omitSkill] : contrast.variant?.remove)?.map(name =>
          <p key={name} className="font-medium">{t('Omit ', '暂时移除 ')}{name}</p>)}
        {contrast.variant?.replace?.map(({ name, catalogId }) =>
          <p key={name} className="font-medium">{t('Replace ', '替换 ')}{name} → {catalogId}</p>)}
        {!omitSkill && (contrast.pruneUnusedTools || contrast.variant?.pruneUnusedTools) && <p>
          {t('Also remove unreferenced tools and services', '一并移除不再被引用的工具或服务')}
        </p>}
        <p className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-inset p-3">{draft.trial}</p>
        {!!tools.length && tools.length + 1 < (parent?.skills?.length ?? 0) && <label className="mt-2 flex items-start gap-2 text-sm [overflow-wrap:anywhere]">
          <input type="checkbox" id="customization-prune-tools" className="mt-1" disabled={busy} checked={draft.pruneUnusedTools}
            onChange={event => update({ pruneUnusedTools: event.currentTarget.checked })} />
          {t('Also remove unreferenced tools and services', '一并移除不再被引用的工具或服务')} {tools.join(', ')}
        </label>}
        <ContrastPreview preview={preview} />
      </div>}
      {withTrial && !contrast && <>
        <CaseFields {...fields} required={reuseSkill} autoFocus={Boolean(reuseSkill || !parent && !draft.trial)}
          onTrial={value => update(changeTrial(original, draft, value))} remove={reuseSkill ? undefined : () => {
            setWithTrial(false);
            update({ trial: '', expected: '', scoring: '', reuseScoring: false, exact: false, files: undefined });
          }} />
        {(original.reuseScoring || original.expected) && draft.trial !== original.trial &&
          !draft.scoring && !draft.expected && <p className="field__hint">
          {t('The previous answer text or custom plan was cleared for this input.', '换题后已清空上次的预期正文或自定义评分方法。')}{' '}
          <button type="button" className="text-accent-ink" disabled={busy}
            onClick={() => update({ trial: original.trial, expected: original.expected, exact: original.exact,
              files: original.files, scoring: original.scoring, reuseScoring: original.reuseScoring })}>
            {t('Restore previous case', '恢复原试用题')}</button>
        </p>}
      </>}
      {withReference && !reuseSkill && <ReferenceField {...fields} autoFocus={!original.reference}
        remove={() => { setWithReference(false); update({ reference: '' }); }} />}
      {allowChecks && draft.checks.map((check, index) => <CaseFields {...fields}
        key={check.key} validationIndex={index} autoFocus={check.key >= original.checks.length}
        remove={() => update({ checks: draft.checks.filter(item => item.key !== check.key) })} />)}
      {withCheck && <button type="button" className="btn btn--ghost btn--sm justify-self-start text-accent-ink"
        id="customization-add-another-validation" disabled={busy} onClick={addCheck}>
        <span aria-hidden="true">+</span>{t('Add another check', '再加一条验收')}
      </button>}
      {!contrast && draft.policy === 'trial' && !!draft.checks.length && <p className="field__hint">
        {t('Private checks are saved in the form and excluded from this trial.', '本次不提交验收题，切回其他目标可继续编辑。')}
      </p>}
      {parent && !contrast && <div className="flex flex-wrap items-center gap-2 text-sm">
        <label htmlFor="customization-baseline" className="field__label">{t('Compare against', '对照版本')}</label>
        <Select id="customization-baseline" aria-label={t('Baseline', '对照版本')} value={draft.baselineId}
          className="input min-w-0 flex-1 text-sm" detailsInMenu disabled={busy || history.loading}
          onValueChange={baselineId => update({ baselineId })}
          options={[
            { value: '', label: t(`${label} without components`, `原始 ${label}（无组件）`) },
            ...(missingBaseline ? [{ value: draft.baselineId, label: '#' + draft.baselineId.slice(0, 7), disabled: true }] : []),
            ...choices.map(row => ({
              value: row.id, detail: row.title,
              label: (row.active ? t('In use ', '当前采用 ') : row.id === parent.id ? t('This version ', '本版 ') : '') + '#' + row.id.slice(0, 7),
            })),
          ]} />
        {history.error && <button type="button" className="btn btn--sm" onClick={history.refresh}>{t('Reload versions', '重载版本')}</button>}
      </div>}
      {!pending && <SubmissionRecovery parentId={contrast?.parentId ?? parent?.id} />}
      {!!inherited.length && <section id="customization-inherited" className="grid gap-2 rounded-lg border border-line p-3 text-sm">
        <p className="font-medium">{t('The requirements or input changed. Check the previous expectations below.',
          '需求或输入已改变，请核对以下沿用的预期。')}</p>
        <ul className="grid gap-1 [overflow-wrap:anywhere]">
          {inherited.map(({ check, text, paths, scoring }) => <li key={check ?? 0}>
            <strong className="me-2">{check ? t('Private check ', '验收题 ') + check : t('Test input', '试用输入')}</strong>
            {[text && t('Expected text', '预期正文'), ...paths, scoring && t('Scoring plan', '评分方法')].filter(Boolean).join(t(', ', '、'))}
          </li>)}
        </ul>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={confirmed === draft} disabled={busy} required
            onChange={event => setConfirmed(event.currentTarget.checked ? draft : undefined)} />
          {t('I have checked that these still apply', '我已核对，确认这些预期仍然适用')}
        </label>
      </section>}
      {unavailable ? <ServiceError error={status.error} message={unavailable} retry={status.refresh} />
        : error && <div className="error" role="alert">{error}</div>}
      {invalid && <span role="status" className="field__hint">{invalid}</span>}
      <div className="customization-toolbar">
        {!withTrial && !contrast && <button type="button" id="customization-add-trial"
          className="btn btn--ghost" disabled={busy} onClick={() => setWithTrial(true)}>
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor"
            strokeWidth="1.5" strokeLinecap="round"><path d="M8 3v10M3 8h10" /></svg>
          {t('Test input', '试用输入')}
        </button>}
        {!withReference && !reuseSkill && <button type="button" id="customization-add-reference" className="btn btn--ghost"
          disabled={busy} onClick={() => setWithReference(true)}>
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor"
            strokeLinecap="round" strokeWidth="1.3">
            <path d="m5.5 8.5 4.6-4.6a2 2 0 0 1 2.9 2.8l-6.2 6.2a3 3 0 0 1-4.2-4.2l6.3-6.3a4 4 0 0 1 5.6 5.7l-5.4 5.4"/>
          </svg>
          {t('Reference', '参考资料')}
        </button>}
        {!withCheck && allowChecks && <button type="button" id="customization-add-validation" className="btn btn--ghost"
          disabled={busy} onClick={addCheck}>
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor"
            strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.3">
            <rect x="2.5" y="6.5" width="11" height="7.5" rx="2" /><path d="M5 6.5V4.8a3 3 0 0 1 6 0v1.7M8 9.5v1.8" />
          </svg>
          {t('Private check', '验收题')}
        </button>}
        {!contrast && <Select id="customization-policy" aria-label={t('Evaluation goal', '验收目标')}
          className="btn btn--ghost min-w-0 text-muted" detailsInMenu value={draft.policy} options={policyOptions(t)}
          disabled={busy} onValueChange={value => {
            if (value === 'repair') setWithTrial(true);
            update({ policy: value as Draft['policy'] });
          }} />}
        <div className="ms-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1">
          {busy && <span className="text-sm text-muted" role="status">
            {reading ? t('Reading file…', '正在读文件…') : t('Starting…', '正在启动…')}
          </span>}
          {config && <Select id="customization-harness" aria-label={t('Harness', '底座')} detailsInMenu
            className="btn btn--ghost min-w-0 max-w-full rounded-full px-2 text-muted" disabled={busy || !!contrast}
            value={harness} onValueChange={value => {
              setChoice(value as Harness);
              setWireChoice(undefined);
              setVersion(value === parentHarness ? parent?.harnessVersion ?? '' : '');
              update({ baselineId: '' });
            }}
            options={[...(!options.some(row => row.id === harness) ? [{ value: harness, disabled: true,
              label: !parent && !choice ? t('No harness available', '暂无可用底座') : label }] : []),
              ...options.map(({ id, versions }) => {
                const detail = incompatibility(id);
                return { value: id, label: harnessName(id), detail, disabled: !versions.length || !!detail };
              })]} />}
          {selected && <Select id="customization-version" aria-label={t(`Installed ${label} version`, `已安装的 ${label} 版本`)}
            className="btn btn--ghost min-w-0 max-w-full rounded-full px-2 text-muted" disabled={busy || !!contrast}
            value={selected} onValueChange={value => { setVersion(value); update({ baselineId: '' }); }}
            options={[...(missing ? [{ value: selected, label: selected, disabled: true }] : []),
              ...versions.map(value => ({ value, label: value }))]} />}
          {selected && wires.length > 1 && (!contrast || parent?.actorWireApi) && <Select id="customization-actor-protocol"
            aria-label={t('Answer model API protocol', '答题模型 API 协议')}
            className="btn btn--ghost min-w-0 max-w-full rounded-full px-2 text-muted" disabled={busy || !!contrast}
            value={wire} onValueChange={value => setWireChoice(value as ActorWire)} options={wireOptions(wires)} />}
          {parent && <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            {t('Cancel', '取消')}
          </button>}
          <Tooltip align="end" description={requirement || startLabel + ' (Ctrl/⌘ + Enter)'}>
            <button id="customization-start" type="submit" className={parent ? 'btn btn--primary'
              : 'btn btn--primary size-10 rounded-full p-0 disabled:pointer-events-none disabled:border-transparent disabled:bg-accent-soft disabled:text-muted disabled:opacity-100'}
              aria-label={startLabel} aria-keyshortcuts="Control+Enter Meta+Enter" disabled={disabled}>
              {parent ? startLabel : <svg viewBox="0 0 20 20" width="20" height="20" fill="none" aria-hidden="true">
                <path d="M10 15.2V4.8m-4.75 4.75L10 4.8l4.75 4.75" stroke="currentColor" strokeWidth="2.35"
                  strokeLinecap="round" strokeLinejoin="round" />
              </svg>}
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
    <div className="mt-3 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs text-muted [overflow-wrap:anywhere]">
      {!parent && !draft.goal && !draft.trial && !draft.expected && !draft.reference && !draft.files && !withCheck && config?.example &&
        <button type="button" id="customization-example" className="btn btn--ghost btn--sm rounded-full text-accent-ink"
          disabled={busy} onClick={fillExample}>
          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none"
            stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 13c-1.4-1.2-3-1.5-6-1.5V3c3 0 4.6.3 6 1.5C9.4 3.3 11 3 14 3v8.5c-3 0-4.6.3-6 1.5ZM8 4.5V13" />
          </svg>
          {t('Try an example', '填入示例')}
        </button>}
      {config && <Models config={config} />}
      {config?.timeoutMs != null && <span>
        {t(`Time limit per start or resume: ${config.timeoutMs / 1000}s`, `每次启动或继续运行限时 ${config.timeoutMs / 1000} 秒`)}
      </span>}
      <button type="button" id="customization-environment-trigger" aria-haspopup="dialog" disabled={busy}
        className="btn btn--ghost btn--sm rounded-full text-muted" onClick={() => setSettingsOpen(true)}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
          <path d="M2 5h2m4 0h6M2 11h6m4 0h2" /><circle cx="6" cy="5" r="2" /><circle cx="10" cy="11" r="2" />
        </svg>
        {t('Models & network', '模型与联网设置')}
      </button>
      {!reuseSkill && config?.catalog && <CustomizationCatalog entries={config.catalog} harness={harness} />}
    </div>
  </form>;
  const settings = (settingsOpen || settingsLink) && <CustomizationSettingsDialog harness={harness}
    onClose={() => {
      setSettingsOpen(false);
      if (settingsLink) void updateConsoleQuery(params => params.delete('settings'), { replace: true });
    }} />;
  if (!parent) return <>{form}{settings}</>;
  function dismiss() {
    if (!busy) onClose?.();
  }
  return <><dialog ref={dialog} className="dialog customization-edit" aria-labelledby="customization-edit-heading"
    onCancel={event => { event.preventDefault(); dismiss(); }} onClick={event => closeOnBackdrop(event, dismiss)}>
    <h2 className="text-lg font-semibold" id="customization-edit-heading">
      {review ? t('Review requirements and cases', '核对需求与用例')
        : clarify ? t('Answer a question', '补充信息') : omitSkill ? t('Check one component', '核对单个组件的作用')
        : reuseSkill ? parent.stage === 'ready' ? t('Try another input', '换个输入') : t('Retry comparison', '重新对比')
          : t('Refine requirements', '修改需求')}
    </h2>
    <p className="mt-1 mb-4 text-sm text-muted">{review ? parent.question : clarify
      ? t('Add your answer to continue this project.', '回答下面的问题，继续本项目。')
      : contrast ? t('Rerun the same checks on the original and modified combinations.', '用相同的检查重新对比原组合和调整后的组合。')
        : reuseSkill ? t('Compare this version on a new input using the same components.', '沿用这个版本的组件，换一条输入做对比。')
          : t('Revise this version. Earlier runs stay in project history.', '在这个版本上继续修改，原记录会保留在项目历史里。')}</p>
    {form}
  </dialog>{settings}</>;
}

export function EditDialog(props: Edit & { parent: Run; onCreated: (run: Run) => void; onClose: () => void }) {
  const status = useResource<Status>(projectStatusPath(props.parent.id), { timeoutMs: 12000 });
  return <CustomizationComposer status={status} {...props} />;
}
