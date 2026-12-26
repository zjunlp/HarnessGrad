import type { SearchStatus } from '../../../../../customization/contract';
import { canRequestNative, labels } from '../../../../../customization/src/native-search.ts';

type Translate = (en: string, zh: string) => string;

function nativeLabel(name: string, t: Translate) {
  if (!Object.values(labels).includes(name)) return t('Model-native search', '模型原生搜索');
  const brand = name === labels.hy ? t('Tencent Hunyuan', name) : name === labels.mimo ? t('Xiaomi MiMo', name)
    : name === labels.ling ? t('Ant Ling', name) : name;
  return brand + t(' native search', ' 原生搜索');
}

// Use the service's public, versioned label. Never echo configuration values or raw errors.
export function describeSearch(search: SearchStatus | undefined, t: Translate) {
  const web = t('Web search', '通用网页搜索');
  if (!search) return { label: web, status: t('Unknown', '未知'),
    detail: t('The service did not report its search configuration.', '定制服务未提供搜索配置状态。') };
  if (search.state === 'off') return { label: t('Online research', '联网研究'), status: t('Off', '已关闭'),
    detail: t('Web search, Crossref and public page access are all off.', '网页搜索、Crossref 文献检索和公开网页读取均已关闭。') };
  if (search.state === 'disabled') return { label: web, status: t('None selected', '未选择'),
    detail: t('Crossref searches and reading public pages remain enabled.', '仍可检索 Crossref 文献和读取公开网页。') };

  const native = search.provider === 'native';
  const label = native ? nativeLabel(search.label, t) : search.provider === 'unknown' ? web : search.label;
  if (native && canRequestNative(search.state)) {
    if (search.tested === 'passed') return { label, status: t('Test passed', '测试通过'),
      detail: t('The last test confirmed a native search.', '上次测试已确认原生搜索完成。') };
    if (search.tested === 'failed') return { label, status: t('Test failed', '测试失败'),
      detail: t('You can still start a run or retry the test.', '仍可直接运行，也可重新测试。') };
  }
  switch (search.state) {
    case 'unverified':
      return { label, status: t('Unverified', '待验证'),
        detail: t('Relay support is unknown. You can start a run or test search first.',
          '尚未确认中转服务能否转发搜索请求。可直接运行，也可先测试联网搜索。') };
    case 'ready':
      return { label, status: t('Configured', '已配置'),
        detail: t('No live search test has been run here.', '此处仅显示配置，未实测搜索线路。') };
    case 'incomplete':
      return { label, status: t('Incomplete', '配置不完整'), detail: configurationHint(search.reason, t) };
    case 'unadapted':
      return { label, status: t('No integration', '尚未适配'), detail: native
        ? t('Native search has no integration for this model, endpoint or protocol.', '当前模型、服务地址或请求协议尚未适配原生搜索。')
        : t('The service does not recognize this search provider.', '定制服务无法识别所选搜索服务。') };
    case 'unsupported':
      return { label, status: t('Unsupported', '不支持'),
        detail: t('The model does not support native search with this protocol.', '当前模型不支持所选协议下的原生搜索。') };
  }
}

function configurationHint(reason: string | undefined, t: Translate) {
  switch (reason) {
    case '缺少定制模型密钥': return t('The customization model key is missing.', '缺少定制模型密钥。');
    case '缺少 HG_CUSTOMIZATION_SEARCH_API_KEY':
    case '请检查 HG_CUSTOMIZATION_SEARCH_API_KEY': return t('Check the search API key.', '请检查搜索服务密钥。');
    case '请检查 HG_CUSTOMIZATION_SEARCH_ENGINE': return t('Check the search edition.', '请检查搜索版本。');
    case '请检查 HG_CUSTOMIZATION_SEARCH_URL': return t('Check the search endpoint.', '请检查搜索服务地址。');
    case '请检查 HG_CUSTOMIZATION_SEARCH_WORKSPACE': return t('Check the search workspace.', '请检查搜索工作区。');
    default: return t('Check the service’s search configuration.', '请检查定制服务的搜索配置。');
  }
}
