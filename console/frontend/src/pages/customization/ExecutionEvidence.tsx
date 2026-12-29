import type { Execution, TrialEvidence } from '../../../../../customization/src/project-contract';
import { useI18n } from '../../core/preferences';
import { harnessName } from './answerHarness';
import { orderedOperations } from '../../../../../customization/src/operation-order';
import { Operations, TaskEnvironmentReport } from './TaskEnvironment';
import { ServiceActivity } from './ServiceActivity';
import { runsPath } from './service';
import { Uncollected } from './Uncollected';

function FileManifest({ runId, execution, manifest, missing, open, collectionUnavailable, extraArtifactCount, artifactOmissions }:
  TrialEvidence & { runId?: string; execution: string }) {
  const { t, language } = useI18n();
  const kinds = {
    file: t('Submitted', '已提交'), add: t('Added', '新增'), modify: t('Modified', '修改'), delete: t('Deleted', '删除'),
  };
  if (!open && !collectionUnavailable && !manifest.length && !missing.length && !extraArtifactCount) return null;
  const missingLabel = open ? t('Unmatched reference paths', '未同名的参考路径') : t('Missing', '缺失');
  return <section className="grid min-w-0 gap-1">
    <h4 className="font-medium text-ink">
      {t('Trial file manifest', '试用产物清单')} {manifest.length}
      {!!missing.length && <span className="ms-2 text-warn">{missingLabel} {missing.length}</span>}
      {' '}<Uncollected count={extraArtifactCount} reasons={artifactOmissions} />
    </h4>
    {collectionUnavailable ? <p className="text-warn">{t('File collection unavailable', '缺少文件采集记录')}</p>
      : open && <p className="text-muted">{t('Any output name was allowed. Collection alone does not verify the contents.',
        '允许自由命名。收取记录只说明文件已留存，内容是否正确需另行核对。')}</p>}
    <ul className="grid max-h-52 min-w-0 gap-1 overflow-auto">
      {manifest.map(({ source, path, kind, bytes, sha256, binary }) => <li key={source + '/' + path}>
        <span>{kinds[kind]}</span> <code className="text-ink">{path}</code>
        {binary && <span> · {t('Binary', '二进制')}</span>}
        {bytes != null && <span> · {bytes.toLocaleString(language)} {t('bytes', '字节')}</span>}
        {runId && source === 'artifact' && kind === 'file' && sha256 && <a download className="ms-2 text-accent-ink"
          href={runsPath + '/' + encodeURIComponent(runId) + '/executions/' + encodeURIComponent(execution) +
            '/file?' + new URLSearchParams({ path })}>{t('Download original', '取回原件')}</a>}
        {sha256 && <details><summary>SHA-256</summary><code className="break-all">{sha256}</code></details>}
      </li>)}
      {missing.map(path => <li key={path} className="text-warn">{missingLabel} <code>{path}</code></li>)}
    </ul>
  </section>;
}

