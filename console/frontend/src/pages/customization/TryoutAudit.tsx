import { useI18n } from '../../core/preferences';

type Outcome = 'written' | 'possible' | 'rejected' | 'accepted' | 'observed' | 'unknown';
type Request = {
  request?: number;
  tool: 'direct' | 'click' | 'observe' | 'status' | 'unknown';
  method?: string;
  path?: string;
  button?: number;
  label?: string;
  status?: number;
  outcome: Outcome;
  reason?: string;
  fromState?: number;
  toState?: number;
};

export type TryoutEvidence = {
  audit?: {
    coverage: 'complete' | 'partial' | 'legacy' | 'unavailable';
    requests: Request[];
  };
  operations?: { method: string; path: string; status: number; label?: string }[];
  finalState?: string;
  observations?: number;
};

export function TryoutAudit({ item, completed, prefix = 'tryout' }: {
  item: TryoutEvidence & { browser: boolean }; completed: boolean; prefix?: string;
}) {
  const { t } = useI18n();
  const coverage = item.audit?.coverage ?? 'legacy';
  const limited = !completed || coverage !== 'complete';
  // Older receipts contain HTTP results only. A 200 response alone cannot
  // distinguish an explicit state assignment from a read.
  const requests: Request[] = coverage === 'legacy' && !item.audit?.requests.length
    ? (item.operations ?? []).map(op => ({ ...op, tool: 'unknown', outcome: 'unknown' }))
    : item.audit?.requests ?? [];
  const counts = new Map<Outcome, number>();
  for (const row of requests) counts.set(row.outcome, (counts.get(row.outcome) ?? 0) + 1);
  const labels: Record<Outcome, string> = {
    written: t('Confirmed write', '明确写入'), possible: t('Possible write', '可能写入'),
    rejected: t('Rejected', '已拒绝'), accepted: t('Accepted', '已受理'),
    observed: t('Viewed only', '仅查看'), unknown: t('Result unknown', '结果未知'),
  };
  const tools = {
    direct: t('Direct call', '直接调用'), click: t('Click', '点击'), observe: t('View page', '查看页面'),
    status: t('Check status', '查询状态'), unknown: t('Request', '请求'),
  };
  const reasons = new Map([
    ['state_conflict', t('Blocked in the current state', '当前状态不允许')],
    ['busy', t('Another operation is in progress', '正在处理另一操作')],
    ['unavailable', t('Entry point closed', '入口已关闭')],
    ['unknown_route', t('Unknown path', '未识别的路径')],
    ['control_unavailable', t('Button unavailable', '该按钮当前不可用')],
    ['interrupted', t('Recording interrupted', '记录中断')],
  ]);
  const noBusinessAction = !limited && !counts.has('written') && !counts.has('possible')
    && requests.every(row => row.tool === 'observe' || row.tool === 'status');
  const showViews = item.browser && typeof item.observations === 'number';
  const warning = coverage === 'legacy' ? t('Older record.', '旧版记录。')
    : coverage === 'unavailable' ? t('Request log unavailable.', '请求记录不可用。')
    : t('Partial record.', '记录不完整。');

  const Heading = prefix === 'tryout' ? 'h3' : 'h4';
  return <section id={prefix + '-audit'} data-coverage={coverage} className="grid min-w-0 gap-2 text-xs/5">
    <div id={prefix + '-audit-summary'} className="flex flex-wrap items-center gap-2">
      <Heading className="w-full text-sm font-semibold">{t('Operation log', '操作记录')}</Heading>
      {(Object.keys(labels) as Outcome[]).map(outcome => counts.has(outcome) &&
        <span key={outcome} data-outcome={outcome} className={outcome === 'written' ? 'badge badge--accent'
          : outcome === 'possible' || outcome === 'rejected' || outcome === 'unknown' ? 'badge badge--warn' : 'badge'}>
          {labels[outcome]} {counts.get(outcome)}
        </span>)}
      {noBusinessAction && <span>{t('The entry point recorded no business operations.', '入口未记录业务操作。')}</span>}
    </div>
    <p className="text-muted">
      {t('Only requests reaching the local simulator are logged. Other attempts are invisible.',
        '仅记录到达本机模拟入口的请求，未到达入口的尝试不可见。')}
      {limited && <span className="text-warn"> {warning} {t(
        'Coverage is limited. Other attempts or writes cannot be ruled out.',
        '记录范围有限，无法排除其他尝试或写入。')}</span>}
    </p>
    {!completed && <p className="text-muted">{t(
      'Any writes affected only this isolated simulation. No files are available.',
      '即使发生写入，也只影响本次隔离环境。本次没有可下载文件。')}</p>}
    {!!requests.length && <details id={prefix + '-audit-details'}>
      <summary className="text-accent-ink">{t('Request details', '请求详情')} {requests.length}</summary>
      <div className="mt-2 grid min-w-0 gap-2 text-muted">
        {counts.has('written') && <p>{t('A confirmed write assigns a state, even if the value stays the same.',
          '明确写入表示模拟服务执行了状态赋值，赋值前后的值可以相同。')}</p>}
        {counts.has('possible') && <p>{t('The request for a possible write was sent to the simulator. The result could not be verified.',
          '可能写入表示已向模拟服务发送请求，无法核实写入结果。')}</p>}
        {counts.has('accepted') && <p>{t('Acceptance alone does not confirm a write.', '已受理仅表示接受了请求，无法据此确认写入。')}</p>}
        <ol id={prefix + '-operations'} className="grid min-w-0 divide-y divide-line text-ink">
          {requests.map((row, i) => <li key={i} data-outcome={row.outcome}
            className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 py-2">
            {row.request != null && <span className="text-muted">#{row.request}</span>}
            <span>{tools[row.tool]}</span>
            {row.button != null && <span>{t('Button', '按钮')} #{row.button}</span>}
            {row.label && <span>{row.label}</span>}
            {(row.method || row.path) && <code>{row.method} {row.path}</code>}
            {row.status != null && <span className="text-muted">{t('Recorded status', '记录状态码')} {row.status}</span>}
            <strong className="font-medium">{labels[row.outcome]}</strong>
            {row.reason && reasons.has(row.reason) && <span className="text-muted">{reasons.get(row.reason)}</span>}
            {(row.fromState != null || row.toState != null) && <span className="text-muted">
              {t('State IDs', '状态编号')} {row.fromState ?? '—'} → {row.toState ?? '—'}
            </span>}
          </li>)}
        </ol>
      </div>
    </details>}
    {(item.finalState || showViews) && <div className="flex flex-wrap gap-x-4 text-muted">
      {item.finalState && <span id={prefix + '-final-state'}>{t('Final state', '最终状态')} {item.finalState}</span>}
      {showViews && <span id={prefix + '-observations'}>{t('Page views', '查看页面次数')} {item.observations}</span>}
    </div>}
  </section>;
}
