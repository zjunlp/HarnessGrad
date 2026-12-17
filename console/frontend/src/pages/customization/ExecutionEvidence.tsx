import type { Execution } from '../../../../../customization/src/project-contract';
import { useI18n } from '../../core/preferences';
import { harnessName } from './answerHarness';

export function ExecutionEvidence({ entry }: { entry: Execution }) {
  const { t } = useI18n();
  const { dependencies, receipt, retryOf, failureOrigin } = entry;
  const trace = entry.scope === 'development' ? entry.trace : undefined;
  return <div className="my-2 grid min-w-0 gap-2">
    {retryOf && <p>{t('Previous attempt', '上次尝试')} <code>{retryOf}</code></p>}
    {failureOrigin && <p>{t('Failure attribution', '故障归属')} · {{
      candidate: t('Candidate', '候选'), platform: t('Platform', '平台'),
      unknown: t('Unknown', '未知'), cancelled: t('Cancelled', '已取消'),
    }[failureOrigin]}</p>}
    {receipt && <div>
      <p className={receipt.complete ? 'text-ink' : 'text-warn'}>
        {receipt.complete ? t('Workspace evidence complete', '工作区证据完整') : t('Incomplete workspace evidence', '工作区证据不完整')}
        {receipt.cleanupPending && <span className="ms-2 text-warn">{t('Cleanup pending', '待清理')}</span>}
      </p>
      <p>{t('Session', '会话')} <code>{receipt.sessionId}</code> · {t('Version', '版本')} <code>{receipt.version}</code></p>
      <p>{t('Evidence digest', '证据摘要')} <code className="break-all">{receipt.evidenceDigest}</code></p>
    </div>}
    {dependencies && <details>
      <summary>Python {dependencies.python.version} · {t('Locked dependencies', '锁定依赖')}</summary>
      <p>SHA-256 <code className="break-all">{dependencies.sha256}</code></p>
      {dependencies.components.map(component => !!component.entries.length && <div key={component.name}>
        <strong>{component.name}</strong> · <code>{component.entries.join(', ')}</code>
        {component.packages.map(pkg => <p key={pkg.name}>{pkg.name} {pkg.version} · <code className="break-all">{pkg.sha256}</code></p>)}
      </div>)}
    </details>}
    {trace ? <>
      <p className="font-medium text-ink">{harnessName(trace.source)} · {{
        complete: t('Recorded calls', '调用记录'), partial: t('Partial call history', '调用记录不完整'),
        unavailable: t('Call history unavailable', '无法观测调用'),
      }[trace.capture]} {trace.calls.length}
        {trace.interruption && <span className="ms-2 text-warn">{trace.interruption === 'timeout'
          ? t('Timeout', '超时') : t('Cancelled', '已取消')}</span>}
      </p>
      {trace.gaps.map((gap, i) => <p className="text-warn" key={i}>{gap}</p>)}
      {!!trace.reads.length && <div className="flex flex-wrap gap-x-3 gap-y-1">
        <strong>{t('Component reads', '组件读取')}</strong>
        {trace.reads.map(({ component, status }) => <span key={component}><code>{component}</code> {{
          confirmed: t('Confirmed', '已确认'), notObserved: t('Not observed', '未观察到'), unobservable: t('Unobservable', '无法观察'),
        }[status]}</span>)}
      </div>}
      {!!trace.calls.length && <ol className="grid min-w-0 gap-1">
        {trace.calls.map(call => <li key={call.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 border-s-2 border-line ps-2">
          <span>#{call.id}</span>
          <code className="text-ink">{call.command ?? call.kind}</code>
          {call.component && <code>{call.component}{call.entry && '/' + call.entry}{call.line && '#' + call.line}</code>}
          <span className={call.status === 'failed' ? 'text-bad' : undefined}>{{
            succeeded: t('Succeeded', '执行成功'), failed: t('Failed', '执行失败'), unknown: t('Unknown result', '结果未知'),
          }[call.status]}</span>
          {call.issue && <code className="text-bad">{call.issue}</code>}
          {call.exitCode != null && <span>{t('Exit', '退出码')} {call.exitCode}</span>}
          {call.cwd && <span>{t('Directory', '目录')} {{ '/work': '/work', other: t('Other', '其他'), unknown: t('Unknown', '未知') }[call.cwd]}</span>}
          {call.startedAt != null && call.endedAt != null && call.endedAt >= call.startedAt &&
            <span>{call.endedAt - call.startedAt} ms</span>}
        </li>)}
      </ol>}
    </> : entry.scope === 'development' && entry.status !== 'running' && <p>{t('No call history recorded.', '没有调用明细记录。')}</p>}
  </div>;
}
