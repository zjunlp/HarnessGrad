import type { Language } from './preferences';
import { searchServiceName, type SearchSettingsProfile } from './searchSettings';

export interface DomainModelStatus {
  model: string | null;
  ready: boolean;
  source: 'saved' | 'server' | 'inherited';
}

export interface DomainModelReadiness {
  web_search: boolean;
  workflow: DomainModelStatus;
  actor: DomainModelStatus;
  judge: DomainModelStatus;
  judge_review: DomainModelStatus;
}

export interface NativeSearchStatus {
  state: 'ready' | 'unsupported' | 'unadapted' | 'unconfigured' | 'succeeded' | 'not_observed' | 'failed';
  provider?: string;
  label?: string;
  reason?: string;
  source_count?: number;
}

export function nativeSearchStatus(status: NativeSearchStatus | undefined, language: Language, failure?: Parameters<typeof modelProbeStatus>[0]) {
  const t = (en: string, zh: string) => language === 'zh' ? zh : en;
  switch (status?.state) {
    case 'ready': return { message: t('Native web search can be tested', '可测试原生联网搜索'), detail: status.label };
    case 'unsupported': return { message: t('Native web search is not supported on this route', '当前线路不支持原生联网搜索') };
    case 'unadapted': return { message: t('Native web search integration is unavailable', '原生联网搜索尚未适配') };
    case 'unconfigured': return { message: t('Set up the workflow model to test web search', '请配置流程模型后测试联网搜索') };
    case 'succeeded': {
      const count = status.source_count;
      return { message: t('Web search test passed', '联网搜索测试通过'), detail: typeof count === 'number'
        ? t(`${count} ${count === 1 ? 'source' : 'sources'}`, `${count} 条来源`) : status.label };
    }
    case 'not_observed': return { message: t('The model replied without a search record', '模型已回复，未返回搜索记录') };
    case 'failed':
    case undefined: {
      const result = failure && modelProbeStatus(failure, language);
      return { message: t('Web search test failed', '联网搜索测试失败'),
        detail: result && failure?.code ? [result.message, result.detail].filter(Boolean).join(' ') : undefined };
    }
  }
}

export function webSearchStatus(configured: boolean | undefined, language: Language, profile?: SearchSettingsProfile,
  native?: NativeSearchStatus) {
  if (configured === undefined) return;
  const service = searchServiceName(profile, language);
  const disabled = profile?.source === 'console' && profile.provider === 'disabled';
  const status = profile?.provider === 'native' && native
    ? nativeSearchStatus(native, language).message
    : configured ? service ?? (language === 'zh' ? '已配置' : 'Configured')
    : disabled ? (language === 'zh' ? '已停用' : 'Disabled')
      : (language === 'zh' ? '未配置' : 'Not configured');
  return {
    label: language === 'zh' ? '联网搜索' : 'Web Search',
    status,
    matched: configured,
  };
}

export function modelProbeStatus(reply: { ok?: unknown; code?: unknown; protocol?: unknown; status?: unknown }, language: Language) {
  const t = (en: string, zh: string) => language === 'zh' ? zh : en;
  const protocol = reply.protocol === 'responses' ? 'Responses'
    : reply.protocol === 'chat_completions' ? 'Chat Completions' : undefined;
  if (reply.ok === true) return { message: t('Model test passed', '模型测试通过'), detail: protocol };

  let message: string;
  switch (reply.code) {
    case 'api-key-required-for-different-base-url':
      message = t('Enter an API key for the new address.', '请为新的服务地址填写 API 密钥。'); break;
    case 'invalid_configuration':
      message = t('Check the address, model name, and API key.', '请检查服务地址、模型名称和 API 密钥。'); break;
    case 'authentication':
      message = t('Authentication failed. Check the API key and its permissions.', '鉴权失败，请检查 API 密钥及其权限。'); break;
    case 'model_unavailable':
      message = reply.protocol === 'responses'
        ? t('The model or Responses API path is unavailable.', '模型或 Responses API 路径不可用。')
        : t('The model or API path is unavailable.', '模型或 API 路径不可用。'); break;
    case 'unsupported_protocol':
      message = t('The endpoint rejected the protocol or request parameters.', '端点拒绝了请求协议或参数。'); break;
    case 'rate_limited':
      message = t('The model endpoint is rate limiting requests.', '模型端点暂时限流。'); break;
    case 'unreachable':
      message = t('Could not reach the model endpoint.', '无法访问模型端点。'); break;
    case 'invalid_response':
      message = t('The endpoint returned an invalid model response.', '端点没有返回有效的模型响应。'); break;
    case 'harness_unavailable':
      message = t('The Codex runtime is unavailable on the Console server.', 'Console 服务端的 Codex 运行环境不可用。'); break;
    case 'timeout':
      message = t('The model test timed out.', '模型测试超时。'); break;
    default:
      message = t('The model test failed.', '模型测试失败。');
  }
  const { status } = reply;
  const httpStatus = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
    ? `HTTP ${status}` : undefined;
  const detail = [reply.code === 'unsupported_protocol' && protocol, httpStatus].filter(Boolean).join(' / ');
  return { message, detail: detail || undefined };
}

export function modelProbeLabel(reply: { ok?: unknown; code?: unknown; protocol?: unknown; status?: unknown }, language: Language) {
  const { message, detail } = modelProbeStatus(reply, language);
  return detail ? `${message.replace(/[.。]$/, '')} (${detail})` : message;
}
