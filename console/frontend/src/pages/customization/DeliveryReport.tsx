import { useEffect, useRef, useState } from 'react';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { postJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import type { Run } from '../../../../../customization/contract';
import type { DeliveryAttempt, DeliveryCheck, DeliveryFormat, DeliveryReport, DeliverySupplement } from '../../../../../customization/src/delivery-contract';
import { harnessName } from './answerHarness';
import { problem, runsPath } from './service';
import { ExecutionHistory } from './RunAssessment';

export type VerifiedDownloadScopeOpinion = {
  id: string;
  author: string;
  purpose: string;
  action?: string;
  decision?: string;
  condition?: string;
};

export type VerifiedDownloadScope = {
  decision?: string | null;
  restricted?: boolean;
  operationPermissions?: Record<string, boolean>;
  opinions?: VerifiedDownloadScopeOpinion[];
  limitations?: string[];
  userVerificationStatus?: string;
};

export type VerifiedDownloadReceipt = {
  format: DeliveryFormat | 'report';
  filename: string;
  sha256: string;
  headerSha256?: string;
  scope?: VerifiedDownloadScope;
  bytes: Uint8Array;
  contentType: string;
};

function parseFilename(disposition: string | null, fallback: string) {
  if (!disposition) return fallback;
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  if (utf8) {
    try {
      const decoded = decodeURIComponent(utf8).replace(/[/\\]/g, '_');
      if (decoded.trim()) return decoded;
    } catch { /* fallback below */ }
  }
  const plain = /filename="([^"]+)"/i.exec(disposition)?.[1] ?? /filename=([^;\s]+)/i.exec(disposition)?.[1];
  return plain?.replace(/[/\\]/g, '_').trim() || fallback;
}

export async function fetchVerifiedDownload(
  url: string,
  format: DeliveryFormat | 'report',
  fallbackFilename: string,
  expectedLightweightSha256?: string,
  signal?: AbortSignal,
): Promise<VerifiedDownloadReceipt> {
  const res = await fetch(url, { cache: 'no-store', signal });
  if (!res.ok) {
    const payload = await res.json().catch(() => null) as { message?: string } | null;
    throw new Error(typeof payload?.message === 'string' && payload.message.trim()
      ? payload.message : `HTTP ${res.status}`);
  }
  const headerHash = res.headers.get('X-HarnessGrad-SHA256')?.trim().toLowerCase();
  const scopeRaw = res.headers.get('X-HarnessGrad-Scope');
  let scope: VerifiedDownloadScope | undefined;
  if (scopeRaw) {
    try {
      const parsed = JSON.parse(decodeURIComponent(scopeRaw));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const rawPerms = record.operationPermissions;
        const operationPermissions = rawPerms && typeof rawPerms === 'object' && !Array.isArray(rawPerms)
          ? Object.fromEntries(
              Object.entries(rawPerms as Record<string, unknown>).filter(([, v]) => typeof v === 'boolean') as [string, boolean][],
            )
          : undefined;
        const opinions = Array.isArray(record.opinions)
          ? record.opinions.filter((item): item is VerifiedDownloadScopeOpinion =>
              Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string' &&
                typeof (item as Record<string, unknown>).author === 'string' &&
                typeof (item as Record<string, unknown>).purpose === 'string'))
          : undefined;
        scope = {
          ...(record.decision === null || typeof record.decision === 'string' ? { decision: record.decision } : {}),
          ...(typeof record.restricted === 'boolean' ? { restricted: record.restricted } : {}),
          ...(operationPermissions && Object.keys(operationPermissions).length ? { operationPermissions } : {}),
          ...(opinions?.length ? { opinions } : {}),
          ...(Array.isArray(record.limitations) ? { limitations: record.limitations.filter((v): v is string => typeof v === 'string') } : {}),
          ...(typeof record.userVerificationStatus === 'string' ? { userVerificationStatus: record.userVerificationStatus } : {}),
        };
      }
    } catch { /* Ignore malformed optional scope metadata */ }
  }
  const contentType = res.headers.get('Content-Type')?.split(';')[0]?.trim() ||
    (format === 'report' ? 'application/json' : 'application/zip');
  if (format !== 'report') {
    if (!headerHash || !/^[a-f0-9]{64}$/.test(headerHash)) {
      throw new Error('服务端未返回有效的 X-HarnessGrad-SHA256 摘要，已取消保存未核验的交付包。');
    }
  } else if (headerHash !== undefined && !/^[a-f0-9]{64}$/.test(headerHash)) {
    throw new Error('服务端返回的 X-HarnessGrad-SHA256 摘要格式无效，已取消保存交付报告。');
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const actualSha256 = bytesToHex(sha256(bytes));
  if (headerHash !== undefined && actualSha256 !== headerHash) {
    throw new Error(`文件 SHA-256 核验不匹配：期望 ${headerHash}，实际 ${actualSha256}，已取消保存。`);
  }
  if (format === 'lightweight' && expectedLightweightSha256 && actualSha256 !== expectedLightweightSha256.toLowerCase()) {
    throw new Error(`轻量包 SHA-256 与记录的交付摘要不一致（期望 ${expectedLightweightSha256}，实际 ${actualSha256}），已取消保存。`);
  }
  const filename = parseFilename(res.headers.get('Content-Disposition'), fallbackFilename);
  return { format, filename, sha256: actualSha256, headerSha256: headerHash, scope, bytes, contentType };
}

