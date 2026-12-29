import { FieldLabel } from '../../components/primitives/Feedback';
import Select from '../../components/primitives/Select';
import { useI18n } from '../../core/preferences';
import type { CustomizationSettings, Protocol } from '../../../../../customization/src/settings-contract';
import type { ThinkingLevel } from '../../../../../customization/src/thinking';
import type { Harness, SearchStatus } from '../../../../../customization/contract';
import { describeSearch } from './searchStatus';
import { editions, providerNames } from './settingsMessages';
import { actorProtocol, editSearch, keepKey, searchDraft, searchEndpoint, thinkingOptions,
  type ModelSection, type Section, type SettingsDraft } from './settingsInput';
import { thinkingLabel } from './modelThinking';
import { actorTests, actorWires, harnessName, wireLabel, wireOptions } from './answerHarness';

type Fields = {
  saved: CustomizationSettings;
  draft: SettingsDraft;
  change: (patch: Partial<SettingsDraft>) => void;
  busy: boolean;
};

function Input({ name, label, value, onChange, placeholder, secret, optional }: {
  name: string; label: string; value: string; onChange: (value: string) => void; placeholder?: string;
  secret?: boolean; optional?: boolean;
}) {
  return <label className="field">
    <FieldLabel required={!optional}>{label}</FieldLabel>
    <input className="input" id={'customization-settings-' + name} type={secret ? 'password' : 'text'}
      autoComplete={secret ? 'new-password' : 'off'} autoCapitalize="none" spellCheck={false}
      value={value} placeholder={placeholder} onChange={e => onChange(e.currentTarget.value)} />
  </label>;
}

function Credential({ section, saved, draft, change }: Fields & { section: Exclude<Section, 'network'> }) {
  const { t } = useI18n();
  const keep = keepKey(saved, draft, section);
  const optional = section === 'search' && draft.search.provider === 'searxng';
  const removing = optional && draft.search.clearKey;
  return <div className="field">
    <Input name={section + '-key'} label={t('API key', 'API 密钥')} secret value={draft[section].apiKey}
      optional={keep || optional}
      placeholder={removing ? t('Will be removed on save', '保存后移除密钥')
        : keep ? t('Configured, leave blank to keep', '已配置，留空沿用')
          : optional ? t('Optional', '选填') : t('Enter an API key', '请填写 API 密钥')}
      onChange={apiKey => change(section === 'search' ? { search: editSearch(draft.search, { apiKey }) }
        : { [section]: { ...draft[section], apiKey } })} />
    {optional && keep && <label className="flex items-center gap-1.5 text-xs text-muted">
      <input type="checkbox" checked={removing} onChange={e => change({ search: editSearch(draft.search, { clearKey: e.currentTarget.checked }) })} />
      {t('Remove the saved key', '移除已保存的密钥')}
    </label>}
  </div>;
}

