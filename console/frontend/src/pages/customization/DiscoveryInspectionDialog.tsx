import { useEffect, useRef, useState } from 'react';
import { Drawer } from '../../components/patterns/Drawer';
import { Skeleton } from '../../components/primitives/Feedback';
import Select from '../../components/primitives/Select';
import { confirmDiscard } from '../../core/confirmation';
import { postJson } from '../../core/http';
import { useNavigationGuard } from '../../core/navigation';
import { useI18n } from '../../core/preferences';
import { useResource } from '../../core/resources';
import type { DiscoveryCandidate, DiscoveryInspection } from '../../../../../customization/src/discovery-contract';
import type { RegistryList } from '../../../../../customization/src/registry-contract';
import { AvailabilityBadge, AvailabilityReasons } from './ImportInventoryView';
import { importSummary } from './importInventory';
import { selectedPaths } from './registryInspection';
import RegistryInspectionView from './RegistryInspectionView';
import DiscoverySource from './DiscoverySource';
import { discoveryPath } from './discovery';
import { problem } from './service';

export default function DiscoveryInspectionDialog({ candidate, runId, onClose, onManage }: {
  candidate: DiscoveryCandidate; runId: string; onClose: () => void; onManage: () => void;
}) {
  const { t } = useI18n();
  const preview = useResource<DiscoveryInspection>(discoveryPath + '/inspect', {
    load: (path, signal) => postJson(path, { id: candidate.id }, { signal }),
  });
  const [picked, setPicked] = useState(new Set<string>());
  const [scope, setScope] = useState('private');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<RegistryList>();
  const inspection = preview.data;
  const subdirs = inspection && selectedPaths(inspection, picked);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const leave = t('Stop waiting? The import may still complete. Check your drafts before retrying.',
    '停止等待吗？导入仍可能完成，重试前请先查看草稿。');
  useNavigationGuard(busy ? () => leave : null);

  async function close() {
    if (!busy || await confirmDiscard(leave)) onClose();
  }

  async function save() {
    if (request.current || !inspection?.inspectionId || !subdirs || result) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const params = runId ? '?runId=' + encodeURIComponent(runId) : '';
      setResult(await postJson<RegistryList>(discoveryPath + '/import' + params, {
        inspectionId: inspection.inspectionId, subdirs, scope,
      }, { signal: controller.signal }));
    } catch (reason) {
      setError(problem(reason, t('Import not confirmed. Check the library before retrying.', '导入结果未确认，请先检查插件库再重试。')));
    } finally {
      request.current = null;
      setBusy(false);
    }
  }

  return <Drawer open id="customization-discovery-inspection" labelledBy="customization-discovery-title" onClose={close}
    header={<h2 id="customization-discovery-title">{candidate.name}</h2>} closeLabel={t('Close', '关闭')}>
    <div className="grid min-w-0 gap-3 text-sm [overflow-wrap:anywhere]">
      <p>{candidate.description}</p>
      <DiscoverySource candidate={inspection?.candidate ?? candidate} />
      {preview.error ? <div role="alert" className="error flex flex-wrap items-center justify-between gap-2">
        {problem(preview.error, t('Could not inspect this plugin.', '无法检查该插件。'))}
        <button type="button" className="btn btn--sm" onClick={preview.refresh}>{t('Retry', '重试')}</button>
      </div> : !inspection || preview.refreshing ? <Skeleton label={t('Inspecting components…', '正在检查组件…')} />
        : result ? <>
          <p role="status">{importSummary(result.created ?? [], result.entries, t)}</p>
          {result.entries.filter(entry => result.created?.includes(entry.key)).map(entry => <div key={entry.key} className="grid gap-1">
            <div className="flex flex-wrap items-center gap-2"><strong>{entry.name}</strong>
              <AvailabilityBadge availability={entry.availability} state={entry.state} /></div>
            <AvailabilityReasons availability={entry.availability} />
          </div>)}
          <button type="button" className="btn btn--primary justify-self-start" onClick={onManage}>{t('Manage drafts', '管理草稿')}</button>
        </> : <>
          <RegistryInspectionView inspection={inspection} picked={picked} onPick={setPicked} busy={busy} />
          {!!inspection.inspectionId && <>
            <p className="text-xs text-muted">{t('Drafts require review and publication before customization can use them.',
              '草稿经审核发布后，定制 Agent 才能从插件库选用。')}</p>
            <div className="flex flex-wrap items-center justify-between gap-2">
              {runId ? <Select value={scope} disabled={busy} aria-label={t('Draft destination', '草稿保存位置')}
                options={[{ value: 'private', label: t('Private to this service', '本服务私人目录') },
                  { value: 'project', label: t('Selected project', '所选项目共享目录') }]} onValueChange={setScope} />
                : <span className="text-xs text-muted">{t('Private to this service', '本服务私人目录')}</span>}
              <button type="button" className="btn btn--primary" id="customization-discovery-import" onClick={save} disabled={busy || !subdirs}>
                {busy ? t('Importing…', '正在导入…') : t('Import as drafts', '导入为草稿')}
              </button>
            </div>
          </>}
          {error && <div className="error flex flex-wrap items-center gap-2" role="alert">{error}
            <button className="btn btn--sm" type="button" onClick={() => {
              setError(''); setPicked(new Set()); preview.refresh();
            }}>{t('Inspect again', '重新检查')}</button>
          </div>}
        </>}
    </div>
  </Drawer>;
}
