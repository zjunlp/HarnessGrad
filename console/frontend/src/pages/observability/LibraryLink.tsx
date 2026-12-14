import { useI18n } from '../../core/preferences';

export type Versioning = { status: 'saved'; library: string; version: string } | { status: 'unavailable' };

export function LibraryLink({ result }: { result?: Versioning }) {
  const { t } = useI18n();
  if (!result) return null;
  if (result.status !== 'saved') return <span role="status" className="text-sm text-muted">
    {t('The run was saved, but the library could not be updated.', '实验记录已保留，版本库同步失败。')}
  </span>;
  return <a className="btn justify-self-start" href={'/#/version?' + new URLSearchParams({ library: result.library, node: result.version })}>
    {t('View version tree', '查看版本树')}
  </a>;
}