export function ModelSettingsFields(props: Fields & { section: ModelSection; harness: Harness; chooseHarness: (h: Harness) => void }) {
  const { t } = useI18n();
  const { section, draft, saved, change, busy, harness, chooseHarness } = props;
  const sharing = section === 'grader' && <label className="flex items-center gap-2 font-medium">
    <input type="checkbox" id="customization-settings-grader-shared" checked={draft.grader.shared}
      onChange={event => change({ grader: { ...draft.grader, shared: event.currentTarget.checked } })} />
    {t('Use the customization model and its API key for grading', '评分共用定制模型及其 API 密钥')}
  </label>;
  if (section === 'grader' && draft.grader.shared) return <>
    {sharing}
    <p className="field__hint">{draft.reset.planner
      ? t('Save to see the restored customization model.', '保存后可查看恢复的定制模型。')
      : t('Follows the customization model', '跟随定制模型设置') + ' · ' +
        (draft.planner.model || t('No model configured', '未配置模型'))}</p>
  </>;
  const data = draft[section];
  const wires = actorWires(harness);
  const wire = actorProtocol(saved, draft, harness);
  const setWire = (value: Protocol) => change({ actor: { ...draft.actor, wireApis: { ...draft.actor.wireApis, [harness]: value } } });
  const { levels, value, incompatible } = thinkingOptions(saved, draft, section, harness);
  const levelId = 'customization-settings-' + section + '-thinking-level';
  const hint = !value ? t('The configured thinking level is invalid. Choose a level.', '配置的思考强度无效，请重新选择。')
    : incompatible ? t('This model and protocol do not support the selected level.', '当前模型与协议不支持所选强度，请重新选择。')
    : !data.model.trim() || (section !== 'actor' && !draft[section].wireApi)
      ? t('Enter the model and protocol to see available levels.', '填写模型和协议后可查看支持的强度。')
    : levels.length === 1 ? t('Only the default is available for this model and protocol.', '该模型与协议尚未适配思考强度，仅可使用默认值。')
    : value !== 'default' ? undefined : section === 'actor'
      ? t('No thinking level is requested in the model test.', '测试模型时不指定思考强度。')
      : t('Uses the provider default.', '跟随服务商默认设置。');
  return <>
    {sharing}
    <Input name={section + '-url'} label={t('Base URL', '服务地址')} value={data.baseUrl} placeholder="https://api.example.com/v1"
      onChange={baseUrl => change({ [section]: { ...data, baseUrl, apiKey: '' } })} />
    <div className="grid min-w-0 gap-3 sm:grid-cols-2">
      <Input name={section + '-model'} label={t('Model name', '模型名称')} value={data.model}
        onChange={model => change({ [section]: { ...data, model } })} />
      {section !== 'actor'
        ? <div className="field">
          <label htmlFor="customization-settings-protocol"><FieldLabel>{t('API protocol', 'API 协议')}</FieldLabel></label>
          <Select id="customization-settings-protocol" disabled={busy} value={draft[section].wireApi}
            options={[
              ...(!draft[section].wireApi ? [{ value: '', label: t('Choose protocol', '请选择协议'), disabled: true }] : []),
              { value: 'openai-completions', label: 'Chat Completions' }, { value: 'openai-responses', label: 'Responses' },
            ]}
            onValueChange={value => change({ [section]: { ...draft[section], wireApi: value as Protocol } })} />
        </div>
        : <div className="field">
          <label htmlFor="customization-settings-harness"><FieldLabel>{t('Test harness', '测试所用底座')}</FieldLabel></label>
          <Select id="customization-settings-harness" disabled={busy} value={harness}
            options={actorTests}
            onValueChange={value => chooseHarness(value as Harness)} />
        </div>}
    </div>
    {section === 'actor' && (wires.length > 1 || !wire) && <div className="field">
      {wires.length > 1 ? <>
        <label htmlFor="customization-settings-actor-protocol"><FieldLabel>{t('Default API protocol', '默认 API 协议')}</FieldLabel></label>
        <Select id="customization-settings-actor-protocol" disabled={busy} value={wire} aria-invalid={!wire || undefined}
          options={[...(!wire ? [{ value: '', label: t('Choose protocol', '请选择协议'), disabled: true }] : []), ...wireOptions(wires)]}
          onValueChange={value => setWire(value as Protocol)} />
        <p className="field__hint">{t('Used for this test and, once saved, for new runs. You can override it at launch.',
          '本次测试使用此协议。保存后，新运行默认使用该协议，启动时可以改选。')}</p>
      </> : <button type="button" className="btn btn--sm" disabled={busy} onClick={() => setWire(wires[0])}>
        {t('Restore protocol', '恢复协议')} · {wireLabel(wires[0])}
      </button>}
      {!wire && <p className="text-xs text-warn" role="status">{t('The configured protocol is invalid.', '已配置的协议无效，请重新选择。')}</p>}
    </div>}
    <div className="grid min-w-0 items-start gap-3 sm:grid-cols-2">
      <div className="field">
        <label htmlFor={levelId}><FieldLabel>{t('Thinking level', '思考强度')}</FieldLabel></label>
        <Select id={levelId} value={value} disabled={busy || (levels.length === 1 && !incompatible)}
          aria-invalid={incompatible || undefined} aria-describedby={hint ? levelId + '-hint' : undefined}
          options={[
            ...(incompatible ? [{ value, label: value ? thinkingLabel(value, t) : t('Choose a level', '请选择强度'), disabled: true }] : []),
            ...levels.map(level => ({ value: level, label: thinkingLabel(level, t) })),
          ]}
          onValueChange={level => change({ [section]: { ...data, thinkingLevel: level as ThinkingLevel } })} />
        {hint && <p className={incompatible ? 'text-xs text-warn' : 'field__hint'} id={levelId + '-hint'} role="status">{hint}</p>}
      </div>
      <Credential {...props} />
    </div>
  </>;
}

export function HarnessTrialFields({ harness, versions, version, choose, busy, run, running }: {
  harness: Harness; versions: string[]; version: string; choose: (version: string) => void;
  busy: boolean; run: () => void; running: boolean;
}) {
  const { t } = useI18n();
  const name = harnessName(harness);
  if (!versions.length) return <p className="mt-3 text-xs text-muted">
    {t('No installed version of ' + name + ' is available for a trial.', '没有已安装的 ' + name + ' 版本可供试答。')}
  </p>;
  return <div className="mt-3 grid gap-2 border-t border-line pt-3">
    <div className="flex flex-wrap items-end gap-2">
      <div className="field grow">
        <label htmlFor="customization-settings-harness-version">{t('Installed version of ', '已安装版本 · ') + name}</label>
        <Select id="customization-settings-harness-version" disabled={busy} value={version}
          options={[{ value: '', label: t('Choose a version', '选择试答版本'), disabled: true },
            ...versions.map(value => ({ value, label: value }))]} onValueChange={choose} />
      </div>
      <button type="button" id="customization-settings-trial" className="btn btn--sm" disabled={busy || !version} onClick={run}>
        {running ? t('Running trial…', '正在试答…') : t('Run a trial', '底座试答')}
      </button>
    </div>
    <p className="text-xs text-muted">{t('Starts this harness to read a test file and answer using the form settings. Multiple model requests may incur charges.',
      '启动所选底座，按当前表单设置读取测试文件并作答。可能发出多次模型请求并产生费用。')}</p>
  </div>;
}