function triggerBlobSave(receipt: VerifiedDownloadReceipt) {
  const blob = new Blob([receipt.bytes.slice()], { type: receipt.contentType });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = receipt.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}

export function useVerifiedDownload(run: Run) {
  const [downloading, setDownloading] = useState<DeliveryFormat | 'report'>();
  const [receipt, setReceipt] = useState<Omit<VerifiedDownloadReceipt, 'bytes'>>();
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    setDownloading(undefined);
    setReceipt(undefined);
    setError('');
    return () => { active.current?.abort(); active.current = null; };
  }, [run.id]);

  async function save(url: string, format: DeliveryFormat | 'report', fallbackFilename: string) {
    if (active.current) return;
    const controller = active.current = new AbortController();
    setDownloading(format);
    setError('');
    try {
      const verified = await fetchVerifiedDownload(
        url,
        format,
        fallbackFilename,
        format === 'lightweight' ? run.delivery?.archiveSha256 : undefined,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const { bytes: _bytes, ...meta } = verified;
      setReceipt(meta);
      triggerBlobSave(verified);
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError(reason instanceof Error && reason.message ? reason.message : '无法验证并下载该交付文件。');
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setDownloading(undefined);
      }
    }
  }
  return { downloading, receipt, error, save };
}

type Translate = ReturnType<typeof useI18n>['t'];
const checks = ['build', 'install', 'terminal', 'permissions', 'tools', 'task', 'remove'] as const;

function labels(t: Translate) {
  return {
    build: t('Build', '构建'), install: t('Clean install', '干净安装'), terminal: t('Terminal', '终端'),
    permissions: t('Permissions', '权限'), tools: t('Tool checks', '工具核查'),
    task: t('Task replay', '业务复测'), remove: t('Uninstall', '卸载'),
  };
}

function formats(t: Translate) {
  return {
    lightweight: t('Lightweight package', '轻量包'), environment: t('Full environment package', '完整环境包'),
    standalone: t('Standalone package', '完整独立包'),
  };
}

function Status({ check }: { check: Pick<DeliveryCheck, 'status'> }) {
  const { t } = useI18n();
  const status = check.status;
  return <span className={status === 'pass' ? 'text-ok' : status === 'fail' ? 'text-bad' :
    status === 'uncertain' ? 'text-warn' : 'text-muted'}>
    {{ pass: t('Passed', '通过'), fail: t('Failed', '未通过'), uncertain: t('Unverified', '未验证'),
      'not-applicable': t('Not applicable', '不适用') }[status]}
  </span>;
}

