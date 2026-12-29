import type { Harness, SearchStatus } from '../../../../../customization/contract';
import { canRequestNative, nativeRoute } from '../../../../../customization/src/native-search.ts';
import { thinkingLevels } from '../../../../../customization/src/thinking.ts';
import { actorWire, actorWires, isHarness, legacyHarness } from './answerHarness.ts';
import type { ModelFields, CustomizationSettings, Protocol, SearchFields, SettingsPatch, SettingsTarget }
  from '../../../../../customization/src/settings-contract';

export const sections = ['planner', 'actor', 'grader', 'search', 'network'] as const;
export type Section = typeof sections[number];
export type ModelSection = Exclude<Section, 'search' | 'network'>;
type ModelDraft = ModelFields & { apiKey: string };
type PiDraft = ModelDraft & { wireApi: Protocol | '' };
export type SearchDraft = SearchFields & { apiKey: string; clearKey: boolean };
export type SettingsDraft = {
  planner: PiDraft;
  grader: PiDraft & { shared: boolean };
  nativeTest?: SearchStatus['tested'];
  actor: ModelDraft & Pick<CustomizationSettings['actor'], 'wireApis'>;
  search: SearchDraft;
  network: { enabled: boolean; proxy: string };
  reset: Partial<Record<Section, boolean>>;
};

export function searchDraft(saved: CustomizationSettings, provider: string): SearchDraft {
  const previous = saved.search.provider === provider ? saved.search : undefined;
  const service = saved.services.find(row => row.id === provider);
  return { provider, engine: previous?.engine || service?.engines[0]?.id || '',
    workspace: previous?.workspace ?? '', url: previous?.url ?? '', apiKey: '', clearKey: false };
}

export function settingsDraft(saved: CustomizationSettings): SettingsDraft {
  const { planner, actor, grader, network } = saved;
  const modelDraft = ({ model, baseUrl, thinkingLevel }: ModelFields) =>
    ({ model, baseUrl, ...(thinkingLevel && { thinkingLevel }), apiKey: '' });
  return {
    planner: { ...modelDraft(planner), wireApi: planner.wireApi },
    grader: { ...modelDraft(grader), wireApi: grader.wireApi, shared: grader.shared },
    actor: { ...modelDraft(actor), ...(actor.wireApis && { wireApis: { ...actor.wireApis } }) },
    search: searchDraft(saved, saved.search.provider),
    network: { enabled: network.enabled, proxy: network.proxy },
    reset: {},
  };
}

export function actorProtocol(saved: CustomizationSettings, draft: SettingsDraft, harness: Harness): Protocol | '' {
  return draft.actor.wireApis?.[harness] ?? (saved.actor.invalidWireApis?.includes(harness) ? '' : actorWire(harness));
}

export function thinkingOptions(saved: CustomizationSettings, draft: SettingsDraft, section: ModelSection, harness: Harness) {
  const wire = section === 'actor' ? actorProtocol(saved, draft, harness) : draft[section].wireApi;
  const levels = thinkingLevels(draft[section].model.trim(), wire);
  // Never replace a saved value on a protocol switch. An invalid environment
  // value is redacted, so even selecting "Default" must be an explicit edit.
  const initial = saved[section].invalidThinkingLevel ? '' : saved[section].thinkingLevel ?? 'default';
  const value = draft[section].thinkingLevel ?? initial;
  return { levels, value, changed: value !== initial, incompatible: !value || !levels.includes(value) } as const;
}

export function searchEndpoint(provider: string) {
  return provider === 'searxng' || provider === 'aliyun';
}

function sameScope(a: SearchFields, b: SearchFields) {
  return a.provider === b.provider && a.url.trim() === b.url.trim() && a.workspace.trim() === b.workspace.trim()
    && (a.provider !== 'minimax' || a.engine === b.engine);
}

export function editSearch(previous: SearchDraft, change: Partial<Omit<SearchDraft, 'provider'>>): SearchDraft {
  const next = { ...previous, ...change };
  if (!sameScope(previous, next)) return { ...next, apiKey: '', clearKey: false };
  if (change.clearKey) next.apiKey = '';
  if (change.apiKey) next.clearKey = false;
  return next;
}

