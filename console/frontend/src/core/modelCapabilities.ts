import type { Language } from './preferences';

export type NativeWebSearchCapability = 'matched' | 'unavailable' | 'unconfigured';

export interface DomainModelStatus {
  model: string | null;
  ready: boolean;
  source: 'saved' | 'server' | 'inherited';
}

export interface DomainModelReadiness {
  native_web_search: NativeWebSearchCapability;
  workflow: DomainModelStatus;
  actor: DomainModelStatus;
  judge: DomainModelStatus;
  judge_review: DomainModelStatus;
}

const searchLabels = {
  matched: {
    en: 'Supported',
    zh: '支持',
  },
  unavailable: {
    en: 'Not supported with these settings',
    zh: '当前配置不支持',
  },
  unconfigured: {
    en: 'Set up the workflow model',
    zh: '请配置流程模型',
  },
} as const;

export function nativeWebSearchStatus(capability: NativeWebSearchCapability | undefined, language: Language) {
  const status = capability && searchLabels[capability]?.[language];
  if (status) return { label: language === 'zh' ? '原生联网搜索' : 'Native Web Search', status, matched: capability === 'matched' };
}

export function nativeWebSearchLabel(capability: NativeWebSearchCapability | undefined, language: Language) {
  const state = nativeWebSearchStatus(capability, language);
  return state ? `${state.label} (${state.status})` : undefined;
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
    case 'invalid_provider_model':
      message = t('Check the model ID.', '请检查模型名称。'); break;
    case 'invalid_configuration':
      message = t('Check the address, model name, and API key.', '请检查服务地址、模型名称和 API 密钥。'); break;
    case 'authentication':
      message = t('Authentication failed. Check the API key and its permissions.', '鉴权失败，请检查 API 密钥及其权限。'); break;
    case 'permission_denied':
      message = t('Access denied. Check whether the API key can list models.', '访问被拒绝，请检查 API 密钥是否有读取模型列表的权限。'); break;
    case 'invalid_address':
      message = t('Enter a valid HTTP or HTTPS service address.', '请填写有效的 HTTP 或 HTTPS 服务地址。'); break;
    case 'connection_refused':
      message = t('Connection refused. Check that the service is running on this port.', '连接被拒绝，请检查服务是否已启动、端口是否正确。'); break;
    case 'dns_error':
      message = t('Could not resolve the host. Check the hostname and DNS.', '域名解析失败，请检查主机名和 DNS 设置。'); break;
    case 'tls_error':
      message = t('TLS connection failed. Check HTTPS and the server certificate.', 'TLS 连接失败，请检查 HTTPS 配置和服务证书。'); break;
    case 'models_path_not_found':
      message = t('Model list not found. Check the base URL and /models path.', '找不到模型列表接口，请检查服务地址和 /models 路径。'); break;
    case 'model_not_listed':
      message = t('Connected, but the model is not listed. Check the model ID and permissions.', '服务已连接，但列表中没有该模型，请核对模型名称和访问权限。'); break;
    case 'server_error':
      message = t('Model service error. Check the server or retry later.', '模型服务异常，请检查服务状态或稍后重试。'); break;
    case 'http_error':
      message = t('The service rejected the model list request. Check the API path.', '模型列表请求未成功，请检查接口路径。'); break;
    case 'console_error':
      message = t('Could not complete the request to Console. Check the Console service.', '无法完成测试请求，请检查 Console 服务是否正常。'); break;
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
      message = t('The model test timed out. Check the network and service availability.', '模型测试超时。请检查网络和服务状态。'); break;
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