export function deliveryBlocked(report: DeliveryReport) {
  return checks.some(key => report[key].status === 'fail');
}

export function DeliveryStatus({ status }: Pick<DeliveryAttempt, 'status'>) {
  const { t } = useI18n();
  if (!status) return null;
  const names = {
    running: t('Checking the package', '正在核验交付包'),
    ready: t('Reinstall and task replay passed', '重装和业务复测通过'),
    unverified: t('Some checks failed or remain unverified', '部分检查未通过或尚未核实'),
    failed: t('Delivery failed', '交付失败'),
    interrupted: t('Delivery interrupted', '交付中断'),
  };
  const tone = { running: 'text-muted', ready: 'text-ok', unverified: 'text-warn', failed: 'text-bad', interrupted: 'text-warn' };
  return <span className={'text-xs ' + tone[status]} data-delivery-status={status}>{names[status]}</span>;
}

export function DeliverySummary({ report, supplements, open }: { report: DeliveryReport; supplements: DeliverySupplement[]; open: () => void }) {
  const { t } = useI18n();
  const names = labels(t);
  const failed = checks.find(key => report[key].status === 'fail');
  const issue = failed ?? checks.find(key => key !== 'tools' && report[key].status === 'uncertain') ??
    (report.tools.status === 'uncertain' ? 'tools' : undefined);
  return <section className="grid gap-1 border-t border-line pt-3 text-sm">
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <button type="button" className="font-medium text-accent-ink hover:underline" onClick={open}>
        {t('Delivery checks', '交付检查')} ↗
      </button>
      {checks.filter(key => key === 'tools' || key === 'task' || key === issue).map(key =>
        <span key={key}>{names[key]} <Status check={report[key]} /></span>)}
      {!!supplements.length && <span>{t('Latest component recheck', '最近一次组件补验')} <Status check={supplements[0]} /></span>}
    </div>
    {issue && <p className={failed ? 'text-bad' : 'text-muted'}>{report[issue].detail}</p>}
  </section>;
}

function deliveryLink(url: string, format: DeliveryFormat | 'report') {
  const path = new URL(url, 'https://console.invalid');
  path.searchParams.set('format', format);
  return path.pathname + path.search;
}

