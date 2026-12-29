import { useEffect, useRef, useState } from 'react';
import { FieldError } from '../../components/primitives/Feedback';
import { useI18n } from '../../core/preferences';
import { TaskServiceFields } from './TaskServiceFields';
import type { ServiceDraft } from './taskServiceInput';
import { parseTryoutService, tryoutTask } from './tryoutInput';

export type PrepareTryout = () => ReturnType<typeof tryoutTask>;

type Props = {
  canStart: boolean;
  starting: boolean;
  model?: string;
  modelRevision?: string;
  error?: string;
  modelEndpoint?: 'loopback' | 'remote';
  browserAvailable?: boolean;
  start: (prepare: PrepareTryout) => void;
};

export function TryoutEditor({ canStart, starting, model, modelRevision, error, modelEndpoint, browserAvailable, start }: Props) {
  const { t, language } = useI18n();
  const [prompt, setPrompt] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [outputs, setOutputs] = useState('');
  const [sharePaths, setSharePaths] = useState(false);
  const [compareFor, setCompareFor] = useState<string>();
  const compare = !!modelRevision && compareFor === modelRevision;
  useEffect(() => { setCompareFor(undefined); }, [modelRevision]);
  const [service, setService] = useState<ServiceDraft>({ routes: [{ method: 'GET', path: '', response: '' }] });
  const [json, setJson] = useState('');
  const [issue, setIssue] = useState('');
  const [reading, setReading] = useState(false);
  const upload = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const importer = useRef<HTMLDetailsElement>(null);
  const needsBrowser = service.browser && !service.apiOnly && browserAvailable === false;
  const busy = starting || reading;

  const prepare: PrepareTryout = async () => {
    const task = await tryoutTask(prompt, service, files, outputs, t, sharePaths, compare);
    // Consent covers one submission to the displayed model, never the next task.
    setCompareFor(undefined);
    return task;
  };

  async function read(file: File) {
    setReading(true);
    setIssue('');
    try {
      setJson(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()));
    } catch {
      setIssue(t('Choose a UTF-8 JSON file.', '请选择 UTF-8 编码的 JSON 文件。'));
    } finally {
      setReading(false);
    }
  }

  function apply() {
    try {
      setService(parseTryoutService(json, t));
      setJson('');
      setIssue('');
      if (importer.current) importer.current.open = false;
    } catch (error) {
      setIssue(error instanceof Error ? error.message : t('Check the JSON.', '请检查 JSON。'));
    }
  }

  return <>
    <div id="tryout-fields">
      <p className="mb-4 text-sm leading-6 text-muted">{t(
        'Each simulation runs one task in a fresh private environment on this machine. It is separate from workbench chats and has no connection to real business systems.',
        '每次试用在本机独立运行一个任务，模拟环境每次重置。试用与工作台对话相互独立，不连接真实业务系统。')}</p>
      <div className="grid min-w-0 items-start gap-6 md:grid-cols-2">
        <div className="grid min-w-0 gap-4">
          <label className="field">
            <span className="field__label">{t('Task', '试用任务')}</span>
            <textarea id="tryout-prompt" rows={5} className="textarea" autoComplete="off" required
              placeholder={t('Describe what you want the assistant to do.', '说明希望助手完成的工作。')}
              value={prompt} readOnly={starting} onChange={event => setPrompt(event.currentTarget.value)} />
          </label>
          <div className="grid min-w-0 gap-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="field__label">{t('Input files (optional)', '输入文件（选填）')}</h3>
              <input type="file" id="tryout-upload" hidden multiple ref={upload} disabled={starting}
                onChange={event => {
                  setFiles([...files, ...Array.from(event.currentTarget.files ?? [])]);
                  event.currentTarget.value = '';
                }} />
              <button type="button" className="btn btn--sm" disabled={starting} onClick={() => upload.current?.click()}>
                {t('Choose files', '选择文件')}
              </button>
            </div>
            {files.map((file, i) => <div key={i} className="flex min-w-0 items-center gap-2 text-xs">
              <span className="me-auto">{file.name}</span>
              <span className="shrink-0 text-muted">{file.size.toLocaleString(language)} B</span>
              <button type="button" className="btn btn--sm btn--ghost" disabled={starting}
                aria-label={t('Remove ', '移除 ') + file.name} onClick={() => setFiles(files.filter((_, j) => j !== i))}>×</button>
            </div>)}
          </div>
          <label className="field">
            <span className="field__label">{t('Files to retrieve (optional)', '要取回的文件（选填）')}</span>
            <textarea id="tryout-outputs" rows={2} className="textarea font-mono text-xs" autoComplete="off"
              spellCheck={false} value={outputs} readOnly={starting} onChange={event => { setOutputs(event.currentTarget.value); if (!event.currentTarget.value.trim()) setSharePaths(false); }} />
            <span className="field__hint">{t(
              'Leave blank to collect newly created files. Enter one relative path per line to keep only those files.',
              '留空时按实际名称收取新生成的文件。填写后只收取列出的文件，每行一个相对路径。')}</span>
          </label>
          {outputs.trim() && <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" id="tryout-share-paths" checked={sharePaths} disabled={busy}
              onChange={event => setSharePaths(event.currentTarget.checked)} />
            {t('Include these paths in the request to the assistant', '把这些路径也告诉助手')}
          </label>}
        </div>
        <div className="grid min-w-0 gap-2">
          <p className="field__hint">{t('Leave the simulation blank for a standalone task.', '无需业务系统时，模拟操作留空即可')}</p>
          <TaskServiceFields id="tryout-service" service={service} busy={busy} tryout
            onChange={draft => { if (draft) setService(draft); }} />
          {needsBrowser && <p className="text-xs text-warn" role="alert">{t(
            'Install Chromium for the customization service or switch off browser mode.',
            '请为定制服务部署 Chromium，或关闭浏览器页面模式。')}</p>}
          <details id="tryout-import" ref={importer}>
            <summary className="text-xs text-accent-ink">{t('Import simulation from JSON', '从 JSON 导入模拟环境')}</summary>
            <div className="mt-2 grid min-w-0 gap-2">
              <p className="field__hint">{t(
                'Include a routes array with method, path and response for each operation. Use initial, from and to for state changes. A page needs browser.title and can include browser.intro and button labels (label).',
                '在 routes 数组中为每个操作填写 method、path 和 response。可用 initial 指定初始状态，用 from 和 to 设置状态变化。网页模式需填 browser.title，可选填 browser.intro 和按钮文字 label。')}</p>
              <textarea id="tryout-json" className="textarea font-mono text-xs" rows={5} spellCheck={false} autoComplete="off"
                aria-label={t('Simulation JSON', '模拟环境 JSON')} readOnly={busy} value={json}
                onChange={event => { setJson(event.currentTarget.value); setIssue(''); }} />
              <FieldError>{issue}</FieldError>
              <div className="flex flex-wrap gap-2">
                <input id="tryout-json-file" hidden type="file" accept=".json,application/json" ref={picker} disabled={busy}
                  onChange={event => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    if (file) void read(file);
                  }} />
                <button type="button" className="btn btn--sm" disabled={busy} onClick={() => picker.current?.click()}>
                  {t('Choose JSON file', '选择 JSON 文件')}
                </button>
                <button type="button" className="btn btn--sm btn--ghost" disabled={busy || !json}
                  onClick={() => { setJson(''); setIssue(''); }}>{t('Clear', '清空')}</button>
                <button type="button" className="btn btn--sm ms-auto" id="tryout-apply" disabled={busy || !json.trim()} onClick={apply}>
                  {t('Replace operations', '替换模拟环境')}
                </button>
              </div>
            </div>
          </details>
        </div>
      </div>
    </div>
    <footer className="mt-5 flex flex-wrap items-center gap-4 border-t border-line pt-4">
      <div className="min-w-0 flex-[1_1_16rem] text-xs/5 text-muted" id="tryout-notice">
        {modelRevision && <div className="mb-2">
          <label className="flex w-fit cursor-pointer items-start gap-2 font-medium text-sm text-ink">
            <input type="checkbox" id="tryout-compare" className="mt-0.5" disabled={busy}
              checked={compare} aria-describedby="tryout-compare-note"
              onChange={event => setCompareFor(event.currentTarget.checked ? modelRevision : undefined)} />
            {t('Also try the same task without the plugin', '再用无插件底座做一次同题对照')}
          </label>
          <p id="tryout-compare-note" className="mt-1">{compare && t(
            'The same model runs the package first, then the base harness. Each run starts with fresh copies of the files and simulator. ',
            '同一答题模型先用交付包，再用无插件底座。两次各用独立的初始文件和模拟系统。')}
            {t('The extra run uses more model calls and may cost more.', '对照会增加模型调用，可能产生额外费用。')}</p>
        </div>}
        {t('The task and related data will be sent to the current answer model', '任务及相关数据将发送给当前答题模型')}
        {model && <strong className="ms-1 text-ink">{model}</strong>}
        {t(' and may incur charges.', '，可能产生费用。')}
        {modelEndpoint === 'loopback' && <span> {t('The model endpoint is local and may forward requests.',
          '模型入口在本机，可能转发。')}</span>}
        {modelEndpoint === 'remote' && <strong className="text-warn"> {t('The model endpoint uses a non-loopback address. Data may leave this machine.',
          '模型入口使用非回环地址，数据可能离开本机。')}</strong>}
        <p>{t('Use simulated data only. Omit credentials, URLs and host paths.',
          '请只使用模拟数据，不要填写密钥、网址或本机路径。')}</p>
        <FieldError id="tryout-error" className="mt-1">{error}</FieldError>
        {!!json.trim() && <p className="mt-1 text-warn">{t('Apply or clear the JSON before starting.', '请先应用或清空待导入的 JSON。')}</p>}
      </div>
      <button type="button" className="btn btn--primary ms-auto" id="tryout-start" aria-describedby="tryout-notice"
        disabled={busy || !canStart || !!needsBrowser || !!json.trim()} onClick={() => start(prepare)}>
        {starting ? t('Starting…', '正在开始…') : compare ? t('Start both runs', '开始两次试用') : t('Start simulation', '开始试用')}
      </button>
    </footer>
  </>;
}
