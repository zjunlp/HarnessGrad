import { useI18n } from '../../core/preferences';
import type { RequirementLink } from '../../../../../customization/contract';

type Source = RequirementLink & { source?: 'goal' | 'reference' };

export function RequirementSource({ item, localId }: { item: Source; localId?: string }) {
  const { t } = useI18n();
  const { requirementId, requirementVersion } = item;
  const reference = item.source === 'reference';
  const authority = reference && item.authorityQuote?.trim() ? item.authorityQuote : undefined;
  const label = item.messageId ? t('Message', '来信') + ' ' + item.messageId : !reference ? t('Goal', '需求') : authority
    ? t('User-designated reference', '用户指定资料')
    : t('Reference, authorization unverified', '参考，未核实授权');
  const identifiers = [
    [t('Requirement ID', '需求编号'), requirementId],
    [t('Revision', '修订'), requirementVersion],
  ];
  return <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted">
    <span className={reference && !authority ? 'text-warn' : undefined}>{localId && localId + ' '}{label}</span>
    {(requirementId || requirementVersion) && <details className="min-w-0">
      <summary className="cursor-pointer text-accent-ink">
        {identifiers.map(([name, value]) => value && <span className="me-3" key={name}>
          {name} <code>{value.slice(0, 12)}</code>
        </span>)}
      </summary>
      {identifiers.map(([name, value]) => value && <p key={name} className="mt-1">
        {name} <code className="break-all">{value}</code>
      </p>)}
    </details>}
    {authority && <blockquote className="basis-full whitespace-pre-wrap border-s-2 border-line ps-2">
      <span className="me-2">{t('User authorization', '用户授权原文')}</span>{authority}
    </blockquote>}
  </div>;
}
