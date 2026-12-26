import type { TaskService } from '../../../../../customization/contract';
import { taskOperations } from '../../../../../customization/src/service-contract.ts';
import { encodeBase64 } from './fileTransport.ts';
import { activeService, type ServiceDraft } from './taskServiceInput.ts';

type Translate = (en: string, zh: string) => string;

export function tryoutMutationPath(path: string, action: 'start' | 'cancel', modelRevision?: string) {
  return action === 'start' && modelRevision ? path + '?modelRevision=' + encodeURIComponent(modelRevision) : path;
}

function checkService(value: unknown, t: Translate) {
  const service = value as TaskService;
  taskOperations(service, t);
  if (Object.hasOwn(service, 'checks') || service.routes.some(route => Object.hasOwn(route, 'expect')))
    throw new Error(t('Remove grading rules (expect, checks) from the simulation.', '试用不能指定评分要求，请移除 expect 和 checks。'));
  return service;
}

export function parseTryoutService(json: string, t: Translate) {
  let value: unknown;
  try { value = JSON.parse(json); }
  catch { throw new Error(t('Check the JSON syntax.', '请检查 JSON 格式。')); }
  // Validate before treating imported data as a draft. In particular, never
  // honor editor-only fields that could hide invalid browser settings.
  return checkService(value, t);
}

// Catch common editing errors here. The server also checks platform-specific
// limits and the full set of protected runtime and configuration names.
function checkPaths(files: File[], outputs: string[], t: Translate) {
  const names = files.map(file => file.name);
  if (names.some(name => name.includes('/')))
    throw new Error(t('Choose individual input files.', '请选择单个输入文件，不要包含目录。'));
  const seen = new Set<string>();
  for (const path of [...names, ...outputs]) {
    if (path.split('/').some(part => !part || part.trim() !== part || part.startsWith('.') ||
      /[\\:\p{Cc}\p{Cf}]/u.test(part) ||
      /^(?:__proto__|prototype|constructor|agents(?:\.override|\.local)?\.md|auth\.json|credentials\.json|config\.toml|opencode\.jsonc?)$/i.test(part)) ||
      /^(?:package|mcp|settings|models|tsconfig|jsconfig)\.json$/i.test(path))
      throw new Error(t('Use relative paths without hidden files, configuration files or parent directories.',
        '请使用相对路径，不要包含隐藏文件、配置文件或上级目录。'));
    const key = path.normalize().toLowerCase();
    if (seen.has(key))
      throw new Error(t('Use unique input and output names, including case variants.', '输入和输出文件不能重名或仅大小写不同。'));
    seen.add(key);
  }
  for (const path of seen) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      if (seen.has(path.slice(0, i)))
        throw new Error(t('Use different names for files and folders.', '文件与目录不能重名。'));
    }
  }
}

export async function tryoutTask(prompt: string, draft: ServiceDraft, files: File[], paths: string, t: Translate,
  shareOutputPaths = false, compare = false) {
  if (!prompt.trim()) throw new Error(t('Describe your task first.', '请先填写任务。'));
  const active = activeService(draft);
  const [first] = active.routes;
  const empty = !active.browser && !active.initial && active.routes.length === 1 && first.method === 'GET' &&
    first.path === '' && first.response === '' && !first.label && !first.to && !first.from && !Object.hasOwn(first, 'expect');
  const service = empty ? undefined : checkService(active, t);
  const outputs = paths.split(/\r?\n/).map(path => path.trim()).filter(Boolean);
  checkPaths(files, outputs, t);
  const inputs: Record<string, string> = Object.create(null);
  for (const file of files) {
    try { inputs[file.name] = encodeBase64(new Uint8Array(await file.arrayBuffer())); }
    catch { throw new Error(t('Could not read the input files. Choose the files again.', '输入文件读取失败，请重新选择文件。')); }
  }
  return { prompt, ...(service && { service }), inputs, outputs, shareOutputPaths: !!outputs.length && shareOutputPaths,
    ...(compare && { compare: true }) };
}
