import { useEffect, useMemo, useState } from 'react';
import type { StartRequest, Status } from '../../../../../customization/contract';
import { postJson } from '../../core/http';
import { useI18n } from '../../core/preferences';
import { problem, runsPath } from './service';

export function useContrastPreview(input: StartRequest | undefined, status?: Status) {
  const { t } = useI18n();
  const parentId = input?.parentId;
  const variant = input?.variant;
  // Only send the component changes. A catalog refresh or a new selection
  // invalidates the old response immediately, even when the IDs still match.
  const body = variant && JSON.stringify({ variant });
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => status && parentId && body
    ? { path: runsPath + '/' + encodeURIComponent(parentId) + '/preview-variant', body }
    : undefined, [status, parentId, body, attempt]);
  const [result, setResult] = useState<{ request: typeof request; components?: string[]; error?: unknown }>();
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const { signal } = controller;
    const check = async () => {
      try {
        const payload = JSON.parse(request.body);
        const data = await postJson<{ components: string[]; versionKind?: string }>(request.path, payload, { signal });
        const bare = payload.variant.bare === true;
        if (!Array.isArray(data?.components) || (data.components.length === 0) !== bare ||
          (data.versionKind === 'bare') !== bare || data.components.some(name => typeof name !== 'string' || !name)) {
          throw new Error();
        }
        if (!signal.aborted) setResult({ request, components: data.components });
      } catch (error) {
        if (!signal.aborted) setResult({ request, error });
      }
    };
    void check();
    return () => controller.abort();
  }, [request]);
  const current = request && result?.request === request ? result : undefined;
  return {
    components: current?.components,
    checking: !!request && !current,
    error: current && !current.components ? problem(current.error, t('Could not verify this combination.', '无法核对当前组件组合。')) : '',
    retry: () => setAttempt(value => value + 1),
  };
}

export function ContrastPreview({ preview }: { preview: ReturnType<typeof useContrastPreview> }) {
  const { t } = useI18n();
  if (preview.error) return <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-bad">
    {preview.error}
    <button className="btn btn--sm" type="button" onClick={preview.retry}>{t('Check again', '重新核对')}</button>
  </div>;
  if (preview.checking) return <p className="text-sm text-muted" role="status">
    {t('Checking component compatibility…', '正在核对组件兼容性…')}
  </p>;
  return preview.components && <p className="text-sm text-muted [overflow-wrap:anywhere]" role="status">
    {t('Resulting combination', '调整后组合')} <code>{preview.components.join(t(', ', '、')) || t('Bare harness candidate', '裸底座候选')}</code>
  </p>;
}
