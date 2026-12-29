// Service names, editions and fixed probe diagnostics are returned in Chinese.
export const providerNames: Record<string, string> = {
  zhipu: 'Zhipu Web Search', aliyun: 'Alibaba Cloud OpenSearch', tencent: 'Tencent Yuanbao', kimi: 'Kimi Web Search',
  minimax: 'MiniMax M Plan', stepfun: 'StepFun Web Search', 'doubao-custom': 'Doubao Custom', 'doubao-global': 'Doubao Global',
  baidu: 'Baidu Search',
};
export const editions: Record<string, string> = { cn: 'Mainland China', global: 'Global', standard: 'Standard', turbo: 'Turbo', pro: 'Pro' };

const messages: Record<string, string> = {
  '已确认原生搜索完成。': 'Confirmed that native search completed.',
  '搜索服务已返回可解析的结果。': 'The search service returned usable results.',
  '搜索服务连接正常，本次查询无结果。': 'Connected to the search service. This query returned no results.',
  '模型请求构造失败，请检查 Pi 安装、协议和模型参数。': 'The model request could not be prepared. Check the Pi installation, protocol and model parameters.',
  '模型已响应，但未收到可确认的检索记录。': 'The model replied without confirming a search.',
  '模型服务报告原生搜索失败。': 'The model reported a native search failure.',
  '尚未适配该模型的原生搜索。': 'Native search is not integrated for this model.',
  '尚未适配该模型请求协议。': 'Native search is not integrated for this protocol.',
  '尚未适配该模型服务地址或区域。': 'Native search is not integrated for this endpoint or region.',
  '未适配每次请求必定搜索的专用模型。': 'Models that always search are not integrated.',
  '该模型不支持原生搜索。': 'This model does not support native search.',
  '该模型不支持所选协议下的原生搜索。': 'This model does not support native search with the selected protocol.',
  '搜索测试未完成，请检查服务配置、访问权限和网络连接。': 'Search test failed. Check the settings, permissions and network.',
  '模型未返回完整的流式回复，请检查请求协议。': 'The streamed reply was incomplete. Check the protocol.',
  '模型已响应，但未返回完整的测试工具调用（local_test_function）。未执行工具。': 'The model replied, but the test tool call (local_test_function) was incomplete. No tool ran.',
  '所选底座已完成试答，答复包含测试文件中的随机值。': 'The harness completed the trial and returned the random value from the test file.',
  '所选底座已返回答复，但未能确认读取测试文件。': 'The harness replied, but we could not confirm it read the test file.',
  '所选底座未返回试答正文。': 'The harness returned no answer.',
  '请先选择已安装的底座和版本。': 'Select an installed harness and version first.',
  '底座试答已取消或超时。': 'The harness trial was cancelled or timed out.',
  '底座试答未完成，请检查底座安装、隔离环境和答题模型设置。': 'The trial did not finish. Check the harness installation, isolated environment and answer model settings.',
  '请选择有效的答题底座和版本。': 'Select a valid harness and version.',
  '模型测试已取消或超时。': 'The model test was cancelled or timed out.',
  '模型认证失败，请检查密钥和权限。': 'Authentication failed. Check the API key and permissions.',
  '未找到模型或接口，请检查模型名称和地址。': 'Model or endpoint not found. Check the name and URL.',
  '模型服务限流或额度不足，请稍后重试。': 'The model service reached a rate or quota limit. Try again later.',
  '模型接口返回重定向，请直接填写最终地址。': 'The model endpoint redirected the request. Enter the final URL.',
  '模型接口拒绝该请求，请检查协议和模型配置。': 'The model rejected the request. Check the protocol and model settings.',
  '模型服务暂时不可用，请稍后重试。': 'The model service is temporarily unavailable.',
  '无法连接模型服务，请检查地址和网络。': 'Could not reach the model. Check the URL and network.',
  '请检查模型服务地址和请求协议，非本机地址需要 HTTPS。': 'Check the model URL and protocol. Remote addresses require HTTPS.',
  '请使用公网 HTTPS 地址或明确指定本机回环地址。': 'Use a public HTTPS URL or specify a loopback address.',
  '请检查模型地址和请求协议。': 'Check the model URL and protocol.',
  '当前委托或直接控制已停止向远端模型外发请求。': 'The current outbound policy blocks remote model requests.',
  '当前外发策略已停用联网检索与下载，无法测试搜索服务。': 'The current outbound policy blocks web research and downloads, so the search service cannot be tested.',
  '当前外发策略已停用联网检索或供应商托管搜索，无法测试原生搜索。': 'The current outbound policy blocks web research or hosted search, so native search cannot be tested.',
  '请检查模型名称和密钥。': 'Check the model name and API key.',
  '请勿将 API 密钥填入其他字段。': 'Enter the API key only in its dedicated field.',
  '请检查模型名称，密钥应填入单独的密钥栏。': 'Check the model name and enter the key in its dedicated field.',
  '请检查 API 密钥，不可包含空白。': 'Check the API key. Spaces are not allowed.',
  '请检查 HG_CUSTOMIZATION_SEARCH_URL': 'Check the search service address.',
  '请检查 HG_CUSTOMIZATION_SEARCH_WORKSPACE': 'Check the search workspace.',
  '请检查搜索服务和密钥。': 'Check the search provider and API key.',
  '缺少定制模型密钥': 'The customization model key is missing.',
  '缺少 HG_CUSTOMIZATION_SEARCH_API_KEY': 'The search API key is missing.',
  '请检查 HG_CUSTOMIZATION_SEARCH_API_KEY': 'Check the search API key.',
  '请检查 HG_CUSTOMIZATION_SEARCH_ENGINE': 'Check the search edition.',
  '请选择有效的搜索服务。': 'Choose a valid search provider.',
  '搜索地址不能包含凭据、查询参数或片段。': 'Remove credentials, query parameters and fragments from the search URL.',
  '请填写不含凭据和路径的 HTTP 或 HTTPS 代理地址。': 'Enter an HTTP(S) proxy without credentials or a path.',
  '请填写不含凭据或查询参数的模型地址。': 'Enter a model URL without credentials or query parameters.',
  '请检查模型协议和地址。请用公网 HTTPS 域名或明确指定本机回环地址。': 'Check the protocol and URL. Use a public HTTPS domain or a loopback address.',
  '首次配置或更换模型服务地址时，请填写相应的 API 密钥。': 'Enter the API key for this model URL.',
  '请选择定制模型的请求协议。': 'Choose the API protocol for the customization model.',
  '请选择评分模型的请求协议。': 'Choose the API protocol for the grading model.',
  '请选择当前底座支持的答题协议。': 'Choose an answer protocol supported by this harness.',
  '请选择当前定制模型和协议支持的思考强度。': 'Choose a thinking level supported by the customization model and protocol.',
  '请选择当前评分模型和协议支持的思考强度。': 'Choose a thinking level supported by the grading model and protocol.',
  '请选择当前答题模型支持的思考强度。': 'Choose a thinking level supported by the answer model.',
  '请选择当前模型和请求协议支持的思考强度。': 'Choose a thinking level supported by this model and protocol.',
  '请检查设置字段。': 'Check the settings fields.',
  '有定制任务正在运行或排队。请在暂停或结束后保存设置。': 'Pause or finish running and queued customization jobs before saving.',
  '请先在交付页停止正在运行的工作台或模拟试用，再更改答题模型。': 'Stop active workbenches or simulations on the delivery page before changing the answer model.',
};

for (const protocol of ['Chat Completions', 'Responses']) {
  const result = protocol + ' 已返回完整的流式工具调用（local_test_function）。未执行工具。';
  messages[result] = protocol + ' returned a complete streamed tool call (local_test_function). No tool ran.';
  messages[result + '未配置 Pi，仅核验模型接口。'] = messages[result] + ' Pi is unconfigured. Only the model API was checked.';
  messages[result + '脚本、搜索和结果回传未验证。'] = messages[result] + ' Scripts, search and returning tool results were not tested.';
  messages[result + '未验证实际评分结果。'] = messages[result] + ' Actual grading was not tested.';
}

// Only show known service diagnostics. A proxy response could include a URL or a credential.
export function settingsMessage(message: unknown, t: (en: string, zh: string) => string, fallback: string) {
  return typeof message === 'string' && Object.hasOwn(messages, message) ? t(messages[message], message) : fallback;
}
