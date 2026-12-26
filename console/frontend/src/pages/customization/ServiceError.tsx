import { useI18n } from '../../core/preferences';
import { serviceUnavailable } from './service';

export default function ServiceError({ error, message, retry }: {
  error: Error | null; message: string; retry: () => void;
}) {
  const { t } = useI18n();
  return <div role="alert" className="error flex flex-wrap items-center justify-between gap-3 text-sm">
    {serviceUnavailable(error) ? <div className="grid min-w-0 flex-1 gap-1">
      <strong>{t('The Harness customization service is unavailable.', 'Harness 定制服务暂不可用。')}</strong>
      <p>{t('From the repository root, start the service and Console together with Node.js 26.',
        '请在仓库根目录使用 Node.js 26 同时启动定制服务和 Console。')}</p>
      <code className="select-all">node customization/src/main.ts 4460</code>
      <p>{t('If port 4460 is in use, choose a free port. Open the URL printed by the launcher.',
        '如果 4460 已被占用，请换用空闲端口。启动后打开终端输出的网址。')}</p>
    </div> : message}
    <button type="button" className="btn btn--sm" onClick={retry}>{t('Retry', '重试')}</button>
  </div>;
}
