import { useI18n } from '../../core/preferences';
import type { Run } from '../../../../../customization/contract';
import type { DeliveryAttempt, DeliveryCheck, DeliveryFormat, DeliveryReport } from '../../../../../customization/src/delivery-contract';
import { harnessName } from './answerHarness';
import { runsPath } from './service';

type Translate = ReturnType<typeof useI18n>['t'];
const checks = ['build', 'install', 'terminal', 'permissions', 'tools', 'task', 'remove'] as const;

function labels(t: Translate) {
  return {
    build: t('Build', '构建'), install: t('Clean install', '干净安装'), terminal: t('Terminal', '终端'),
    permissions: t('Permissions', '权限'), tools: t('Tool calls', '工具调用'),
    task: t('Task replay', '业务复测'), remove: t('Uninstall', '卸载'),
  };
}

function formats(t: Translate) {
  return {
    lightweight: t('Lightweight package', '轻量包'), environment: t('Full environment package', '完整环境包'),
    standalone: t('Standalone package', '完整独立包'),
  };
}

function Status({ check }: { check: DeliveryCheck }) {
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
    ready: t('Package verified', '交付包已核验'),
    unverified: t('Package available, checks incomplete', '交付包可下载，尚未完成全部核验'),
    failed: t('Delivery failed', '交付失败'),
    interrupted: t('Delivery interrupted', '交付中断'),
  };
  const tone = { running: 'text-muted', ready: 'text-ok', unverified: 'text-warn', failed: 'text-bad', interrupted: 'text-warn' };
  return <span className={'text-xs ' + tone[status]} data-delivery-status={status}>{names[status]}</span>;
}

export function DeliverySummary({ report, open }: { report: DeliveryReport; open: () => void }) {
  const { t } = useI18n();
  const names = labels(t);
  const failed = checks.find(key => report[key].status === 'fail');
  const issue = failed ?? checks.find(key => report[key].status === 'uncertain');
  return <section className="grid gap-1 border-t border-line pt-3 text-sm">
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <button type="button" className="font-medium text-accent-ink hover:underline" onClick={open}>
        {t('Delivery checks', '交付检查')} ↗
      </button>
      {checks.filter(key => key === 'tools' || key === 'task' || key === issue).map(key =>
        <span key={key}>{names[key]} <Status check={report[key]} /></span>)}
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
  const report = run.delivery?.report;
  if (!report) return null;
  const download = run.stage === 'ready' && run.downloadUrl?.startsWith('/api/customization/') && run.downloadUrl;
  const names = formats(t);
  return <section className="grid gap-2">
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
      <h3 className="font-semibold">{t('Export this revision', '导出当前版本')}</h3>
      {run.active != null && <span className="text-xs text-muted">
        {run.active ? t('Selected for this project', '项目已选用') : t('Not selected for this project', '项目未选用')}
      </span>}
      <a download href={deliveryLink(download || runsPath + '/' + encodeURIComponent(run.id) + '/download', 'report')}
        className="ms-auto text-xs text-accent-ink hover:underline">
        {t('Download report (JSON)', '下载报告（JSON）')}
      </a>
    </div>
    <ul className="grid gap-1.5">
      {report.formats.map(({ format, reason, available }) => <li key={format}
        className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line py-1">
        <strong className="min-w-40 font-medium">{names[format]}</strong>
        <span className="min-w-0 flex-[1_1_18rem] text-xs text-muted">{reason}</span>
        {available && download ?
          <a download className="btn btn--primary btn--sm" href={deliveryLink(download, format)}
            id={format === report.format ? 'customization-download' : undefined}
            aria-label={t('Download ', '下载') + names[format]}>{t('Download ZIP', '下载 ZIP')}</a>
          : <button type="button" disabled className="btn btn--sm">{t('Unavailable', '暂不可用')}</button>}
      </li>)}
    </ul>
    <p className="text-xs text-muted">{t('Check target dependencies and model access separately. Exporting does not change your project selection.',
      '请分别确认目标环境的安装条件和模型访问条件。导出不会更改项目选用的版本。')}</p>
  </section>;
}

export function DeliveryEvidence({ report }: { report: DeliveryReport }) {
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
          <strong>{{ python: 'Python', node: 'Node.js', mcp: 'MCP' }[entry.kind]} <code>{entry.component}/{entry.entry}</code></strong>
          {(['tool', 'permissions'] as const).map(key => <p key={key}>
            {key === 'tool' ? names.tools : names.permissions} <Status check={entry[key]} />
            <span className="ms-3 text-muted">{entry[key].detail}</span>
          </p>)}
        </li>)}
      </ul>
    </details>}
    {digests.some(([, value]) => value) && <details className="text-xs text-muted">
      <summary>{t('Build fingerprints', '构建摘要')} · SHA-256</summary>
      {digests.map(([name, value]) => value && <p key={name}>{name} <code className="break-all">{value}</code></p>)}
    </details>}
  </section>;
}
