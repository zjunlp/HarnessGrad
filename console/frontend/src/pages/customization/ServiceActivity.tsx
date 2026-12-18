import type { ServiceEvidence } from '../../../../../customization/contract';
import type { TrialEvidence } from '../../../../../customization/src/project-contract';
import { useI18n } from '../../core/preferences';

export function ServiceActivity({ service }: { service?: ServiceEvidence | TrialEvidence['service'] }) {
  const { t } = useI18n();
  if (!service) return null;
  const { browser, calls } = service;
  const linked = new Set(browser?.actions.flatMap(step => step.action === 'click' ? [step.call] : []));
  function callResult(number: number) {
    const call = calls[number - 1];
    if (!call) return <span className="text-warn">{t('Call not recorded', '缺少调用记录')}</span>;
    const { method, path, status } = call;
    return <>
      <code className="me-2 break-all">{method} {path}</code>
      <span className={status === 200 ? 'text-muted' : 'text-warn'}>
        {status} {status === 200 ? t('Executed', '已执行') : status === 409 ? t('State conflict', '状态不符') : null}
      </span>
    </>;
  }
  return <section className="mt-3 grid min-w-0 gap-1.5 rounded-lg bg-inset p-2 text-xs">
    <h4 className="flex flex-wrap items-center gap-x-2 font-medium">
      {browser ? t('Browser actions', '浏览器操作') + ' ' + browser.actions.length : t('Local service', '本地交互服务')}
      <span className="font-normal text-muted">{t('Recorded calls', '调用记录')} {calls.length}</span>
    </h4>
    {!!browser?.actions.length && <ol className="grid max-h-56 list-decimal gap-1.5 overflow-auto ps-6">
      {browser.actions.map((step, index) => <li key={index}>
        {step.action === 'observe' ? t('Viewed page', '查看页面') : <>
          {t('Clicked button', '点击按钮')} {step.button} <strong className="font-medium [overflow-wrap:anywhere]">{step.label}</strong>
          <div className="mt-0.5">
            <span className="me-2 text-muted">{t('Call', '调用')} {step.call}</span>{callResult(step.call)}
          </div>
        </>}
      </li>)}
    </ol>}
    {calls.some((_, i) => !linked.has(i + 1)) && <ol className="grid max-h-44 list-decimal gap-1 overflow-auto ps-6">
      {calls.map((_, i) => !linked.has(i + 1) && <li key={i} value={i + 1}>{callResult(i + 1)}</li>)}
    </ol>}
    {service.state !== undefined && <p className="text-muted">{t('Final state', '最终状态')} <code className="break-all">{service.state}</code></p>}
    {browser && 'chromium' in browser && <details className="customization-goal-details min-w-0 text-muted">
      <summary>Chromium {browser.chromium}</summary>
      <p className="mt-1">{t('Driver', '驱动版本')} {browser.driver}</p>
      {!!browser.actions.length && <>
        <p>{t('Page digests by action', '各操作的页面摘要')}</p>
        <ol className="max-h-32 list-decimal overflow-auto ps-6">
          {browser.actions.map(({ pageDigest }, index) => <li key={index}><code className="break-all">{pageDigest}</code></li>)}
        </ol>
      </>}
    </details>}
  </section>;
}
