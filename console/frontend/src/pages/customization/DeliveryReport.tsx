import { useEffect, useRef, useState } from 'react';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { useI18n } from '../../core/preferences';
import type { Run } from '../../../../../customization/contract';
import type { DeliveryAttempt, DeliveryCheck, DeliveryFormat, DeliveryReport } from '../../../../../customization/src/delivery-contract';
import { harnessName } from './answerHarness';
import { runsPath } from './service';

export type VerifiedDownloadScopeOpinion = {
  id: string;
  author: string;
  purpose: string;
  at?: number;
  supersedes?: string;
  supersededBy?: string;
  rebuts?: string;
  notices?: string[];
  action?: string;
  decision?: string;
  condition?: string;
};

export type VerifiedDownloadScope = {
  verification?: 'integrity-only';
  lightweightSha256?: string;
  restricted?: boolean;
  operationPermissions?: Record<string, boolean>;
  opinions?: VerifiedDownloadScopeOpinion[];
  limitations?: string[];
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
          ...(record.verification === 'integrity-only' && { verification: record.verification }),
          ...(typeof record.lightweightSha256 === 'string' && { lightweightSha256: record.lightweightSha256 }),
          ...(typeof record.restricted === 'boolean' ? { restricted: record.restricted } : {}),
          ...(operationPermissions && Object.keys(operationPermissions).length ? { operationPermissions } : {}),
          ...(opinions?.length ? { opinions } : {}),
          ...(Array.isArray(record.limitations) ? { limitations: record.limitations.filter((v): v is string => typeof v === 'string') } : {}),
        };
      }
    } catch { /* Ignore malformed optional scope metadata */ }
  }
  const contentType = res.headers.get('Content-Type')?.split(';')[0]?.trim();
  if (!headerHash || !/^[a-f0-9]{64}$/.test(headerHash))
    throw new Error('服务端未返回有效的 X-HarnessGrad-SHA256 摘要，已取消保存未核验的交付文件。');
  if (res.headers.get('X-HarnessGrad-Delivery-Format') !== format ||
      contentType !== (format === 'report' ? 'application/json' : 'application/zip'))
    throw new Error('返回的交付格式与请求不符，已取消保存。');
  const bytes = new Uint8Array(await res.arrayBuffer());
  const actualSha256 = bytesToHex(sha256(bytes));
  if (actualSha256 !== headerHash) {
    throw new Error(`文件 SHA-256 核验不匹配：期望 ${headerHash}，实际 ${actualSha256}，已取消保存。`);
  }
  if (format === 'lightweight' && expectedLightweightSha256 && actualSha256 !== expectedLightweightSha256.toLowerCase()) {
    throw new Error(`轻量包 SHA-256 与记录的交付摘要不一致（期望 ${expectedLightweightSha256}，实际 ${actualSha256}），已取消保存。`);
  }
  if ((format === 'standalone' || format === 'environment') &&
      (scope?.verification !== 'integrity-only' || !/^[a-f0-9]{64}$/.test(scope.lightweightSha256 ?? '') ||
        (expectedLightweightSha256 && scope.lightweightSha256 !== expectedLightweightSha256.toLowerCase())))
    throw new Error('扩展包的原包摘要或核验范围不符，已取消保存。');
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
        run.delivery?.archiveSha256,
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
    task: t('Business checks after installation', '装后业务实测'), remove: t('Uninstall', '卸载'),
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
  return checks.some(key => key !== 'tools' && report[key].status === 'fail') ||
    report.entries.some(entry => entry.required && entry.tool.status === 'fail');
}

export function DeliveryStatus({ status }: Pick<DeliveryAttempt, 'status'>) {
  const { t } = useI18n();
  if (!status) return null;
  const names = {
    running: t('Checking the package', '正在核验交付包'),
    ready: t('Installation checks passed for the declared requirements', '已通过声明范围内的安装检查'),
    unverified: t('Installation checks incomplete', '技术安装检查尚未全部核实'),
    failed: t('Delivery failed', '交付失败'),
    interrupted: t('Delivery interrupted', '交付中断'),
  };
  const tone = { running: 'text-muted', ready: 'text-ok', unverified: 'text-warn', failed: 'text-bad', interrupted: 'text-warn' };
  return <span data-delivery-status={status} className={'text-xs ' + tone[status]}>
    {names[status]}
  </span>;
}

