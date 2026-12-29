import { useState } from 'react';
import type { RunSummary } from '../../../../../customization/contract';
import type { KnowledgeItem, KnowledgeKind, RetiredKnowledge } from '../../../../../customization/src/knowledge-contract';
import { knowledgeFindings } from '../../../../../customization/src/knowledge-contract';
import Select from '../../components/primitives/Select';
import { postJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import { problem, runHref, runsPath } from './service';
import { KnowledgeAssessment, KnowledgeFlags, findingLabel } from './KnowledgeAssessment';
import { KnowledgeSharing, RetiredReceipts } from './KnowledgeSharing';

const path = '/api/customization/knowledge';
const itemPath = (item: KnowledgeItem) => path + '/' + encodeURIComponent(item.id);
const small = 'btn btn--sm';
type Save = (url: string, body: object) => void;

function Editor({ item, runId, save, cancel, busy }: {
  item?: KnowledgeItem; runId?: string; save: Save; cancel: () => void; busy: boolean;
}) {
  const { t } = useI18n();
  const runs = useResource<RunSummary[]>(!item && !runId ? runsPath : null);
  const [kind, setKind] = useState<KnowledgeKind>(item?.kind ?? 'method');
  return <form className="grid min-w-0 gap-3 rounded-xl border border-line bg-inset p-3"
    onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const script = String(form.get('script') ?? '');
      const text = { title: form.get('title'), body: form.get('body'), basis: form.get('basis'),
        appliesTo: form.get('appliesTo'), ...(script.trim() && { script }) };
      if (item) save(itemPath(item) + '/update', { ...text, version: item.version, runId: item.scopeRunId });
      else save(path, { ...text, kind, runId: runId || form.get('runId') });
    }}>
    <h3 className="font-medium">{item ? t('Revise entry', '修订条目') : t('New entry', '新增条目')}</h3>
    {!item && !runId && <label className="field min-w-0">
      <span className="field__label">{t('Source run', '所属项目的运行记录')}</span>
      <select className="input min-w-0 max-w-full" name="runId" required defaultValue="">
        <option value="" disabled>{t('Choose a run', '请选择运行记录')}</option>
        {runs.data?.map(run => <option key={run.id} value={run.id}>{run.title} #{run.id.slice(0, 7)}</option>)}
      </select>
      {runs.error ? <span role="alert">{t('Could not read history.', '无法读取运行历史。')}</span>
        : runs.data?.length === 0 && <span className="field__hint">{t('Start a project first.', '请先发起一次定制。')}</span>}
    </label>}
    {!item && <label className="field">
      <span className="field__label">{t('Type', '类型')}</span>
      <select className="input" value={kind} onChange={event => setKind(event.target.value as KnowledgeKind)}>
        <option value="method">{t('Method Skill', '方法 Skill')}</option>
        <option value="experience">{t('Lesson', '经验')}</option>
      </select>
    </label>}
    <label className="field">
      <span className="field__label">{t('Title', '名称')}</span>
      <input className="input" required name="title" defaultValue={item?.title} />
    </label>
    <label className="field">
      <span className="field__label">{kind === 'method' ? t('When and how to use it', '适用条件与操作步骤')
        : t('What to remember', '经验与适用范围')}</span>
      <textarea className="textarea text-sm" name="body" rows={5} required defaultValue={item?.body} />
    </label>
    <label className="field">
      <span className="field__label">{t('Evidence and limitations', '依据与局限')}</span>
      <textarea className="textarea text-sm" name="basis" rows={2} required defaultValue={item?.basis}
        placeholder={t('Summarize observations without raw examples.', '简述观察结果，去掉原始案例和答案。')} />
    </label>
    <label className="field">
      <span className="field__label">{t('Applicability', '适用范围')}</span>
      <select name="appliesTo" className="input" defaultValue={item?.appliesTo ?? 'rules'}>
        <option value="rules">{t('Depends on project requirements', '依赖业务规则')}</option>
        <option value="general">{t('Independent of project rules', '与业务规则无关')}</option>
      </select>
    </label>
    {kind === 'method' && <details open={!!item?.script}>
      <summary className="cursor-pointer">{t('Optional Python script', '附带 Python 脚本（可选）')}</summary>
      <label className="field mt-2">
        <span className="field__hint">{t('Use the public trial and reference strings. Print the result. Other projects need separate permission.',
          '使用 trial 和 reference 两个公开字符串，print 输出。仅在隔离环境运行，其他项目需单独授权。')}</span>
        <textarea className="textarea font-mono text-sm" rows={5} name="script" aria-label={t('Script', '脚本')}
          spellCheck={false} defaultValue={item?.script} placeholder="print(len(trial.splitlines()))" />
      </label>
    </details>}
    <p className="text-xs text-muted">{t('Keep out private tests and credentials. Saving makes this version project-only and reserves editing for you.',
      '请勿填写验收内容或凭据。保存后仅本项目可用，只有你能继续修改。')}</p>
    <div className="flex gap-2">
      <button className={small + ' btn--primary'} type="submit" disabled={busy}>{t('Save privately', '保存到项目')}</button>
      <button className={small} type="button" disabled={busy} onClick={cancel}>{t('Cancel', '取消')}</button>
    </div>
  </form>;
}

function Content({ item }: { item: KnowledgeItem }) {
  const { t } = useI18n();
  const [show, setShow] = useState(false);
  const outcomes = {
    pass: t('Matched example', '符合示例预期'), mismatch: t('Example mismatch', '示例不匹配'),
    completed: t('Script completed', '脚本已运行'), error: t('Run failed', '运行失败'),
  };
  return <div className="grid min-w-0 gap-2 [overflow-wrap:anywhere]">
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
      <span>{item.author === 'agent' ? t('By agent', '定制 Agent 编写') : t('By you', '你编写')}</span>
      <a className="text-accent-ink" href={runHref(item.runId)}>{t('Source run', '来源记录')} #{item.runId.slice(0, 7)}</a>
      {!item.effectiveness && item.kind === 'method' && <span>{t('Runs referencing this version', '引用该版本的运行次数')} {item.applications}</span>}
    </div>
    <p className="whitespace-pre-wrap">{item.body}</p>
    <p className="text-xs text-muted">{item.appliesTo === 'general'
      ? t('Independent of project rules', '与业务规则无关')
      : t('Check applicability against the current requirements and evidence', '可结合当前要求和证据判断适用性')}
      {item.reviewedAt && ' / ' + t('Status changed', '状态变更') + ' ' + new Date(item.reviewedAt).toLocaleString()}</p>
    {item.script && <section className="grid min-w-0 gap-2">
      <button type="button" className={small + ' justify-self-start'} aria-expanded={show} onClick={() => setShow(!show)}>
        {show ? t('Hide script', '收起脚本') : t('Inspect Python script', '查看 Python 脚本')}
      </button>
      {show && <Script code={item.script} />}
      <div className="grid gap-1 text-xs text-muted">
        <span>{item.authorized ? t('Execution allowed for this project', '本项目允许执行此版本') : t('Execution disabled for this project', '本项目未授权执行此版本')}</span>
        {item.lastTest && <span>{t('Latest test', '最近试用')} / {outcomes[item.lastTest.result]} / {new Date(item.lastTest.at).toLocaleString()}</span>}
        {item.lastUse && <span>{t('Latest application', '最近应用')} / {outcomes[item.lastUse.result]} / {new Date(item.lastUse.at).toLocaleString()}</span>}
        {item.lastUse && <span>{t('Completion does not establish an improvement.', '运行成功仅说明脚本已执行，仍需对照任务结果。')}</span>}
      </div>
    </section>}
    <section className="rounded-lg bg-inset px-3 py-2">
      <h4 className="mb-1 text-xs font-medium text-muted">{t('Evidence and limitations', '依据与局限')}</h4>
      <p className="whitespace-pre-wrap">{item.basis}</p>
    </section>
  </div>;
}

function Versions({ item, scope }: { item: KnowledgeItem; scope: string }) {
  const { t } = useI18n();
  const history = useResource<{ versions: KnowledgeItem[] }>(scope + '/' + encodeURIComponent(item.id));
  if (history.error) return <p role="alert">{t('Could not load history.', '无法读取历史版本。')}</p>;
  if (!history.data) return <p role="status">{t('Loading…', '正在读取…')}</p>;
  return <div className="grid gap-3">
    {history.data.versions.filter(row => row.version < item.version).map(row =>
      <section className="grid gap-2 border-t border-line pt-3" key={row.version}>
        <h4 className="font-medium [overflow-wrap:anywhere]">v{row.version} {row.title}</h4>
        <Content item={row} />
        <KnowledgeAssessment item={row} />
      </section>)}
  </div>;
}

function Script({ code }: { code: string }) {
  return <pre className="max-h-60 overflow-auto rounded-lg bg-inset p-3 text-xs">{code}</pre>;
}

function TestMethod({ item, busy, save, cancel }: { item: KnowledgeItem; busy: boolean; save: Save; cancel: () => void }) {
  const { t } = useI18n();
  return <form className="grid gap-3 rounded-xl border border-line p-3" onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    save(itemPath(item) + '/test', { version: item.version, runId: item.scopeRunId, trial: form.get('trial'),
      expected: form.get('expected'), reference: form.get('reference') || undefined });
  }}>
    <p className="text-xs text-muted">{t('Run a public sample offline for up to 30 seconds. No model calls. Testing is optional and does not change execution permissions.',
      '使用公开示例离线试跑，最长 30 秒，不调用模型。试算可选，结果不会改变执行权限。')}</p>
    <label className="field"><span className="field__label">{t('Example input', '示例输入')}</span>
      <textarea className="textarea text-sm" rows={2} name="trial" required /></label>
    <label className="field"><span className="field__label">{t('Example reference (optional)', '示例资料（可选）')}</span>
      <textarea className="textarea text-sm" rows={2} name="reference" /></label>
    <label className="field"><span className="field__label">{t('Expected output', '预期输出')}</span>
      <textarea className="textarea text-sm" rows={2} name="expected" required /></label>
    <div className="flex gap-2">
      <button type="submit" className={small + ' btn--primary'} disabled={busy}>{t('Run example', '运行示例')}</button>
      <button type="button" className={small} onClick={cancel} disabled={busy}>{t('Cancel', '取消')}</button>
    </div>
  </form>;
}

