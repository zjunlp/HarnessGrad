import { useEffect, useRef, useState } from 'react';
import { Skeleton } from '../../components/primitives/Feedback';
import SegmentedControl from '../../components/primitives/SegmentedControl';
import { confirmDiscard } from '../../core/confirmation';
import { ApiError, asRecord, getJson, postJson } from '../../core/http';
import { useNavigationGuard } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import { closeOnBackdrop, useDialog } from '../../shell/useDialog';
import type { Harness, Status } from '../../../../../customization/contract';
import type { CustomizationSettings, SettingsProbe } from '../../../../../customization/src/settings-contract';
import { HarnessTrialFields, ModelSettingsFields, NetworkSettingsFields, SearchSettingsFields } from './CustomizationSettingsFields';
import { nativeSearchTested, problem, settingsPath, settingsSaved, statusPath } from './service';
import { draftSearchStatus, editSettings, prepareSettings, recordNativeTest, sections, settingsDraft, validProxy,
  type Section, type SettingsDraft } from './settingsInput';
import { settingsMessage } from './settingsMessages';
import DiscoverySettingsDialog from './DiscoverySettingsDialog';
import ServiceError from './ServiceError';
import { legacyHarness } from './answerHarness';

type Props = { harness?: Harness; onClose: () => void; onSaved?: () => void };
type Notice = { ok: boolean; message: string; stale?: boolean };
type Action = 'save' | 'test' | 'trial' | 'reload';

function ProbeResult({ result }: { result?: Notice }) {
  const { t } = useI18n();
  return <p role={result && !result.ok ? 'alert' : 'status'}
    className={'mt-2 text-xs ' + (!result ? 'text-muted' : result.ok ? 'text-ok' : 'error')}>
    {result?.message ?? t('No test result for these settings yet.', '当前设置尚无测试结果。')}
  </p>;
}

