import ResearchChoice from './ResearchChoice';
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { Tooltip } from '../../components/primitives/Feedback';
import Select from '../../components/primitives/Select';
import { ApiError, postJson } from '../../core/http';
import { navigate, updateConsoleQuery, useConsoleLocation, useNavigationGuard } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import { closeOnBackdrop, useDialog } from '../../shell/useDialog';
import { resolveDefaultBaseline } from '../../../../../customization/src/baseline';
import { recommendationAuthor } from '../../../../../customization/src/review-policy';
import type { Harness, Run, RunSummary, Status } from '../../../../../customization/contract';
import CustomizationCatalog from './CustomizationCatalog';
import { ContrastPreview, useContrastPreview } from './ContrastPreview';
import { components, incompatibleWith, requiredHarness } from './componentTypes';
import { availableWires, defaultHarness, harnessName, legacyHarness, wireOptions, type ActorWire } from './answerHarness';
import { CaseFields, ReferenceField } from './CustomizationFields';
import { baselines, changeTrial, checkIssue, componentRequest, fixedTrialOnly, harnessOptions, inheritedExpectations,
  initialInput, selectFailure, startRequest, unusedTools, updateResearch, type Draft, type Edit } from './customizationInput';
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
    { value: 'independent', label: t('Standard customization', '标准定制'),
      detail: t('Customize for your task. Commission an independent delivery review separately if needed.',
        '按任务定制，可另行委托交付版独立复核。') },
    { value: 'specified', label: t('Specified checks', '指定验收'),
      detail: t('Assess only the requirements you provide.', '只核对你给出的验收项和试用预期。') },
    { value: 'repair', label: t('Fix a failure', '修复错误'),
      detail: t('Reproduce and fix a reported failure, then check for regressions.', '复现并修复指定错误，检查原有能力有无退步。') },
    { value: 'trial', label: t('Trial only', '仅试用'),
      detail: t('Observe answers by default when no criteria are provided. No recommendation by default.', '未给判据的题默认只观察，默认不委托选版建议。') },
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
    {config.grader !== undefined ? model(t('Grading', '评分'), config.grader || t('Not configured', '未配置'), config.graderThinkingLevel)
      : !offline && <span>{t('Grading uses the customization model', '评分共用定制模型')}</span>}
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
  const { status, onCreated, parent, reuseSkill, reuseDraft, omitSkill, clarify = false, onClose } = props;
  const [edit] = useState(() => ({ parent, reuseSkill, reuseDraft, omitSkill, clarify, redeliver: props.redeliver }));
  const { t } = useI18n();
  const settingsLink = useConsoleLocation().searchParams.get('settings') === '1' && !parent;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [original] = useState(() => initialInput(edit));
  const [draft, setDraft] = useState(original);
  const [withDaily, setWithDaily] = useState(Boolean(original.dailyRequest));
  const [withTrial, setWithTrial] = useState(Boolean(original.trial || original.expected));
  const [withReference, setWithReference] = useState(Boolean(original.reference));
  const nextCheck = useRef(original.checks.length);
  const contrast = componentRequest(edit, draft.pruneUnusedTools);
  const advice = draft.recommendationRequest ?? (draft.policy === 'trial' ? 'none' : 'optional');
  const author = recommendationAuthor({ reuseSkill, deliveryReview: draft.deliveryReview, variant: contrast?.variant });
  const allowChecks = !contrast;
  const { optionalGroups } = draft;
  const withCheck = allowChecks && draft.checks.length > 0;
  const environments = status.data && (status.data.environments ?? []);
  const issue = !contrast && checkIssue(draft, status.data?.browser, environments);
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
  const inheritedComponents = (reuseSkill || reuseDraft) && parent ? components(parent) : [];
  function incompatibility(target: Harness) {
    const item = incompatibleWith(inheritedComponents, target);
    if (!item) return;
    const allowed = harnessName(requiredHarness(item)!);
    return t(item.name + ' requires ' + allowed, item.name + ' 仅支持 ' + allowed);
  }
  const versions = options.find(row => row.id === harness)?.versions ?? [];
  const selected = version || versions[0] || '';
  const choices = parent ? baselines(history.data ?? [], parent, harness, selected) : [];
  const missingBaseline = !!draft.baselineId && !choices.some(row => row.id === draft.baselineId);
  const fixedTrial = reuseSkill && !contrast && !(clarify && parent?.explicitBaseline) && fixedTrialOnly(draft);
  const baselineCheck = parent && !clarify && !contrast && !fixedTrial
    ? resolveDefaultBaseline(parent, harness, selected) : undefined;
  const defaultId = clarify ? parent?.baselineId : baselineCheck?.baselineId;
  const comparisonId = draft.baselineId === undefined ? defaultId : draft.baselineId;
  const incompatibleDefaultBaseline = draft.baselineId === undefined && baselineCheck?.incompatibleReason;
  const defaultName = defaultId ? '#' + defaultId.slice(0, 7) : t('bare harness', '裸底座');
  const missing = Boolean(config && !versions.includes(selected));
  const busy = pending || reading;
  const dirty = (Object.keys(draft) as (keyof Draft)[]).some(key => draft[key] !== original[key])
    || harness !== initialHarness || wire !== initialWire
    || (!!version && version !== (parent?.harnessVersion || versions[0]));
  const startLabel = clarify ? t('Start revised run', '按修订后的需求启动新运行')
    : reuseSkill ? t('Evaluate fixed components', '评测固定组件') : t('Start customization', '开始定制');
  const unavailable = status.error ? problem(status.error, t('Could not check service status.', '无法获取服务状态。'))
    : config && !config.available ? config.problem || t('Customization unavailable.', '定制服务暂不可用。') : '';
  const thinking = config?.available && thinkingIssue(config, harness, t, contrast ? parent : undefined, wire);
  const invalid = incompatibility(harness) || thinking || (!author && advice === 'required'
    ? t('To request a recommendation for fixed components, enable independent delivery review.',
      '固定整包复测没有主 Agent。需要选版建议时，请勾选交付版独立意见，由复核 Agent 答复。')
    : missing ? t(`This ${label} version is no longer installed.`, `这个 ${label} 版本已不在安装列表中。`)
    : missingBaseline ? history.loading ? t('Checking baseline…', '正在核对对照版本…')
      : t('Choose an available baseline.', '请选择可用的对照版本。')
    : draft.expected.trim() && !draft.trial.trim() ? t('Add the input for this expected result.', '请补充这份预期结果对应的试用输入。')
      : issue ? {
        specified: draft.trial.trim() ? t('Provide criteria for this test input. For an inventory check, mark each deliverable as needing no separate content check.',
          '请为这条试用输入提供判据。仅核对清单时，请逐项标明无需单独检查内容。')
          : t('Add a case or a test input with criteria.', '请添加研发用例，或填写试用输入和判据。'),
        repeats: t('Enter a nonnegative integer for extra answers.', '复答次数请填写非负整数。'),
        repair: t('Enter the task that previously failed.', '请在试用输入中填写需要修复的任务。'),
        incomplete: t('Enter each case input and include criteria for required checks under specified evaluation.',
          '请逐项填写题面。指定验收时，请为必检项填写判据。'),
        binaryBasis: t('Tasks with binary files need explicit criteria. Add a reference, a scoring plan or a delivery requirement.',
          '含二进制文件的任务需要明确判据，请提供参考、评分方案或明确交付核对范围。'),
        duplicate: t('This input is repeated. Change the prompt, environment, input files or service behavior. Changing only the expected result still repeats the input.',
          '题目输入重复。请更换题面、任务环境、输入文件或服务行为，只改验收要求仍是同一输入。'),
        environment: t('A saved task environment is unavailable. Choose another environment or clear the selection.',
          '原任务环境不可用，请更换环境或取消选择。'),
        trial: t('Describe the task in the test input.', '请在试用输入中说明要完成的任务。'),
        service: t('Check the local service settings for each input.', '请核对各题的本地服务设置。'),
        browser: [t('Chromium is unavailable.', '当前环境无法使用 Chromium。'), config?.browser?.reason].filter(Boolean).join(' '),
        scoringTrial: t('Add a test input for the custom scoring plan.', '请为自定义评分填写试用输入。'),
        scoring: t('Check the custom scoring plan for each input.', '请核对各题的自定义评分方法。'),
        expectedScoring: t('Use either expected answer text or custom scoring. Move requirements into criteria and keep background material separate with the appropriate access.',
          '预期正文与自定义评分不能并用。请把要求写入判项，背景信息另放在权限合适的说明材料中。'),
        exact: t('Exact match requires expected answer text. Specify exact file comparisons by path.',
          '完全匹配需要预期正文。文件逐字比对请按路径指定比较规则。'),
        presenceOnly: t('A file with a reference, comparison rule or path criterion needs a separate check. Clear its checkbox.',
          '有参考、比较规则或同路径判项的文件须单独检查内容，请取消对应勾选。'),
        output: t('Add an input file or a deliverable.', '请添加输入文件或交付文件。'),
        reply: t('Files only requires a deliverable and no reply criteria. Specify a file path or allow answer text.',
          '禁止正文时须指定交付文件，不能核对正文。请为文件判项填写 path，或允许提交正文。'),
        path: t('Use a relative file name with no hidden paths.', '请填写文件名或相对路径，不能使用隐藏路径。'),
        collision: t('Use a different path for each input and output file.', '输入文件和预期文件的路径不能重复。'),
        binary: t('Check the uploaded file encoding.', '请检查上传文件的编码。'),
        evaluator: t('Use a valid file rule and non-negative tolerances.', '请检查文件比对方式，容差需要是非负数。'),
      }[issue] : '');
  const requirement = status.loading ? t('Checking service…', '正在检查服务…')
    : unavailable || invalid || (!draft.goal.trim() ? t('Enter a goal', '请填写定制需求')
      : clarify && !review && !dirty ? t('Edit the commission or answer the question', '请修改委托或答复问题')
        : '');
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
    setDraft(value => updateResearch(value, patch, parent));
    setError('');
  }

  function changeFailure(row?: Draft['checks'][number]) {
    if (!row) setWithTrial(true);
    update(selectFailure(draft, row));
  }

  function addCheck() {
    update({ checks: [...draft.checks, {
      key: nextCheck.current++, prompt: '', expected: '', scoring: '', reuseScoring: false, exact: false, files: undefined,
    }] });
  }

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current || disabled) return;
    const body = startRequest(draft, edit, selected, harness, wire);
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

  const fields = { draft, update, busy, environments, onReading: setReading,
    compareByDefault: !!reuseSkill && draft.baselineId !== undefined };
  const dialog = useDialog(Boolean(parent));
  const form = <form autoComplete="off" aria-busy={busy} onSubmit={start} onKeyDown={event => {
    if (event.key !== 'Enter' || (!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey ||
        event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat && !disabled) event.currentTarget.requestSubmit();
  }}>
    <div className={parent ? 'grid gap-4' : 'customization-composer card grid gap-3 rounded-3xl p-4'}>
      {!contrast && <label className="grid min-w-0 gap-1.5">
        <span className={parent ? 'field__label' : 'sr-only'}>{t('Customization goal', '定制需求')}</span>
        <textarea id="customization-goal" className={parent ? 'textarea text-sm' : 'customization-goal'} rows={clarify ? 2 : 4}
          autoFocus={Boolean(parent && !clarify)} required readOnly={busy} value={draft.goal}
          placeholder={t(`Describe the task, the rules ${label} should follow and the result you want.`,
            `写下你希望 ${label} 做的事、要遵守的规则和期望的输出格式…`)}
          onChange={event => update({ goal: event.currentTarget.value })} />
      </label>}
      {!contrast && <ResearchChoice draft={draft} parent={parent} config={config} busy={busy} update={update} />}
      {(!contrast || original.trialOnly) && <label className="inline-flex w-fit items-start gap-1.5 text-xs">
        <input type="checkbox" id="customization-trial-only" disabled={busy || original.trialOnly}
          checked={draft.trialOnly} onChange={event => update({ trialOnly: event.currentTarget.checked })} />
        {t('Limit this work to internal trials. The agent may read trial-only components. The package cannot be downloaded or shared.',
          '仅限内部试验。允许 Agent 查阅限内部试验的组件，交付包不可下载或分享。')}
      </label>}
      {clarify && !review && <label className="field">
        <span className="field__label [overflow-wrap:anywhere]">{parent?.question || t('What else should we know?', '还需要补充哪些信息？')}</span>
        <textarea id="customization-reply" className="textarea text-sm" autoFocus rows={3} value={draft.reply}
          readOnly={busy} onChange={event => update({ reply: event.currentTarget.value })}
          placeholder={t('Your reply is recorded with the question.',
            '答复将与原问题关联。')} />
      </label>}
      {contrast && <div className="grid gap-1 text-sm [overflow-wrap:anywhere]">
        <p>{t('Starting combination', '起始组合')} #{contrast.parentId?.slice(0, 7)}</p>
        {contrast.variant?.remove?.map(name =>
          <p key={name} className="font-medium">{t('Omit ', '暂时移除 ')}{name}</p>)}
        {contrast.variant?.replace?.map(({ name, catalogId }) =>
          <p key={name} className="font-medium">{t('Replace ', '替换 ')}{name} → {catalogId}</p>)}
        {!omitSkill && contrast.variant?.pruneUnusedTools && <p>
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
      {withDaily && !contrast && <div className="grid min-w-0 gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <label className="field__label" htmlFor="customization-daily">{t('Everyday request', '日常请求')}</label>
          <button type="button" className="btn btn--ghost btn--sm" disabled={busy}
            onClick={() => { setWithDaily(false); update({ dailyRequest: '' }); }}
            aria-label={t('Remove everyday request', '移除日常请求')}>{t('Remove', '移除')}</button>
        </div>
        <textarea id="customization-daily" className="textarea text-sm" rows={2} readOnly={busy} value={draft.dailyRequest}
          autoFocus={!original.dailyRequest} aria-describedby="customization-daily-hint"
          onChange={event => update({ dailyRequest: event.currentTarget.value })} />
        <p id="customization-daily-hint" className="field__hint">
          {draft.deliveryReview
            ? t('Independent acceptance will test this exact request. Put optional examples in the trial input.',
              '交付版独立复核将验证这里填写的日常原话。可选示例请填在试用输入中。')
            : t('Enter the words you would normally send to the harness. Each case keeps its own wording.',
              '填写平时发给底座的原话。试用输入和附加用例各自保留原文。')}
        </p>
      </div>}
      {!withTrial && !contrast && draft.optionalTrial && <button type="button" disabled={busy} className="btn btn--ghost"
        onClick={() => { setWithTrial(true); update({ ...draft.optionalTrial, resubmitTrial: false }); }}>
        {t('Reuse previous reference trial', '沿用上次仅供查阅的主试用')} · {draft.optionalTrial.trialId}
      </button>}
      {withTrial && !contrast && <>
        <CaseFields {...fields} autoFocus={Boolean(reuseSkill || !parent && !draft.trial)}
          onTrial={value => update(changeTrial(original, draft, value))} remove={() => {
            setWithTrial(false);
            update({ trial: '', trialId: undefined, trialMandatory: undefined,
              trialMode: undefined, trialSide: undefined, trialRepeats: undefined,
              ...(draft.repairTargetCaseId === draft.trialId && { repairTargetCaseId: undefined }), installationSamples: 0, resubmitTrial: false, expected: '', scoring: '', reuseScoring: false, exact: false, files: undefined });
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
      {withReference && !contrast && <ReferenceField {...fields} autoFocus={!original.reference}
        remove={() => { setWithReference(false); update({ reference: '' }); }} />}
      {allowChecks && !!optionalGroups.length && <section className="grid gap-2 rounded-lg bg-inset p-3 text-xs">
        <strong>{t('Previous reference materials · choose groups to reuse', '上次查阅材料 · 勾选要沿用的组')}</strong>
        {optionalGroups.map(group => <label key={group.id} className="flex items-center gap-2">
          <input type="checkbox" checked={draft.retainGroups.includes(group.id)} disabled={busy}
            onChange={event => {
              if (!event.currentTarget.checked && group.rows.some(row => row.id && row.id === draft.repairTargetCaseId)) changeFailure();
              update(event.currentTarget.checked ? {
                retainGroups: [...draft.retainGroups, group.id],
                checks: [...draft.checks, ...group.rows.map(row => ({ ...row, key: nextCheck.current++ }))],
              } : {
                retainGroups: draft.retainGroups.filter(id => id !== group.id),
                checks: draft.checks.filter(row => row.groupId !== group.id),
              });
            }} />
          {group.label} <code>{group.id}</code>
          {' · '}{group.rows.map(row => row.id).join(', ')}
        </label>)}
      </section>}
      {allowChecks && draft.checks.map((check, index) =>
        <CaseFields {...fields} key={check.key} validationIndex={index} autoFocus={!check.groupId}
          remove={() => {
            const checks = draft.checks.filter(item => item.key !== check.key);
            if (check.id && check.id === draft.repairTargetCaseId) changeFailure();
            update({ checks, retainGroups: draft.retainGroups.filter(id => checks.some(row => row.groupId === id)) });
          }} />)}
      {withCheck && <button type="button" className="btn btn--ghost btn--sm justify-self-start text-accent-ink"
        id="customization-add-another-validation" disabled={busy} onClick={addCheck}>
        <span aria-hidden="true">+</span>{t('Add another case', '再加一条用例')}
      </button>}
      {parent && !contrast && <div className="flex flex-wrap items-center gap-2 text-sm">
        <label htmlFor="customization-baseline" className="field__label">{t('Compare against', '对照版本')}</label>
        <Select id="customization-baseline" aria-label={t('Baseline', '对照版本')}
          value={draft.baselineId === undefined ? 'auto' : draft.baselineId === null ? 'bare' : 'run/' + draft.baselineId}
          className="input min-w-0 flex-1 text-sm" detailsInMenu disabled={busy}
          onValueChange={value => update({ baselineId: value === 'auto' ? undefined : value === 'bare' ? null : value.slice(4) })}
          options={[
            { value: 'auto', label: fixedTrial ? t('Try this version only', '只试用本版') : clarify
              ? t('Keep the task baseline', '沿用任务已确定的对照') + ' · ' + defaultName
              : t('Follow project selection on submission', '提交时按项目选用确定') + ' · ' +
                (baselineCheck?.incompatibleReason ? t('Unavailable', '不可用') : defaultName) },
            { value: 'bare', label: t(`${label} without components`, `原始 ${label}（无组件）`) },
            ...(draft.baselineId && missingBaseline ? [{ value: 'run/' + draft.baselineId, label: '#' + draft.baselineId.slice(0, 7), disabled: true }] : []),
            ...choices.map(row => ({
              value: 'run/' + row.id, detail: row.title,
              label: (row.active ? t('In use ', '当前采用 ') : row.id === parent.id ? t('This version ', '本版 ') : '') + '#' + row.id.slice(0, 7),
            })),
          ]} />
        {incompatibleDefaultBaseline ? <p className="w-full text-xs text-warn">{incompatibleDefaultBaseline}</p>
          : !(fixedTrial && draft.baselineId === undefined) && parent.projectSelection && (parent.projectSelection.bare ? !!comparisonId : comparisonId !== parent.projectSelection.id) &&
            <p className="w-full text-xs text-warn">
              {t('The comparison applies to the tested versions. It leaves the project selection unchanged.',
                '对照意见仅针对实际测过的版本，项目选用保持不变。')}
            </p>}
        {history.error && <button type="button" className="btn btn--sm" onClick={history.refresh}>{t('Reload versions', '重载版本')}</button>}
      </div>}
      {!contrast && <details className="text-xs" open={draft.fixedInstallationScope || undefined}>
        <summary>{t('Business checks after installation', '装后业务实测')}</summary>
        <p className="field__hint">{t('Installation checks require no answers. The agent can select cases to support a claim about the installed package. Each answer can incur model costs.',
          '技术验装无需作答。主 Agent 可为核实装后效果选题，每次作答可能产生费用。')}</p>
        <label className="flex items-center gap-2 py-1">
          <input type="checkbox" disabled={busy || original.fixedInstallationScope} checked={draft.fixedInstallationScope}
            onChange={event => update({ fixedInstallationScope: event.currentTarget.checked })} />
          {t('Use only these counts. Set all to zero to skip.', '只按下列次数执行。全部为零时不作答。')}
        </label>
        {draft.fixedInstallationScope && <div className="grid gap-1">
          {draft.trial && <label className="flex items-center gap-2">
            <input type="number" min={0} step={1} className="input w-20" disabled={busy}
              value={draft.installationSamples || ''} placeholder="0"
              onChange={event => update({ installationSamples: Number(event.currentTarget.value) })} />
            {t('Test input', '主试用')} · <span className="truncate">{draft.trial}</span>
          </label>}
          {draft.checks.map((check, i) =>
            <label key={check.key} className="flex items-center gap-2">
              <input type="number" min={0} step={1} className="input w-20" disabled={busy}
                value={check.installationSamples || ''} placeholder="0"
                onChange={event => {
                  const installationSamples = Number(event.currentTarget.value);
                  const id = check.id ?? 'dev-' + crypto.getRandomValues(new Uint32Array(4)).join('-');
                  update({ checks: draft.checks.map(row => row === check ? { ...row, id, installationSamples } : row) });
                }} />
              {t('Additional case ', '附加题 ')}{i + 1} · <span className="truncate">{check.prompt}</span>
            </label>)}
        </div>}
      </details>}
      {!pending && <SubmissionRecovery parentId={contrast?.parentId ?? parent?.id} />}
      {!!inherited.length && <section id="customization-inherited" className="grid gap-2 rounded-lg border border-line p-3 text-sm">
        <p className="font-medium">{t('The requirements or input changed. Check the previous expectations below.',
          '需求或输入已改变，请核对以下沿用的预期。')}</p>
        <ul className="grid gap-1 [overflow-wrap:anywhere]">
          {inherited.map(({ check, text, paths, scoring, service }) => <li key={check ?? 0}>
            <strong className="me-2">{check ? t('Additional case ', '附加题 ') + check : t('Test input', '试用输入')}</strong>
            {[text && t('Expected text', '预期正文'), ...paths, service && t('Service checks', '服务调用要求'),
              scoring && t('Scoring plan', '评分方法')].filter(Boolean).join(t(', ', '、'))}
          </li>)}
        </ul>
        <p className="text-muted">{t('Submitting the revision keeps these expectations.', '提交本次修订会沿用这些预期。')}</p>
      </section>}
      {unavailable ? <ServiceError error={status.error} message={unavailable} retry={status.refresh} />
        : error && <div className="error" role="alert">{error}</div>}
      {invalid && <span role="status" className="field__hint">{invalid}</span>}
      <div className="customization-toolbar">
        {!withDaily && !contrast && <button type="button" id="customization-add-daily"
          className="btn btn--ghost" disabled={busy} onClick={() => setWithDaily(true)}>
          <span aria-hidden="true">+</span>{t('Everyday request', '日常请求')}
        </button>}
        {!withTrial && !contrast && <button type="button" id="customization-add-trial"
          className="btn btn--ghost" disabled={busy} onClick={() => setWithTrial(true)}>
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor"
            strokeWidth="1.5" strokeLinecap="round"><path d="M8 3v10M3 8h10" /></svg>
          {t('Test input', '试用输入')}
        </button>}
        {!withReference && !contrast && <button type="button" id="customization-add-reference" className="btn btn--ghost"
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
            <rect x="2" y="2" width="12" height="12" rx="2" /><path d="M5 8h6M8 5v6" />
          </svg>
          {t('Development case', '研发用例')}
        </button>}
        {!contrast && <Select id="customization-policy" aria-label={t('Evaluation goal', '验收目标')}
          className="btn btn--ghost min-w-0 text-muted" detailsInMenu value={draft.policy} options={policyOptions(t)}
          disabled={busy} onValueChange={value => {
            if (value === draft.policy) return;
            if (value === 'repair') setWithTrial(true);
            const restoring = value === original.policy;
            update({ policy: value as Draft['policy'], recommendationRequest: restoring ? original.recommendationRequest : undefined,
              repairTargetCaseId: restoring && (original.repairTargetCaseId === draft.trialId ||
                draft.checks.some(row => row.id === original.repairTargetCaseId)) ? original.repairTargetCaseId : undefined,
              trialMode: restoring ? original.trialMode : undefined, trialSide: restoring ? original.trialSide : undefined,
              checks: draft.checks.map(row => {
                if (!row.groupId) return row;
                const prior = restoring ? original.checks.find(item => item.id === row.id) : undefined;
                return { ...row, mode: prior?.mode, side: prior?.side };
              }) });
          }} />}
        {!contrast && draft.policy === 'repair' && !!draft.checks.length && <label className="inline-flex items-center gap-1 text-xs">
          {t('Reported failure', '原故障')}
          <select className="input w-fit text-xs" disabled={busy}
            value={draft.checks.find(row => row.id && row.id === draft.repairTargetCaseId)?.key ?? ''}
            onChange={event => changeFailure(draft.checks.find(row => String(row.key) === event.currentTarget.value))}>
            <option value="">{t('Primary trial', '主试用')}</option>
            {draft.checks.map((item, i) => <option key={item.key} value={item.key}>
              {t('Additional case ', '附加题 ')}{i + 1} · {item.prompt.slice(0, 30)}
            </option>)}
          </select>
        </label>}
        {!contrast && <Select id="customization-advice" aria-label={t('Version recommendation', '选版建议')}
          className="btn btn--ghost text-muted" disabled={busy}
          value={advice}
          options={[
            { value: 'optional', label: t('Recommendation optional', '选版建议可选') },
            { value: 'required', label: t('Request a recommendation', '需要选版建议') },
            { value: 'none', label: t('No recommendation', '无需选版建议') },
          ]} onValueChange={value => update({ recommendationRequest: value as Draft['recommendationRequest'] })} />}
        {!contrast && <label className="inline-flex items-center gap-1.5 text-xs text-muted">
          <input type="checkbox" id="customization-delivery-review" disabled={busy} checked={draft.deliveryReview}
            onChange={event => update({ deliveryReview: event.currentTarget.checked })} />
          {t('Independent delivery review', '交付版独立意见')}
        </label>}
        {reuseSkill && advice !== 'none' && <span className="text-xs text-muted">
          {author === 'reviewer'
            ? t('The independent reviewer handles version recommendations.', '选版建议由复核 Agent 答复。')
            : contrast ? t('Component comparisons do not include recommendations.', '组件对照不提供选版建议。')
            : advice === 'optional' && t('Without an independent review, fixed runs have no one to recommend a version.',
              '固定整包复测未委托独立复核时，无人提供选版建议。')}
        </span>}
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
            }}
            options={[...(!options.some(row => row.id === harness) ? [{ value: harness, disabled: true,
              label: !parent && !choice ? t('No harness available', '暂无可用底座') : label }] : []),
              ...options.map(({ id, versions }) => {
                const detail = incompatibility(id);
                return { value: id, label: harnessName(id), detail, disabled: !versions.length || !!detail };
              })]} />}
          {selected && <Select id="customization-version" aria-label={t(`Installed ${label} version`, `已安装的 ${label} 版本`)}
            className="btn btn--ghost min-w-0 max-w-full rounded-full px-2 text-muted" disabled={busy || !!contrast}
            value={selected} onValueChange={setVersion}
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
        : clarify ? t('Edit requirements and cases', '编辑需求与用例') : omitSkill ? t('Check one component', '核对单个组件的作用')
        : reuseDraft ? t('Continue from draft', '从草稿继续定制')
        : reuseSkill ? parent.stage === 'ready' ? t('Evaluate fixed components', '评测固定组件') : t('Retry comparison', '重新对比')
          : t('Refine requirements', '修改需求')}
    </h2>
    <p className="mt-1 mb-4 text-sm text-muted">{review ? parent.question : clarify
      ? t('Saving starts a new run. To answer in this run, close the editor and reply in the conversation.', '保存后将按修订后的需求启动新运行。只需回答问题时，请关闭编辑器，在对话中直接回复。')
      : contrast ? t('Rerun the same checks on the original and modified combinations.', '用相同的检查重新对比原组合和调整后的组合。')
        : reuseDraft ? t('A new run starts with editable copies of these components and the failed installation checks. Choose the baseline separately. The original run stays in history.',
          '新委托会将本版组件作为可编辑草稿，并把验装失败记录交给主 Agent。对照版本可单独选择，原运行记录保留。')
        : reuseSkill ? t('Keep the components fixed. Adjust the request and choose which checks to run.', '固定本版组件，可修改本次需求并选择要运行的检查。')
          : t('Start a new run with revised requirements. Earlier runs stay in project history.', '按修改后的需求发起新委托，原记录会保留在项目历史里。')}</p>
    {form}
  </dialog>{settings}</>;
}

export function EditDialog(props: Edit & { parent: Run; onCreated: (run: Run) => void; onClose: () => void }) {
  const status = useResource<Status>(projectStatusPath(props.parent.id), { timeoutMs: 12000 });
  return <CustomizationComposer status={status} {...props} />;
}