export function keepKey(saved: CustomizationSettings, draft: SettingsDraft, section: ModelSection | 'search') {
  // A shared grader has no independent credential, even at the same endpoint.
  if (section === 'grader' && saved.grader.shared) return false;
  return saved[section].hasKey && (section === 'search'
    ? sameScope(searchDraft(saved, saved.search.provider), draft.search)
    : saved[section].baseUrl === draft[section].baseUrl.trim());
}

export function editSettings(draft: SettingsDraft, update: Partial<SettingsDraft>): SettingsDraft {
  const next = { ...draft, ...update };
  if (update.planner || next.reset.planner !== draft.reset.planner) delete next.nativeTest;
  return next;
}

export function draftSearchStatus(saved: CustomizationSettings, draft: SettingsDraft, changed: Section[]): SearchStatus | undefined {
  const { planner, search, reset, network } = draft;
  if (reset.search || reset.network || !network.enabled) return;
  if (search.provider !== 'native') return !changed.includes('search') && saved.network.enabled ? saved.search.status : undefined;
  if (reset.planner) return;
  if (!changed.includes('planner') && saved.search.status.provider === 'native') return saved.search.status;
  const { state, label } = nativeRoute(planner.baseUrl.trim(), planner.model.trim(), planner.wireApi || undefined);
  if (canRequestNative(state) && !planner.apiKey.trim() && !keepKey(saved, draft, 'planner'))
    return { provider: 'native', state: 'incomplete', label, reason: '缺少定制模型密钥' };
  return { provider: 'native', state, label, tested: draft.nativeTest };
}

// Only the last native test survives on the server. A test of another planner
// supersedes the saved result without saving any of the form values.
export function recordNativeTest(saved: CustomizationSettings, draft: SettingsDraft, changed: Section[],
  tested: NonNullable<SearchStatus['tested']>) {
  const status = { ...saved.search.status, tested: changed.includes('planner') ? undefined : tested };
  return {
    saved: status.provider === 'native' ? { ...saved, search: { ...saved.search, status } } : saved,
    draft: { ...draft, nativeTest: tested },
  };
}