export function PackageOptions({ run }: { run: Run }) {
  const { t } = useI18n();
  const verified = useVerifiedDownload(run);
  const report = run.delivery?.report;
  const safeDownloadUrl = run.downloadUrl?.startsWith('/api/customization/') ? run.downloadUrl : undefined;
  const selfDownloadAllowed = run.operationPermissions?.selfDownload.allowed ??
    (!run.publicationBlocked && Boolean(safeDownloadUrl));
  const reportDownloadAllowed = run.operationPermissions?.reportDownload.allowed ??
    Boolean(report || run.stage === 'ready' || run.stage === 'unchanged');
  if (!report && !reportDownloadAllowed && !run.publicationBlocked &&
      !run.delivery?.supplementRestriction && !run.delivery?.distributionRestricted) return null;
  const download = run.stage === 'ready' && selfDownloadAllowed
    ? (safeDownloadUrl ?? (run.operationPermissions?.selfDownload.allowed ? runsPath + '/' + encodeURIComponent(run.id) + '/download' : undefined))
    : undefined;
  const names = formats(t);
  const reportHref = deliveryLink(download || safeDownloadUrl || runsPath + '/' + encodeURIComponent(run.id) + '/download', 'report');
  const pkgName = run.skill?.name || run.skills?.[0]?.name || run.id;
  return <section className="grid gap-2">
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <h3 className="font-semibold">{report ? t('Export this revision', '导出当前版本') : t('Export report', '导出只读报告')}</h3>
      {run.active != null && <span className="text-xs text-muted">
        {run.active ? t('Selected for this project', '项目已选用') : t('Not selected for this project', '项目未选用')}
      </span>}
      {reportDownloadAllowed && <a download href={reportHref}
        onClick={event => {
          event.preventDefault();
          void verified.save(reportHref, 'report', 'delivery-report.json');
        }}
        className="ms-auto text-xs text-accent-ink hover:underline">
        {verified.downloading === 'report' ? t('Verifying report…', '正在核验报告…') : t('Download report (JSON)', '下载报告（JSON）')}
      </a>}
    </div>
    {run.publicationBlocked && <p role="alert" className="error text-xs">
      {t('Distribution blocked: ', '已阻止对外发布：')}{run.publicationBlocked.reason}
    </p>}
    {run.delivery?.supplementRestriction && <p role="alert" className="error text-xs">
      {run.delivery.supplementRestriction.reason}
    </p>}
    {run.delivery?.distributionRestricted &&
      <p role="alert" className="error text-xs">{run.delivery.distributionRestricted.reason}</p>}
    {!selfDownloadAllowed && run.operationPermissions?.selfDownload.reason &&
      run.operationPermissions.selfDownload.code !== 'no_bundle' &&
      !run.publicationBlocked && !run.delivery?.supplementRestriction && !run.delivery?.distributionRestricted &&
      <p role="alert" className="error text-xs">{run.operationPermissions.selfDownload.reason}</p>}
    {run.delivery?.archiveSha256 && <p className="font-mono text-xs text-muted">
      {t('Verified lightweight ZIP SHA-256: ', '已验轻量包 SHA-256：')}<code className="break-all">{run.delivery.archiveSha256}</code>
    </p>}
    {report && <ul className="grid gap-1.5">
      {report.formats.map(({ format, reason, available }) => {
        const href = download ? deliveryLink(download, format) : '';
        const fallbackName = format === 'lightweight' ? `${pkgName}.zip` : `${pkgName}-${format}.zip`;
        return <li key={format}
          className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line py-1">
          <strong className="min-w-40 font-medium">{names[format]}</strong>
          <span className="min-w-0 flex-[1_1_18rem] text-xs text-muted">{reason}</span>
          {available && download ?
            <a download className="btn btn--primary btn--sm" href={href}
              id={format === report.format ? 'customization-download' : undefined}
              aria-label={t('Download ', '下载') + names[format]}
              onClick={event => {
                event.preventDefault();
                void verified.save(href, format, fallbackName);
              }}>
              {verified.downloading === format ? t('Verifying…', '正在核验…') : t('Download ZIP', '下载 ZIP')}
            </a>
            : <button type="button" disabled className="btn btn--sm">{t('Unavailable', '暂不可用')}</button>}
        </li>;
      })}
    </ul>}
    {verified.error && <p role="alert" className="error text-xs">{verified.error}</p>}
    {verified.receipt && <div role="status" id="customization-download-receipt"
      className="grid gap-1 rounded-lg border border-line bg-inset p-2.5 text-xs">
      <p className="font-medium text-ok">
        {t('Verified SHA-256 before save', '保存前已核验 SHA-256')} · {verified.receipt.filename}
      </p>
      <p className="font-mono text-muted">
        SHA-256 <code className="break-all text-ink">{verified.receipt.sha256}</code>
      </p>
      {verified.receipt.scope && <div className="grid gap-0.5 text-muted">
        <p>
          {t('Scope header', '适用范围回执')}
          {verified.receipt.scope.decision != null && ` · ${t('Decision', '建议')}: ${verified.receipt.scope.decision}`}
          {verified.receipt.scope.restricted && <span className="ms-2 text-warn">{t('Active restrictions apply', '存在生效限制')}</span>}
        </p>
        {!!verified.receipt.scope.opinions?.length && <ul className="list-disc ps-4">
          {verified.receipt.scope.opinions.map(op => <li key={op.id}>
            {op.author} · {op.purpose}{op.action ? `: ${op.action}` : op.decision ? `: ${op.decision}` : ''}{op.condition ? ` (${op.condition})` : ''}
          </li>)}
        </ul>}
        {!!verified.receipt.scope.limitations?.length && <ul className="list-disc ps-4">
          {verified.receipt.scope.limitations.map((item, i) => <li key={i}>{item}</li>)}
        </ul>}
      </div>}
    </div>}
    {report && !!run.limitations?.length && <div className="rounded-lg bg-inset p-2 text-xs text-muted">
      <strong className="font-medium text-ink">{t('Current scope & limitations:', '当前适用范围与已知限制：')}</strong>
      <ul className="mt-1 list-disc ps-4">
        {run.limitations.map((item, i) => <li key={i}>{item}</li>)}
      </ul>
    </div>}
    {report && <p className="text-xs text-muted">{t('ZIP contains stable installation facts only; scores, recommendations, and revisions are delivered in the JSON report. Each download verifies X-HarnessGrad-SHA256 and X-HarnessGrad-Scope before saving (including dynamically built environment/standalone archives). Exporting does not change your project selection.',
      'ZIP 仅包含稳定的组件与安装说明；成绩、建议与后续更正随 JSON 报告提供，更新建议不改变已验包摘要。每次下载（含动态组包的完整环境包/独立包）均在保存前核验 X-HarnessGrad-SHA256 与 X-HarnessGrad-Scope，导出不会更改项目选用的版本。')}</p>}
  </section>;
}