export default function CustomizationSettingsDialog({ harness = legacyHarness, onClose, onSaved }: Props) {
  const { t } = useI18n();
  const dialog = useDialog(true);
  const query = useResource<CustomizationSettings>(settingsPath, { timeoutMs: 12000,
    load: (url, signal) => getJson(url, { signal, cache: 'no-store' }) });
  const [latest, setLatest] = useState<CustomizationSettings>();
  const saved = latest ?? query.data;
  const [edits, setEdits] = useState<SettingsDraft>();
  const draft = edits ?? (saved && settingsDraft(saved));
  const [section, setSection] = useState<Section>('planner');
  const model = section === 'planner' || section === 'actor' || section === 'grader';
  const [testHarness, setTestHarness] = useState<Harness>();
  const selectedHarness = testHarness ?? saved?.actor.invalidWireApis?.[0] ?? harness;
  const installed = useResource<Status>(statusPath, { enabled: section === 'actor', timeoutMs: 12000 });
  const versions = installed.data?.harnesses.find(entry => entry.id === selectedHarness)?.versions ?? [];
  const [version, setVersion] = useState('');
  const selectedVersion = versions.includes(version) ? version : '';
  const [pending, setPending] = useState<Action>();
  const [notice, setNotice] = useState<Notice>();
  const [results, setResults] = useState<Partial<Record<Section | 'trial', Notice>>>({});
  const [discovery, setDiscovery] = useState(false);
  const active = useRef<AbortController | null>(null);
  const leaving = useRef(false);
  const patch = saved && draft && prepareSettings(saved, draft, t, undefined, selectedHarness).patch;
  const changed = sections.filter(name => patch?.[name] !== undefined);
  const dirty = changed.length > 0;
  const busy = Boolean(pending);
  const discard = t('Discard changes to Harness customization settings?', '放弃未保存的 Harness 定制设置吗？');
  const titles = { planner: t('Customization model', '定制模型'), actor: t('Answer model', '答题模型'),
    grader: t('Grading model', '评分模型'),
    search: t('Web search', '联网搜索'), network: t('Network & proxy', '联网与代理') };
  useNavigationGuard(dirty || busy ? () => leaving.current ? null : discard : null);
  useEffect(() => () => active.current?.abort(), []);

  async function close() {
    if (active.current || (dirty && !await confirmDiscard(discard))) return;
    leaving.current = true;
    // Let the browser restore focus to the opener before React unmounts the dialog.
    dialog.current?.close();
    onClose();
  }

  function select(name: Section) {
    setSection(name);
    setNotice(value => value?.stale ? value : undefined);
  }

  function change(update: Partial<SettingsDraft>) {
    if (!draft) return;
    setEdits(editSettings(draft, update));
    setNotice(value => value?.stale ? value : undefined);
    if (model) setResults(previous => ({
      ...previous, [section]: undefined,
      ...(section === 'actor' && { trial: undefined }),
      ...(section === 'planner' && draft.grader.shared && { grader: undefined }),
    }));
  }

  function cancelTest() {
    if (pending !== 'test' && pending !== 'trial') return;
    active.current?.abort();
    setNotice({ ok: false, message: t('Stopped waiting for the test. The request may already have been sent.',
      '已停止等待测试结果，请求可能已发出。') });
  }

  function acceptSearchTest(payload: unknown, outcome: 'passed' | 'failed') {
    const search = asRecord(asRecord(payload)?.search);
    if (!saved || !draft || draft.search.provider !== 'native' || search?.provider !== 'native'
      || search.tested !== outcome) return;
    const next = recordNativeTest(saved, draft, changed, outcome);
    setLatest(next.saved);
    setEdits(next.draft);
    window.dispatchEvent(new Event(nativeSearchTested));
  }

  async function submit(action: Action) {
    if (!draft || !saved || active.current) return;
    if (action === 'reload' && dirty && !await confirmDiscard(discard)) return;
    if (action === 'test' && section === 'network') {
      const ok = validProxy(draft.network.proxy);
      const success = draft.network.proxy.trim()
        ? t('Valid proxy format. Connectivity was not tested.', '代理格式正确，未测试连通性。')
        : t('Direct access. No proxy is set.', '未设置代理，将直接访问。');
      setNotice({ ok, message: ok ? success : t('Use an HTTP(S) host and optional port, without credentials, path or query.',
        '请检查代理地址格式。仅填写 HTTP(S) 主机和可选端口，不含凭据、路径或查询参数。') });
      return;
    }
    if (action === 'trial' && (section !== 'actor' || !selectedVersion)) return;
    const probe: SettingsProbe | undefined = action === 'trial'
      ? { target: 'harness', harness: selectedHarness, harnessVersion: selectedVersion }
      : action === 'test' && section !== 'network' ? { target: section === 'actor' ? selectedHarness : section } : undefined;
    const target = probe?.target === 'harness' ? probe.harness : probe?.target;
    const resultKey = action === 'trial' ? 'trial' : section;
    function showResult(value: Notice | undefined) {
      if (model && probe && !value?.stale) setResults(previous => ({ ...previous, [resultKey]: value }));
      else setNotice(value);
    }
    const { patch, issue } = prepareSettings(saved, draft, t, target, selectedHarness);
    if (action !== 'reload' && issue) {
      setSection(issue.section);
      setNotice({ ok: false, message: issue.message });
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    // The service owns probe budgets. Keep manual cancellation available while it runs.
    const signal = target ? controller.signal : AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]);
    setPending(action);
    setNotice(undefined);
    try {
      if (probe) {
        showResult(undefined);
        const result = await postJson<{ message: string }>(settingsPath + '/test', { ...probe, ...patch }, { signal });
        if (controller.signal.aborted) return;
        if (!result?.message) throw new Error();
        if (target === 'search') acceptSearchTest(result, 'passed');
        showResult({ ok: true, message: settingsMessage(result.message, t, t('Test completed.', '测试已完成。')) });
      } else {
        const result = action === 'reload' ? await getJson<CustomizationSettings>(settingsPath, { signal, cache: 'no-store' })
          : await postJson<CustomizationSettings>(settingsPath, patch, { signal });
        if (!result?.revision) throw new Error();
        setLatest(result);
        setEdits(undefined);
        if (action === 'reload') {
          setResults({});
          setVersion('');
        } else {
          // Saving the tested draft can clear an invalid protocol flag. Keep
          // the same harness selected so its result stays with that harness.
          setTestHarness(selectedHarness);
        }
        setNotice({ ok: true, message: action === 'save' ? t('Settings saved.', '设置已保存。') : t('Settings reloaded.', '已重新载入设置。') });
        window.dispatchEvent(new Event(settingsSaved));
        onSaved?.();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const status = error instanceof ApiError ? error.status : undefined;
      if (target === 'search' && error instanceof ApiError && status === 400) acceptSearchTest(error.payload, 'failed');
      const stale = status === 412;
      const fallback = target ? t('Test failed. Check the service and try again.', '测试失败，请检查服务后重试。')
        : t('Could not confirm settings. Reload to check.', '未能确认设置，请重新载入核对。');
      const message = stale ? target === 'search'
        ? t('Settings or search results changed. Reload to check.', '配置或搜索测试结果已更新，请重新载入。')
        : t('These settings changed elsewhere. Reload before saving.', '设置已在其他地方更改，请重新载入后再保存。')
        : settingsMessage(problem(error, fallback), t, fallback);
      showResult({ ok: false, message, stale: stale || (!target && !status) });
    } finally {
      active.current = null;
      setPending(undefined);
    }
  }

  const reset = draft?.reset[section];
  const check = section === 'network';
  const allowTest = section === 'grader' ? !(draft?.grader.shared && draft.reset.planner)
    : section !== 'search' || (draft?.search.provider !== 'disabled' && draft?.network.enabled
      && !draft.reset.network && !(draft.search.provider === 'native' && draft.reset.planner));
  const fields = saved && draft && { saved, draft, change, busy };
  return <dialog id="customization-settings" ref={dialog} aria-labelledby="customization-settings-heading"
    className="dialog text-sm [overflow-wrap:anywhere]" onClick={event => closeOnBackdrop(event, close)}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); void close(); }}>
    <header className="mb-4 flex items-start justify-between gap-3">
      <div>
        <h2 className="text-lg font-semibold" id="customization-settings-heading">{t('Harness customization settings', 'Harness 定制设置')}</h2>
        <p className="mt-1 text-xs text-muted">{t('Resuming a run requires its original models and thinking levels.', '续跑时需沿用原模型和思考强度。')}</p>
      </div>
      <button type="button" id="customization-settings-discovery" className="btn btn--sm ms-auto shrink-0"
        aria-haspopup="dialog" disabled={busy || !saved} onClick={() => setDiscovery(true)}>{t('Plugin sources', '插件来源')}</button>
      <button type="button" className="btn btn--ghost size-8 min-h-0 p-0 text-lg" aria-label={t('Close', '关闭')}
        disabled={busy} onClick={close}>×</button>
    </header>
    {!saved || !draft || !fields ? query.error ? <ServiceError error={query.error} retry={query.refresh}
      message={t('Could not load customization settings.', '无法读取定制设置。')} />
      : <Skeleton label={t('Loading settings…', '正在读取设置…')} /> : <>
      <SegmentedControl id="customization-settings-tabs" label={t('Settings section', '设置栏目')} selection={section}>
        {sections.map(name => <button key={name} type="button" disabled={busy} id={'customization-settings-tab-' + name}
          className="btn btn--sm" aria-pressed={name === section} onClick={() => select(name)}>
          {titles[name]}{changed.includes(name) && <span className="size-1.5 rounded-full bg-accent" role="img" aria-label={t('Unsaved', '未保存')} />}
        </button>)}
      </SegmentedControl>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted">{reset ? t('Will restore on save', '保存后恢复启动配置')
          : changed.includes(section) ? t('Unsaved changes', '本栏已修改，尚未保存')
            : saved[section].overridden ? t('Custom settings', '使用自定义配置') : t('Service startup configuration', '使用服务启动配置')}</span>
        {saved[section].overridden && <button type="button" id="customization-settings-reset" disabled={busy}
          className="btn btn--sm btn--ghost text-accent-ink" onClick={() => change({ reset: { ...draft.reset, [section]: !reset } })}>
          {reset ? t('Undo restore', '撤销恢复') : t('Restore startup settings', '恢复启动配置')}
        </button>}
      </div>
      {reset ? <p className="mt-3 rounded-lg bg-inset p-3">
        {t('Saving removes the override for this section. You can review the service values after saving.',
          '保存后将移除本栏的自定义配置，届时可查看服务启动时的设置。')}
      </p> : <>
        <fieldset key={section} disabled={busy} className="mt-3 grid min-w-0 gap-3" aria-label={titles[section]}>
          {model ? <ModelSettingsFields {...fields} section={section} harness={selectedHarness}
            chooseHarness={value => {
              setTestHarness(value);
              setVersion('');
              setResults(previous => ({ ...previous, actor: undefined, trial: undefined }));
              select('actor');
            }} />
            : check ? <NetworkSettingsFields {...fields} />
              : <SearchSettingsFields {...fields} showNetwork={() => select('network')}
                current={draftSearchStatus(saved, draft, changed)} />}
        </fieldset>
        {allowTest && <div className="mt-4 flex flex-wrap items-center gap-2">
          <button type="button" className="btn btn--sm" id="customization-settings-test" disabled={busy || notice?.stale} onClick={() => submit('test')}>
            {pending === 'test' ? t('Testing…', '正在测试…') : check ? t('Check format', '校验格式')
              : model ? t('Test model API', '测试模型接口') : t('Test web search', '测试联网搜索')}
          </button>
          {pending === 'test' && <button type="button" className="btn btn--sm" onClick={cancelTest}>
            {t('Stop waiting', '停止等待')}
          </button>}
          {!check && <span className="text-xs text-muted">{model
            ? t('Checks whether the model can return a test tool call. No tool runs. The request may incur charges.',
              '检查模型能否返回指定的工具调用。测试不执行工具，请求可能产生费用。')
            : t('Tests use the form values and may incur charges.', '测试使用当前表单内容，可能产生费用。')}</span>}
        </div>}
        {allowTest && model && pending !== 'test' && <ProbeResult result={results[section]} />}
        {section === 'actor' && (installed.loading
          ? <p className="mt-3 text-xs text-muted">{t('Checking installed versions…', '正在检查已安装版本…')}</p>
          : installed.error ? <ServiceError error={installed.error} retry={installed.refresh}
            message={t('Could not check installed versions.', '无法读取已安装版本。')} />
          : <>
            <HarnessTrialFields harness={selectedHarness} versions={versions} version={selectedVersion}
              choose={value => { setVersion(value); setResults(previous => ({ ...previous, trial: undefined })); }}
              busy={busy || !!notice?.stale} run={() => submit('trial')} running={pending === 'trial'} />
            {pending === 'trial' ? <button type="button" className="btn btn--sm mt-2" onClick={cancelTest}>
              {t('Stop waiting', '停止等待')}
            </button> : !!selectedVersion && <ProbeResult result={results.trial} />}
          </>)}
      </>}
      {notice && <div id="customization-settings-message" role={notice.ok ? 'status' : 'alert'}
        className={'mt-3 flex flex-wrap items-center gap-2 ' + (notice.ok ? 'text-ok' : 'error')}>
        {notice.message}
        {notice.stale && <button type="button" className="btn btn--sm" onClick={() => submit('reload')}>{t('Reload', '重新载入')}</button>}
      </div>}
      <footer className="mt-5 flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
        {dirty && <span className="me-auto text-xs text-muted">{t(changed.length === 1 ? '1 unsaved section' : changed.length + ' unsaved sections',
          changed.length + ' 项设置待保存')}</span>}
        <button type="button" className="btn" disabled={busy} onClick={close}>{dirty ? t('Cancel', '取消') : t('Done', '完成')}</button>
        <button type="button" className="btn btn--primary" id="customization-settings-save" disabled={busy || !dirty || notice?.stale}
          onClick={() => submit('save')}>{pending === 'save' ? t('Saving…', '正在保存…') : t('Save changes', '保存更改')}</button>
      </footer>
    </>}
    {discovery && <DiscoverySettingsDialog onClose={() => setDiscovery(false)} />}
  </dialog>;
}