function validAddress(value: string) {
  return /^https?:\/\/[^/?#]+/i.test(value) && !/[\s\\?#@]/.test(value) && URL.canParse(value);
}

export function validProxy(value: string) {
  const raw = value.trim();
  // Mirror the document reader's parseWebProxy check before URL normalization.
  return !raw || (/^https?:\/\/(?:\[[a-f\d:.]+\]|[^:/@?#%\\\s\p{Cc}]+)(?::\d+)?\/?$/iu.test(raw)
    && URL.canParse(raw) && new URL(raw).port !== '0');
}

type Issue = { section: Section; message: string };
type Translate = (en: string, zh: string) => string;

// Saving is atomic, but a probe sees only its target and relevant dependencies.
export function prepareSettings(saved: CustomizationSettings, draft: SettingsDraft, t: Translate, target?: SettingsTarget,
  harness: Harness = legacyHarness) {
  type PiPatch = ModelFields & { wireApi: Protocol | ''; apiKey?: string };
  type DraftPatch = Omit<SettingsPatch, 'planner' | 'grader'> & {
    planner?: PiPatch | null;
    grader?: PiPatch | { shared: true } | null;
  };
  const patch: DraftPatch = { revision: saved.revision };
  let issue: Issue | undefined;
  const warn = (section: Section, message: string) => { issue ??= { section, message }; };
  const { reset, search, network } = draft;
  const native = target === 'search' && !reset.search && search.provider === 'native';
  const actorTarget = isHarness(target) ? target : undefined;
  const wireApis: Partial<Record<Harness, Protocol>> = {};
  for (const id of Object.keys(draft.actor.wireApis ?? {})) {
    if (!isHarness(id) || (actorTarget && id !== actorTarget)) continue;
    const wire = draft.actor.wireApis?.[id];
    if (wire && (saved.actor.invalidWireApis?.includes(id) || wire !== actorWire(id, saved.actor.wireApis?.[id])))
      wireApis[id] = wire;
  }
  if (actorTarget && actorWires(actorTarget).length > 1) {
    const wire = actorProtocol(saved, draft, actorTarget);
    if (wire) wireApis[actorTarget] = wire;
  }
  const hasWires = Object.keys(wireApis).length > 0;
  const testPlanner = target === 'planner' || native || (target === 'grader' && !reset.grader && draft.grader.shared);
  for (const section of ['planner', 'actor', 'grader'] as const) {
    const testing = section === 'planner' ? testPlanner : section === 'grader' ? target === 'grader' : !!actorTarget;
    if (target && !testing) continue;
    if (reset[section]) {
      patch[section] = null;
      continue;
    }
    if (section === 'grader' && draft.grader.shared) {
      if (!saved.grader.shared || testing) patch.grader = { shared: true };
      continue;
    }
    const { model, baseUrl, apiKey, thinkingLevel } = draft[section];
    const level = thinkingOptions(saved, draft, section, actorTarget ?? harness);
    const fields = { model: model.trim(), baseUrl: baseUrl.trim(), ...(apiKey.trim() && { apiKey: apiKey.trim() }),
      ...(thinkingLevel && { thinkingLevel }) };
    const changed = level.changed || fields.apiKey || fields.model !== saved[section].model || fields.baseUrl !== saved[section].baseUrl
      || (section === 'grader' && saved.grader.shared)
      || (section === 'actor' ? hasWires : draft[section].wireApi !== saved[section].wireApi);
    if (!changed && !testing) continue;
    if (!validAddress(fields.baseUrl)) warn(section, t('Enter an HTTP(S) base URL without credentials or a query.', '请填写不含凭据和查询参数的 HTTP(S) 服务地址。'));
    if (!fields.model || /\s/.test(fields.model)) warn(section, t('Enter a model name without spaces.', '请填写不含空格的模型名称。'));
    if (!fields.apiKey && !keepKey(saved, draft, section)) warn(section, t('Enter an API key for this address.', '请为此服务地址填写 API 密钥。'));
    if (section !== 'actor') {
      const { wireApi } = draft[section];
      if (!wireApi) warn(section, t('Choose the API protocol.', '请选择模型的请求协议。'));
      patch[section] = { ...fields, wireApi };
    } else {
      if (!actorProtocol(saved, draft, actorTarget ?? harness))
        warn(section, t('Choose the answer model protocol.', '请选择答题模型的请求协议。'));
      patch.actor = { ...fields, ...(hasWires && { wireApis }) };
    }
    if (level.incompatible) warn(section, t('Choose a thinking level supported by this model and protocol.',
      '请选择当前模型和协议支持的思考强度。'));
  }

  if (!target || target === 'search') {
    const { provider, engine, clearKey } = search;
    const url = search.url.trim();
    const workspace = search.workspace.trim();
    const apiKey = search.apiKey.trim();
    const initial = searchDraft(saved, saved.search.provider);
    if (reset.search) patch.search = null;
    else if (target || apiKey || clearKey || initial.provider !== provider || initial.engine !== engine
      || initial.url !== url || initial.workspace !== workspace) {
      const fields: NonNullable<SettingsPatch['search']> = { provider };
      if (provider !== 'native' && provider !== 'disabled') {
        const service = saved.services.find(row => row.id === provider);
        if (!service) warn('search', t('Choose a search provider.', '请选择搜索服务。'));
        if (service?.engines.length) {
          fields.engine = engine;
          if (!service.engines.some(row => row.id === engine)) warn('search', t('Choose an engine.', '请选择搜索版本。'));
        }
        if (searchEndpoint(provider)) {
          fields.url = url;
          if (!validAddress(provider === 'aliyun' && !url.includes('://') ? 'https://' + url : url))
            warn('search', t('Enter a service URL without credentials or a query.', '请填写不含凭据和查询参数的搜索服务地址。'));
        }
        if (provider === 'aliyun') fields.workspace = workspace;
        if (apiKey || (provider === 'searxng' && clearKey)) fields.apiKey = apiKey;
        else if (provider !== 'searxng' && !keepKey(saved, draft, 'search'))
          warn('search', t('Enter the key for this service and region.', '请填写当前搜索服务和地区对应的密钥。'));
      }
      patch.search = fields;
    }
    if (reset.network) patch.network = null;
    else if (network.enabled !== saved.network.enabled || network.proxy.trim() !== saved.network.proxy) {
      if (!validProxy(network.proxy)) warn('network', t('Use an HTTP(S) proxy host with an optional port only.', '代理地址只允许 HTTP(S) 主机和可选端口。'));
      patch.network = { enabled: network.enabled, proxy: network.proxy.trim() };
    }
  }
  return { patch, issue };
}