export function DeliveryEvidence({ report, run }: { report: DeliveryReport; run?: Run }) {
  const { t } = useI18n();
  const names = labels(t);
  const { target, entries } = report;
  const digests = [[t('Archive', '压缩包'), report.archiveSha256], [t('Harness', '底座'), target.harnessSha256],
    ['Node.js', target.nodeSha256], [t('Dependencies', '依赖'), target.dependencySha256]];
  return <section className="mt-3 grid min-w-0 gap-3">
    <p className="text-xs text-muted">{t('Verified on the service host', '服务端复验范围')} · {formats(t)[report.format]} · {
      harnessName(target.harness)} {target.version} · {target.platform} / {target.arch}</p>
    <dl className="grid min-w-0 gap-2">
      {checks.map(key => <div key={key} data-check={key} data-status={report[key].status}
        className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <dt className="min-w-28 font-medium">{names[key]}</dt>
        <dd className="min-w-24"><Status check={report[key]} /></dd>
        <dd className="min-w-0 flex-[1_1_18rem] text-xs text-muted">{report[key].detail}</dd>
      </div>)}
    </dl>
    {!!entries.length && <details className="text-xs" open={report.tools.status === 'fail' || report.permissions.status === 'fail'}>
      <summary className="text-accent-ink">{t('Tool checks by entry', '逐入口验证')} {entries.length}</summary>
      <ul className="mt-2 grid gap-3 rounded-lg bg-inset p-3">
        {entries.map((entry, i) => <li className="grid min-w-0 gap-1" key={i}>
          <strong>{{ python: 'Python', node: 'Node.js', mcp: 'MCP' }[entry.kind]} <code>{entry.component}/{entry.entry}</code>
            {entry.required !== undefined && <span className="ms-3 font-normal text-muted">
              {entry.required ? t('Required', '必查') : t('Optional', '按需核查')}
            </span>}
          </strong>
          {entry.replay && <p className={entry.replay.failed ? 'text-bad' : 'text-muted'}>
            {entry.replay.succeeded || entry.replay.failed || entry.replay.unknown
              ? t(`During replay, ${entry.replay.succeeded} succeeded, ${entry.replay.failed} failed, ${entry.replay.unknown} unknown`,
                `业务复测时调用成功 ${entry.replay.succeeded} 次，失败 ${entry.replay.failed} 次，结果不明 ${entry.replay.unknown} 次`)
              : t('No call to this entry was confirmed during replay.', '业务复测中未确认调用过这个入口。')}
          </p>}
          {entry.source && <span className="text-muted">{{
            public: t('Public trial', '公开试用样例'), agent: t('Agent-authored example', 'Agent 编写的样例'),
            operator: t('User-supplied example', '用户补验样例'),
          }[entry.source]}</span>}
          {(['tool', 'permissions'] as const).map(key => <p key={key}>
            {key === 'tool' ? t('Independent output check', '单独核对输出') : names.permissions} <Status check={entry[key]} />
            <span className="ms-3 text-muted">{entry[key].detail}</span>
          </p>)}
          {(entry.probeSha256 || entry.executionId) && <details className="text-muted">
            <summary>{t('Check references', '核对记录')}</summary>
            {entry.executionId && <p>{t('Public execution', '公开执行记录')} <code className="break-all">{entry.executionId}</code></p>}
            {entry.source === 'public' && entry.executionId && run &&
              <ExecutionHistory run={run} trialExecutions={[entry.executionId]} />}
            {entry.probeSha256 && <p>{t('Example SHA-256', '样例 SHA-256')} <code className="break-all">{entry.probeSha256}</code></p>}
          </details>}
        </li>)}
      </ul>
    </details>}
    {!!report.attachments?.length && <details className="text-xs text-muted">
      <summary>{t('Other bundled scripts', '其他随附脚本')} {report.attachments.length}</summary>
      <ul>{report.attachments.map(file =>
        <li key={file.component + '/' + file.entry}><code>{file.component}/{file.entry}</code></li>)}</ul>
    </details>}
    {!!run?.delivery?.trialLinks?.length && <details className="text-xs text-muted">
      <summary>{t('Reinstall execution links', '重装复测与原开发执行关联')} {run.delivery.trialLinks.length}</summary>
      <ul className="mt-1 grid gap-1">
        {run.delivery.trialLinks.map(link => <li key={link.sample}>
          {t('Sample ', '样例 ')}{link.sample}
          {link.originalExecutionId && <> · {t('Dev', '原开发')} <code>{link.originalExecutionId}</code></>}
          {link.reinstallExecutionId && <> · {t('Reinstall', '重装执行')} <code>{link.reinstallExecutionId}</code></>}
          {link.reusedFromAttempt && <> · {t('Reused from attempt ', '复用自第 ')}{link.reusedFromAttempt}</>}
        </li>)}
      </ul>
    </details>}
    {digests.some(([, value]) => value) && <details className="text-xs text-muted">
      <summary>{t('Build fingerprints', '构建摘要')} · SHA-256</summary>
      {digests.map(([name, value]) => value && <p key={name}>{name} <code className="break-all">{value}</code></p>)}
    </details>}
  </section>;
}