export function ExecutionEvidence({ entry, runId }: { entry: Execution; runId?: string }) {
  const { t } = useI18n();
  const { dependencies, receipt, retryOf, failureOrigin } = entry;
  const trace = entry.scope === 'development' ? entry.trace : undefined;
  const evidence = entry.scope === 'development' && (entry.status === 'completed' || entry.status === 'reused')
    ? entry.trialEvidence : undefined;
  const observed = entry.scope === 'development' && entry.trialOperations?.length && !evidence?.taskEnvironment
    ? orderedOperations(entry.trialOperations) : undefined;
  return <div className="my-2 grid min-w-0 gap-2">
    {retryOf && <p>{t('Previous attempt', '上次尝试')} <code>{retryOf}</code></p>}
    {failureOrigin && <p>{t('Failure attribution', '故障归属')} · {{
      candidate: t('Candidate', '候选'), platform: t('Platform', '平台'),
      unknown: t('Unknown', '未知'), cancelled: t('Cancelled', '已取消'),
    }[failureOrigin]}</p>}
    {entry.scope === 'development' && entry.trialSubmission === 'unverified' &&
      <p className="text-warn">{t('Could not verify this submission against its receipt.', '未能核实提交与执行回执是否匹配。')}</p>}
    {evidence?.context && <details className="grid gap-1">
      <summary>{t('Task and tools available at the time', '作答时收到的任务和可用工具')}</summary>
      <div className="mt-2 grid min-w-0 gap-1.5 [overflow-wrap:anywhere]">
        <pre className="max-h-52 overflow-auto whitespace-pre-wrap font-sans">{evidence.context.task}</pre>
        {evidence.context.components?.map(item => <div key={item.id}>
          <strong>{item.id}</strong> <span className="text-muted">{item.type}</span>
          {item.instructions && <p className="whitespace-pre-wrap">{item.instructions}</p>}
          {item.tools === undefined ? <span>{t('Tool list unavailable', '未记录工具清单')}</span>
            : item.tools.map(tool => <p key={tool}><code>{item.id}.{tool}</code> {item.hints?.[tool]}</p>)}
        </div>)}
        {evidence.context.localResponses?.map((item, i) => <details key={i}>
          <summary>#{i + 1} {item.method} {item.path} HTTP {item.status}</summary>
          <pre className="whitespace-pre-wrap">{item.withheld ? t('Protected response', '受保护的响应') : item.body}</pre>
        </details>)}
        <p className="text-muted">{t('The tool list shows availability. See the operations below for actual calls. Web records exclude page text and form values.',
          '工具清单只表示当时可用。实际调用见操作记录，网页记录不含正文和表单值。')}</p>
      </div>
    </details>}
    {evidence && <FileManifest {...evidence} runId={entry.trialSubmission === 'verified' ? runId : undefined} execution={entry.id} />}
    {evidence?.service && <ServiceActivity service={evidence.service} />}
    {evidence?.taskEnvironment && <TaskEnvironmentReport report={evidence.taskEnvironment} />}
    {observed && <section className="grid min-w-0 gap-1">
      <h4 className="font-medium text-ink">{t('Observed operations', '已观察到的操作')} {observed.operations.length}</h4>
      <p className="text-warn">{t('No final environment report. Verify any writes before retrying.',
        '尚无最终环境报告，重试前请先核实写入结果。')}</p>
      {observed.order !== 'complete' && <p>{t('Order unavailable', '无法核实操作顺序')}</p>}
      <Operations calls={observed.operations} ordered={observed.order === 'complete'} />
    </section>}
    {receipt && <div>
      <p className={receipt.complete ? 'text-ink' : 'text-warn'}>
        {receipt.complete ? t('Workspace evidence complete', '工作区证据完整') : t('Incomplete workspace evidence', '工作区证据不完整')}
        {receipt.cleanupPending && <span className="ms-2 text-warn">{t('Cleanup pending', '待清理')}</span>}
      </p>
      <p>{t('Session', '会话')} <code>{receipt.sessionId}</code> · {t('Version', '版本')} <code>{receipt.version}</code></p>
      <p>{t('Evidence digest', '证据摘要')} <code className="break-all">{receipt.evidenceDigest}</code></p>
    </div>}
    {dependencies && (dependencies.python || dependencies.node) && <details>
      <summary>
        {t('Locked dependencies', '锁定依赖')}
        {dependencies.python && <> · Python {dependencies.python.version}</>}
        {dependencies.node && <> · Node.js {dependencies.node.version}</>}
      </summary>
      <p>SHA-256 <code className="break-all">{dependencies.sha256}</code></p>
      {dependencies.components.map(component => !!(component.entries.length || component.packages.length) && <div key={component.name}>
        <strong>{component.name}</strong>
        {!!component.entries.length && <> · <code>{component.entries.join(', ')}</code></>}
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