type Action = 'edit' | 'share' | 'delete' | 'versions' | 'invalidate' | 'confirm' | 'authorize' | 'test';
export default function KnowledgePanel({ runId }: { runId?: string }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState('');
  const [finding, setFinding] = useState('');
  const [creating, setCreating] = useState(false);
  const [action, setAction] = useState<{ id: string; name: Action }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const listUrl = runId && !all ? path + '/project/' + encodeURIComponent(runId) : path;
  const result = useResource<{ projectId?: string; items: KnowledgeItem[]; retired?: RetiredKnowledge[] }>(listUrl);
  const needle = query.trim().toLowerCase();
  const items = (result.data?.items ?? []).filter(item =>
    [item.title, item.body, item.basis].some(value => value.toLowerCase().includes(needle)) &&
    (!finding || (finding === 'effective' ? item.effectiveness?.feedback.effective :
      item.effectiveness?.findings.some(value => value === finding))));

  function reset() {
    setAction(undefined);
    setCreating(false);
    setError('');
    setNotice('');
  }
  async function save(target: string, body: object) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const response = await postJson<{ result?: string; error?: string; stdout?: string; deletionScope?: object }>(target, body);
      if (response.error) {
        result.refresh();
        setError(response.error + (response.stdout ? ' ' + t('Output', '实际输出') + ' ' + response.stdout : ''));
        return;
      }
      reset();
      if (creating) { setQuery(''); setFinding(''); }
      setNotice(response.deletionScope ? t('Deleted from the knowledge store. Copies outside it are unchanged.', '已删除知识库原件，外部副本未受影响。')
        : response.result === 'pass' ? t('The example passed.', '示例试用通过。') : t('Changes saved.', '更改已保存。'));
      result.refresh();
    } catch (reason) {
      result.refresh();
      setError(problem(reason, t('Could not save your changes.', '未能保存更改。')));
    } finally {
      setBusy(false);
    }
  }
  return <div className="grid min-w-0 gap-4 text-sm" id="customization-knowledge-panel">
    <p className="text-muted">{t('The customization agent can reuse these methods and lessons. They stay out of delivered plugins.',
      '定制 Agent 可查阅经验、引用方法来规划工作。这里的条目不会随插件交付。')}</p>
    <div className="flex flex-wrap items-center gap-2">
      {runId && [false, true].map(value =>
        <button type="button" key={String(value)} disabled={busy} aria-pressed={all === value}
          className={small + ' btn--ghost aria-pressed:bg-accent-soft aria-pressed:text-accent-ink'}
          onClick={() => { reset(); setAll(value); }}>
          {value ? t('All projects', '全部项目') : t('This project + shared', '本项目与共享')}
        </button>)}
      <button type="button" disabled={busy} className={small + ' ms-auto'}
        onClick={() => { reset(); result.refresh(); }}>{t('Refresh', '刷新')}</button>
      <button type="button" className={small + ' btn--primary'} disabled={busy || creating}
        onClick={() => { reset(); setCreating(true); }}>{t('New entry', '新增条目')}</button>
    </div>
    {notice && <p role="status" className="text-accent-ink">{notice}</p>}
    {creating && <Editor runId={all ? undefined : runId} save={save} cancel={reset} busy={busy} />}
    {!action && error && <p className="text-bad" role="alert">{error}</p>}
    <div className="flex min-w-0 items-center gap-2">
      <input type="search" className="input min-w-0 flex-1" aria-label={t('Search knowledge', '搜索方法与经验')}
        placeholder={t('Search titles, text and evidence', '搜索名称、正文和依据')} value={query}
        onChange={event => setQuery(event.target.value)} />
      {(finding || result.data?.items.some(item => item.effectiveness)) && <Select id="customization-knowledge-filter"
        aria-label={t('Filter by evidence', '按使用情况筛选')} value={finding} onValueChange={setFinding}
        options={[{ value: '', label: t('All entries', '全部条目') },
          { value: 'effective', label: t('Reported effective', '用户认为有效') },
          ...knowledgeFindings.map(value => ({ value, label: findingLabel(value, t) }))]} />}
    </div>
    {result.error ? <p role="alert">{t('Could not read entries. Try refreshing.', '无法读取条目，请刷新重试。')}</p>
      : result.loading ? <p role="status">{t('Loading…', '正在读取…')}</p>
      : !items.length ? <p className="rounded-xl bg-inset p-5 text-center text-muted">{needle || finding
        ? t('No matches.', '没有匹配的条目。') : t('Methods and lessons will appear here.', '你和定制 Agent 保存的方法与经验会出现在这里。')}</p>
      : items.map(item => {
        const foreign = result.data?.projectId && item.projectId !== result.data.projectId;
        const selected = action?.id === item.id ? action.name : undefined;
        const choose = (name: Action) => { reset(); setAction({ id: item.id, name }); };
        const url = itemPath(item);
        const version = { version: item.version };
        const scope = { ...version, runId: item.scopeRunId };
        const controls = {
          delete: { text: t('Delete all versions from the knowledge store and revoke access? Each project keeps its usage and feedback records. The originals will no longer be available for review. Existing backups, copies in workbenches or tryouts, and material sent to models are outside this deletion.',
            '从知识库删除全部版本的原文和脚本并撤回共享？各项目保留使用记录与反馈，但无法核对已删除的原件。已有备份、工作台或试跑副本和已发给模型的内容不在删除范围内。'),
            label: t('Confirm deletion', '确认删除'), body: version },
          authorize: {
            text: item.authorized ? t('Disable this script in this project?', '禁止本项目继续执行此版本的脚本？')
              : t('After reviewing the script, allow this project to run it in isolation on public trial and reference text?',
                '请核对下方脚本。授权后本项目可在隔离环境中使用公开试用输入与资料执行此版本。'),
            label: item.authorized ? t('Disable', '确认禁用') : t('Allow execution', '确认授权'),
            body: { ...scope, enabled: !item.authorized },
          },
          confirm: { text: t('Enable this version again?', '重新启用该版本？'),
            label: t('Enable', '启用'), body: { ...scope, enabled: true } },
          invalidate: { text: foreign ? t('Disable this entry here?', '在当前项目中停用这条共享内容？')
              : t('Disable future use in all projects? Existing read access and history will remain.', '在所有项目中停用此条目？以往记录和现有阅读权限会保留。'),
            label: t('Disable', '确认停用'), body: { ...scope, enabled: false } },
        };
        const control = selected && selected in controls ? controls[selected as keyof typeof controls] : undefined;
        return <details key={item.id + item.version} className="min-w-0 rounded-xl border border-line p-3">
          <summary className="cursor-pointer [overflow-wrap:anywhere]">
            <span className="font-medium">{item.title}</span>
            <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted">
              <span>{item.kind === 'method' ? t('Method Skill', '方法 Skill') : t('Lesson', '经验')}</span>
              <span>v{item.version}</span>
              {item.script && <span>Python</span>}
              {item.state !== 'active' && <span className="badge badge--warn">{item.disabledByOwner
                ? t('Disabled by source project', '来源项目已停用') : t('Inactive', '已停用')}</span>}
              <KnowledgeFlags item={item} />
              <span className={item.shared ? 'text-accent-ink' : ''}>{foreign ? t('From another project', '其他项目共享')
                : item.shared ? t('Shared with selected projects', '已与指定项目共享') : t('Project only', '仅本项目')}</span>
            </span>
          </summary>
          <div className="mt-3 grid min-w-0 gap-3">
            <Content item={item} />
            <KnowledgeAssessment item={item} key={[listUrl, item.scopeRunId, item.effectiveness?.feedbackHistory.length].join('/')} busy={busy || result.refreshing || creating || !!action}
              feedback={item.body ? (value, reason) => save(url + '/feedback', { ...scope, result: value, reason }) : undefined} />
            <p className="text-xs text-muted">{t('Project context', '当前操作所在项目的运行')}
              {' '}<a className="text-accent-ink" href={runHref(item.scopeRunId)}>{t('run', '运行')} #{item.scopeRunId.slice(0, 7)}</a></p>
            {foreign && <p className="text-xs text-muted">{t('Manage the original in All projects.', '在“全部项目”中管理原条目。')}</p>}
            {!selected ? <div className="flex flex-wrap gap-2">
              {item.script && item.authorized && item.state === 'active' &&
                <button type="button" className={small} disabled={busy} onClick={() => choose('test')}>{t('Test script', '试用脚本')}</button>}
              {item.script && <button type="button" className={small} disabled={busy || !item.authorized && item.state !== 'active'}
                onClick={() => choose('authorize')}>{item.authorized ? t('Disable script', '禁用脚本') : t('Review and authorize', '审核并授权')}</button>}
              {item.state !== 'active' && !item.disabledByOwner && <button type="button" className={small} disabled={busy || !item.body}
                onClick={() => choose('confirm')}>{t('Enable', '重新启用')}</button>}
              {item.state !== 'inactive' && <button type="button" className={small} disabled={busy}
                onClick={() => choose('invalidate')}>{t('Disable', '停用')}</button>}
              {!foreign && <>
                <button type="button" className={small} disabled={busy || !item.body} onClick={() => choose('edit')}>{t('Edit', '修订')}</button>
                <button type="button" className={small} disabled={busy || !item.shared && (!item.body || item.state !== 'active')} onClick={() => choose('share')}>
                  {item.shared ? t('Manage access', '管理共享') : t('Share with a project', '共享到指定项目')}</button>
                {item.version > 1 && <button type="button" className={small} disabled={busy} onClick={() => choose('versions')}>
                  {t('Version history', '历史版本')}</button>}
                <button type="button" className={small + ' ms-auto text-bad'} disabled={busy} onClick={() => choose('delete')}>{t('Delete', '删除')}</button>
              </>}
            </div>
              : selected === 'edit' ? <Editor item={item} save={save} cancel={reset} busy={busy} />
              : selected === 'share' ? <KnowledgeSharing item={item} url={url} save={save} cancel={reset} busy={busy} />
              : selected === 'test' ? <TestMethod item={item} save={save} cancel={reset} busy={busy} />
              : <>
                {selected === 'versions' ? <Versions item={item} scope={listUrl} /> : <p>{control?.text}</p>}
                {selected === 'authorize' && item.script && !item.authorized && <Script code={item.script} />}
                <div className="flex flex-wrap gap-2">
                  {control && <button type="button" className={small + ' btn--primary'} disabled={busy}
                    onClick={() => save(url + '/' + (selected === 'confirm' || selected === 'invalidate' ? 'review' : selected), control.body)}>
                    {control.label}
                  </button>}
                  <button type="button" className={small} disabled={busy} onClick={reset}>
                    {selected === 'versions' ? t('Close history', '收起历史') : t('Cancel', '取消')}</button>
                </div>
              </>}
            {selected && error && <p className="text-bad" role="alert">{error}</p>}
          </div>
        </details>;
      })}
    {runId && !all && result.data?.retired &&
      <RetiredReceipts receipts={result.data.retired} runId={runId} save={save} busy={busy || !!action || creating} />}
  </div>;
}