// A supplemental check verifies only the selected entry points. The service
// stores receipts separately and leaves the original delivery decision intact.
export function useSupplementChecks(run: Run) {
  const { t } = useI18n();
  const digest = run.delivery?.archiveSha256;
  const scope = run.id + '/' + digest;
  const [local, setLocal] = useState<{ scope: string; receipts: DeliverySupplement[] }>({ scope, receipts: [] });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const client = useRef<AbortController | null>(null);
  useEffect(() => {
    setPending(false);
    setError('');
    return () => { client.current?.abort(); client.current = null; };
  }, [scope]);
  const records = [...(run.delivery?.supplements ?? []), ...(local.scope === scope ? local.receipts : [])];
  const receipts = [...new Map(records.filter(r => digest && r.archiveSha256 === digest && r.report.archiveSha256 === digest)
    .map(r => [r.at, r])).values()].sort((a, b) => b.at - a.at);

  async function submit(file: File) {
    if (!digest || client.current) return;
    const controller = client.current = new AbortController();
    setPending(true);
    setError('');
    try {
      const probes: unknown = JSON.parse(await file.text());
      if (controller.signal.aborted) return;
      if (!Array.isArray(probes) || !probes.length || probes.some(p => !p || typeof p !== 'object' || Array.isArray(p)))
        throw new SyntaxError();
      const result = await postJson<DeliverySupplement>(runsPath + '/' + encodeURIComponent(run.id) + '/delivery-checks',
        { archiveSha256: digest, probes }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (result?.archiveSha256 !== digest || result.report?.archiveSha256 !== digest) {
        setError(t('This result does not match the package. Refresh the run.', '补验结果与当前交付包不匹配，请刷新运行记录。'));
        return;
      }
      setLocal(prior => ({ scope, receipts: [...(prior.scope === scope ? prior.receipts : []), result] }));
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof SyntaxError
        ? t('Choose a JSON array with at least one example.', '请使用包含至少一份样例的 JSON 数组。')
        : problem(reason, t('Could not verify these components.', '组件补验失败。')));
    } finally {
      if (client.current === controller) {
        client.current = null;
        setPending(false);
      }
    }
  }
  return { receipts, submit, pending, error, clearError: () => setError('') };
}