export function DeliverySummary({ report, open }: { report: DeliveryReport; open: () => void }) {
  const { t } = useI18n();
  const names = labels(t);
  const required = report.entries.filter(entry => entry.required);
  const unrecovered = report.entries.reduce((total, entry) => total + (entry.replay?.unrecovered ?? 0), 0);
  const confirmed = required.filter(entry => entry.invocation?.status === 'pass').length;
  const failed = checks.find(key => report[key].status === 'fail');
  const issue = failed ?? checks.find(key => key !== 'tools' && report[key].status === 'uncertain') ??
    (report.tools.status === 'uncertain' ? 'tools' : undefined);
  return <section className="grid gap-1 border-t border-line pt-3 text-sm">
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <button type="button" className="font-medium text-accent-ink hover:underline" onClick={open}>
        {t('Delivery checks', '交付检查')} ↗
      </button>
      {checks.map(key =>
        <span key={key}>{names[key]} {key === 'task' && report.task.status === 'not-applicable'
          ? t('Not tested', '未测') : <Status check={report[key]} />}</span>)}
      {!!required.length && <span className={confirmed === required.length ? undefined : 'text-warn'}>
        {t('Required entries called after installation', '已确认装后调用的必查入口')} {confirmed}/{required.length}
      </span>}
      {!!report.usageUnknown?.length && <span className="text-warn">
        {t('Script usage unspecified', '随包脚本用途未说明')} · {report.usageUnknown.join(', ')}
      </span>}
      {!!unrecovered && <span className="text-warn">{t('Entry failures without recovery, counted per answer', '按答卷及入口统计的未恢复失败')} {unrecovered}</span>}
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
      !run.delivery?.distributionRestricted) return null;
  const download = run.stage === 'ready' && selfDownloadAllowed
    ? (safeDownloadUrl ?? (run.operationPermissions?.selfDownload.allowed ? runsPath + '/' + encodeURIComponent(run.id) + '/download' : undefined))
    : undefined;
  const access = run.stage === 'ready' && run.operationPermissions;
  const names = formats(t);
  const supported = report?.formats.filter(item => item.available) ?? [];
  const unsupported = report?.formats.filter(item => !item.available) ?? [];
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
    {access && <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
      {([
        [t('Isolated use', '隔离试用'), access.isolatedUse],
        [t('Personal download', '本人下载'), access.selfDownload],
        [t('Project selection', '项目选用'), access.selectForProject],
        [t('Project sharing', '项目分享'), access.shareProject],
        [t('Public release', '公开发布'), access.releasePublic],
      ] as const).map(([label, check]) => check && <span key={label} className={check.allowed ? 'text-muted' : 'text-warn'}>
        {label} · {check.allowed ? t('Allowed', '允许') : t('Restricted', '受限')}
      </span>)}
    </div>}
    {!report && run.stage === 'unchanged' && !!run.installationTrials?.length &&
      <section className="text-xs text-warn">
        <p>{t('No package was produced. These installed checks were not run.', '本次没有生成交付包，以下装后业务实测未执行。')}</p>
        {run.installationTrials.map(item => <p key={item.caseId}>{item.caseId} × {item.samples ?? 1}</p>)}
      </section>}
    {run.publicationBlocked && <p role="alert" className="error text-xs">
      {t('Distribution blocked: ', '已阻止对外发布：')}{run.publicationBlocked.reason}
    </p>}
    {run.delivery?.distributionRestricted &&
      <p role="alert" className="error text-xs">{run.delivery.distributionRestricted.reason}</p>}
    {!selfDownloadAllowed && run.operationPermissions?.selfDownload.reason &&
      run.operationPermissions.selfDownload.code !== 'no_bundle' &&
      !run.publicationBlocked && !run.delivery?.distributionRestricted &&
      <p role="alert" className="error text-xs">{run.operationPermissions.selfDownload.reason}</p>}
    {run.delivery?.archiveSha256 && <p className="font-mono text-xs text-muted">
      {t('Lightweight ZIP SHA-256 ', '轻量包 SHA-256 ')}<code className="break-all">{run.delivery.archiveSha256}</code>
    </p>}
    {report && supported.length > 0 && <ul className="grid gap-1.5">
      {supported.map(({ format, reason }) => {
        const href = download ? deliveryLink(download, format) : '';
        const fallbackName = format === 'lightweight' ? `${pkgName}.zip` : `${pkgName}-${format}.zip`;
        return <li key={format}
          className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line py-1">
          <strong className="min-w-40 font-medium">{names[format]}</strong>
          <span className="min-w-0 flex-[1_1_18rem] text-xs text-muted">{reason}</span>
          {download ?
            <a download className="btn btn--primary btn--sm" href={href}
              id={format === report.format ? 'customization-download' : undefined}
              aria-label={t('Download ', '下载') + names[format]}
              onClick={event => {
                event.preventDefault();
                void verified.save(href, format, fallbackName);
              }}>
              {verified.downloading === format ? t('Verifying…', '正在核验…') : t('Download ZIP', '下载 ZIP')}
            </a>
            : <span className="text-xs text-muted">{t('Unavailable', '暂不可用')}</span>}
        </li>;
      })}
    </ul>}
    {unsupported.length > 0 && <details className="text-xs text-muted">
      <summary>{t('Unavailable formats and reasons', '不可用的格式及原因')} ({unsupported.length})</summary>
      <ul className="mt-2 grid gap-1.5">
        {unsupported.map(({ format, reason }) => <li key={format}>
          <strong className="font-medium">{names[format]}</strong> · {reason}
        </li>)}
      </ul>
    </details>}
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
          {verified.receipt.scope.restricted && <span className="ms-2 text-warn">{t('Active restrictions apply', '存在生效限制')}</span>}
        </p>
        {verified.receipt.scope.verification === 'integrity-only' &&
          <p>{t('Additional files checked for integrity only. Source lightweight ZIP', '新增文件只核过完整性。来源轻量包')}
            {' '}SHA-256 <code className="break-all">{verified.receipt.scope.lightweightSha256}</code>
          </p>}
        {!!verified.receipt.scope.opinions?.length && <ul className="list-disc ps-4">
          {verified.receipt.scope.opinions.map(op => <li key={op.id}>
            {op.author} · {op.purpose} · {op.id} {op.action ?? op.decision} {op.condition}
            {op.at !== undefined && <time> {new Date(op.at).toLocaleString()}</time>}
            {op.supersedes && <span> {t('Corrects', '更正')} {op.supersedes}</span>}
            {op.supersededBy && <span> {t('Corrected by author', '已由原作者更正')} {op.supersededBy}</span>}
            {op.rebuts && <span> {t('Rebuts', '反驳')} {op.rebuts}</span>}
            {op.notices?.map((note, n) => <p key={n} className="text-warn">{note}</p>)}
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
    {report && <p className="text-xs text-muted">{t('The ZIP contains the components and installation instructions. Find scores, recommendations and revisions in the JSON report. Downloads check the requested format and SHA-256 before saving. Environment and standalone downloads also check the source ZIP digest and verification scope. Exporting leaves your project selection unchanged.',
      'ZIP 提供组件与安装说明。成绩、建议与后续更正见 JSON 报告。下载前核对格式和文件摘要，完整环境包和独立包还要核对来源轻量包摘要和验证范围。导出不改变项目选用。')}</p>}
  </section>;
}

export function DeliveryEvidence({ report, attempt }: { report: DeliveryReport; attempt?: DeliveryAttempt }) {
  const { t } = useI18n();
  const names = labels(t);
  const { target, entries } = report;
  const digests = [[t('Archive', '压缩包'), report.archiveSha256], [t('Harness', '底座'), target.harnessSha256],
    ['Node.js', target.nodeSha256], [t('Dependencies', '依赖'), target.dependencySha256]];
  return <section className="mt-3 grid min-w-0 gap-3">
    <p className="text-xs text-muted">{t('Service host checks', '服务端复验范围')} · {formats(t)[report.format]} · {
      harnessName(target.harness)} {target.version} · {target.platform} / {target.arch}</p>
    <dl className="grid min-w-0 gap-2">
      {checks.map(key => <div key={key} data-check={key} data-status={report[key].status}
        className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <dt className="min-w-28 font-medium">{names[key]}</dt>
        <dd className="min-w-24">{key === 'task' && report.task.status === 'not-applicable'
          ? t('Not tested', '未测') : <Status check={report[key]} />}</dd>
        <dd className="min-w-0 flex-[1_1_18rem] text-xs text-muted">{report[key].detail}</dd>
      </div>)}
    </dl>
    {!!report.usageUnknown?.length && <p className="text-xs text-warn">
      {t('Script usage unspecified', '随包脚本用途未说明')} · {report.usageUnknown.join(', ')}
    </p>}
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
          {!!entry.replay?.unrecovered && <p className="text-warn">
            {t('Answers with a failed call and no later success', '入口调用失败且未见后续成功的答卷')} {entry.replay.unrecovered}
          </p>}
          {entry.source && <span className="text-muted">{{
            public: t('Public trial', '公开试用样例'), agent: t('Agent-authored example', 'Agent 编写的样例'),
            operator: t('Local example', '本地样例'),
          }[entry.source]}</span>}
          <p>{entry.kind === 'mcp' ? names.permissions : t('Terminal isolation', '终端隔离')} <Status check={entry.permissions} />
            <span className="ms-3 text-muted">{entry.permissions.detail}</span>
          </p>
          <p>{t('Invocation after installation', '装后入口调用')}{' '}
            {entry.invocation ? <><Status check={entry.invocation} />
              <span className="ms-3 text-muted">{entry.invocation.detail}</span></> :
              <span className="text-warn">{t('Unverified', '未核实')}</span>}
          </p>
          <p>{entry.registered ? t('Output of registered check', '登记样例的输出核对')
            : t('Independent output check', '单独核对输出')} <Status check={entry.tool} />
            <span className="ms-3 text-muted">{entry.tool.detail}</span>
          </p>
          {entry.probeSha256 && <details className="text-muted">
            <summary>{t('Check references', '核对记录')}</summary>
            <p>{t('Example SHA-256', '样例 SHA-256')} <code className="break-all">{entry.probeSha256}</code></p>
          </details>}
        </li>)}
      </ul>
    </details>}
    {!!report.attachments?.length && <details className="text-xs text-muted">
      <summary>{t('Other bundled scripts', '其他随附脚本')} {report.attachments.length}</summary>
      <ul>{report.attachments.map(file =>
        <li key={file.component + '/' + file.entry}><code>{file.component}/{file.entry}</code></li>)}</ul>
    </details>}
    {attempt?.business && <div className="grid gap-1 text-xs">
      <strong>{attempt.business.requestedBy === 'user'
        ? t('Requested by the user', '用户约定的装后范围') : t('Selected by the agent', '主 Agent 选择的装后范围')}</strong>
      {attempt.business.cases.map(item => <p key={item.caseId}>
        <code>{item.caseId}</code> × {item.samples} {item.gap && <span className="text-warn">{item.gap}</span>}
      </p>)}
    </div>}
    {!!attempt?.trialLinks?.length && <details className="text-xs text-muted">
      <summary>{t('Installed executions and sources', '装后执行及来源')} {attempt.trialLinks.length}</summary>
      <ul className="mt-1 grid gap-1">
        {attempt.trialLinks.map(link => <li key={link.sample}>
          <code>{link.caseId}</code> #{link.repetition} · {link.status
            ? ({ pass: t('Passed', '通过'), fail: t('Failed', '失败'), observed: t('Observed only', '仅观察'),
                missing: t('Missing', '缺测'), uncertain: t('Unverified', '未核实') })[link.status]
            : t('Pending', '待执行')}
          {link.origin && <> · {({ fresh: t('Fresh answer', '新作答'), regraded: t('Scored a saved answer', '沿用答卷判分'),
            reusedGrade: t('Reused result', '沿用结果'), unknown: t('Unverified source', '来源未核实') })[link.origin]}</>}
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