export function SearchSettingsFields(props: Fields & { current?: SearchStatus; showNetwork: () => void }) {
  const { t } = useI18n();
  const { saved, draft, busy, change, current, showNetwork } = props;
  const { search } = draft;
  const { provider } = search;
  const options = [{ value: 'disabled', label: t('No web search', '不使用通用网页搜索') },
    { value: 'native', label: t('Model-native search', '模型原生搜索') },
    ...saved.services.map(item => ({ value: item.id, label: t(providerNames[item.id] || item.label, item.label) }))];
  const service = saved.services.find(item => item.id === provider);
  const status = current && describeSearch(current, t);
  return <>
    <div className="customization-file-columns">
      <div className="field">
        <label htmlFor="customization-settings-provider"><FieldLabel>{t('Search service', '搜索服务')}</FieldLabel></label>
        <Select id="customization-settings-provider" disabled={busy} value={provider} options={options.some(option => option.value === provider)
          ? options : [{ value: provider, label: t('Unknown provider', '未知搜索服务'), disabled: true }, ...options]}
          onValueChange={value => change({ search: searchDraft(saved, value) })} />
      </div>
      {!!service?.engines.length && <div className="field">
        <label htmlFor="customization-settings-engine"><FieldLabel>{provider === 'minimax' ? t('Region', '地区') : t('Edition', '搜索版本')}</FieldLabel></label>
        <Select id="customization-settings-engine" value={search.engine} disabled={busy}
          options={service.engines.map(row => ({ value: row.id, label: t(editions[row.id] || row.label, row.label) }))}
          onValueChange={engine => change({ search: editSearch(search, { engine }) })} />
      </div>}
    </div>
    {provider === 'native' && <p className="text-sm text-muted [overflow-wrap:anywhere]">
      {t('Uses the customization model and its API key.', '使用定制模型及其 API 密钥。')}
      {!draft.reset.planner && <span className="ms-1 font-medium text-ink">{draft.planner.model}</span>}
    </p>}
    {searchEndpoint(provider) && <Input name="search-url" label={t('Service URL', '服务地址')} value={search.url}
      placeholder={provider === 'aliyun' ? 'https://example.opensearch.aliyuncs.com' : 'https://search.example.com/search'}
      onChange={url => change({ search: editSearch(search, { url }) })} />}
    {provider === 'aliyun' && <Input name="search-workspace" label={t('Workspace', '工作空间')} value={search.workspace}
      optional placeholder="default" onChange={workspace => change({ search: editSearch(search, { workspace }) })} />}
    {service && <Credential {...props} section="search" />}
    {!draft.reset.network && !draft.network.enabled
      ? <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        {t('All online research is off.', '联网研究已全部关闭。')}
        <button type="button" className="btn btn--sm" onClick={showNetwork}>{t('Network settings', '前往联网设置')}</button>
      </div>
      : provider === 'disabled'
        ? <p className="field__hint">{t('Crossref and public pages are still available when online research is on.',
          '联网研究开启时，仍可检索 Crossref 文献和读取公开网页。')}</p>
        : current && status && <p role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted">
          <span className={current.tested === 'passed' ? 'badge badge--ok' : current.tested === 'failed' ? 'badge badge--warn' : 'badge'}>
            {status.status}
          </span>
          {provider === 'native' && <span>{status.label}</span>}
          {(current.tested === 'failed' || (!current.tested && current.state !== 'ready')) && status.detail}
        </p>}
  </>;
}

export function NetworkSettingsFields({ draft, change }: Fields) {
  const { t } = useI18n();
  const { network } = draft;
  return <>
    <label className="flex items-center gap-2 font-medium">
      <input type="checkbox" id="customization-settings-enabled" checked={network.enabled}
        onChange={e => change({ network: { ...network, enabled: e.currentTarget.checked } })} />
      {t('Allow online research', '启用联网研究')}
    </label>
    <p className="-mt-1.5 text-xs text-muted">
      {t('This switch controls web search, Crossref and public page reading.', '此开关控制网页搜索、Crossref 文献检索和公开网页读取。')}
    </p>
    <Input name="proxy" label={t('Proxy for public downloads', '网页读取代理')} value={network.proxy} optional
      placeholder="http://proxy.example.com:8080" onChange={proxy => change({ network: { ...network, proxy } })} />
    <p className="-mt-1.5 text-xs text-muted">
      {t('Direct by default. The agent can use this proxy for individual public downloads. Search and model requests are unaffected.',
        '默认直连。配置后，定制 Agent 可按次选择用它下载公开资料。搜索和模型请求不受影响。')}
    </p>
  </>;
}