export function SupplementChecks({ run, rechecks }: { run: Run; rechecks: ReturnType<typeof useSupplementChecks> }) {
  const { t, language } = useI18n();
  const [file, chooseFile] = useState<File>();
  const picker = useRef<HTMLInputElement>(null);
  const { receipts, submit, pending, error } = rechecks;
  if (run.stage !== 'ready' || !run.delivery?.archiveSha256 || !run.delivery.report?.entries.length) return null;
  const entries = run.delivery.report.entries;
  return <section className="grid min-w-0 gap-2 border-t border-line pt-3">
    <h3 className="font-medium">{t('Supplemental component checks', '组件补验')}</h3>
    <p className="text-xs text-muted">{t('Reinstall the original ZIP and check specific entries with public examples. Results are separate from business acceptance.',
      '重新安装原始 ZIP，用公开样例核对指定入口。补验结果单独记录，不改变业务验收结论。')}</p>
    <details className="text-xs text-muted">
      <summary>{t('Example file fields', '样例文件格式')}</summary>
      <p className="my-1">{t('Use a JSON array, one object per entry. Leave out credentials and private data.',
        '使用 JSON 数组，每个入口对应一个对象。请勿包含密钥或私有数据。')}</p>
      {entries.some(e => e.kind !== 'mcp') && <p>{t('Script', '脚本')} <code>component, entry, inputs, outputs</code></p>}
      {entries.some(e => e.kind === 'mcp') && <p>MCP <code>component, tool, arguments, expectedText</code></p>}
    </details>
    <form className="flex min-w-0 flex-wrap items-center gap-2 text-xs"
      onSubmit={event => { event.preventDefault(); if (file) void submit(file); }}>
      <input ref={picker} hidden disabled={pending} type="file" accept=".json,application/json" name="probes"
        onChange={event => { chooseFile(event.currentTarget.files?.[0]); rechecks.clearError(); }} />
      <button type="button" className="btn btn--sm" disabled={pending} onClick={() => picker.current?.click()}>
        {t('Public examples (JSON)', '公开样例（JSON）')}
      </button>
      {file && <span className="min-w-0 text-muted">{file.name}</span>}
      <button type="submit" className="btn btn--sm" disabled={pending || !file}>
        {pending ? t('Checking…', '正在补验…') : t('Verify components', '补验组件')}
      </button>
    </form>
    {error && <p className="text-bad" role="alert">{error}</p>}
    <div role="status" className="sr-only">{pending ? t('Checking…', '正在补验…') :
      receipts[0] && <Status check={receipts[0]} />}</div>
    {receipts.map(({ report, at, status }, index) => <details className="customization-goal-details" key={at} open={index === 0}>
      <summary>
        <time className="me-3 text-xs text-muted">{new Date(at).toLocaleString(language)}</time>
        <Status check={{ status }} />
      </summary>
      <DeliveryEvidence report={report} />
    </details>)}
  </section>;
}
