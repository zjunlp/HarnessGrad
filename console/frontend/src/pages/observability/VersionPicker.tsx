import { useEffect, useRef, useState } from 'react';
import { scoreText, type RoundPoint, type RunRow, type Translate } from './model';

export const BASE = '__base__';

function familyOf(run: string) {
  return run.replace(/[-_]\d{8}(T\d{4,6})?Z?$/i, '').replace(/[-_]r\d+(-\d+)?$/i, '');
}

interface PickerProps {
  run: string;
  round: number | null;
  rows: RunRow[];
  rounds: RoundPoint[];
  loadingRounds: boolean;
  roundsUnavailable: boolean;
  chooseRun: (id: string) => void;
  chooseRound: (round: number) => void;
  t: Translate;
}

export default function VersionPicker({ run, round, rows, rounds, loadingRounds, roundsUnavailable, chooseRun, chooseRound, t }: PickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [openFamilies, setOpenFamilies] = useState<Record<string, boolean>>({});
  const container = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open) return;
    search.current?.focus();
    function hideOnOutside(event: PointerEvent) {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', hideOnOutside);
    return () => document.removeEventListener('pointerdown', hideOnOutside);
  }, [open]);

  const filtered = query.trim().toLowerCase();
  const selectedRun = rows.find(row => row.id === run);
  const families = new Map<string, RunRow[]>();
  for (const row of rows) {
    if (filtered && ![row.id, row.pretty, row.dataset, row.harness].some(value => value?.toLowerCase().includes(filtered))) continue;
    const family = familyOf(row.id);
    const entries = families.get(family);
    if (entries) entries.push(row);
    else families.set(family, [row]);
  }

  function close() {
    setOpen(false);
    button.current?.focus();
  }

  function selectRun(id: string) {
    if (run && run !== BASE) {
      const previousFamily = familyOf(run);
      setOpenFamilies(previous => Object.hasOwn(previous, previousFamily) ? previous
        : { ...previous, [previousFamily]: true });
    }
    chooseRun(id);
  }

  return <div className="relative" ref={container} onKeyDown={event => {
    if (event.key === 'Escape' && open) { event.stopPropagation(); close(); }
  }}>
    <button id="h-tree-btn" ref={button} type="button" className="btn btn--sm"
      aria-controls="h-picker" aria-expanded={open} onClick={() => setOpen(!open)}>
      {t('Choose run and round', '选实验与轮次')}
    </button>
    <div className="card obs-version-picker" id="h-picker" hidden={!open} role="region"
      aria-label={t('Choose run and round', '选实验与轮次')}>
      <input ref={search} className="input w-full" type="search" value={query} onChange={event => setQuery(event.target.value)}
        aria-label={t('Search runs', '搜索实验')} placeholder={t('Search names, IDs, benchmarks…', '搜索实验名称、ID、评测集…')} />
      <div className="obs-picker-list">
        <button type="button" data-run={BASE} className="obs-picker-run" aria-pressed={run === BASE}
          onClick={() => { selectRun(BASE); close(); }}>
          <span>base_harness/loop</span><span className="field__hint">{t('Read-only', '只读')}</span>
        </button>
        {[...families].sort(([a], [b]) => a.localeCompare(b)).map(([family, members]) => {
          const expanded = !!filtered || (openFamilies[family] ?? members.some(row => row.id === run));
          return <div key={family} className="obs-picker-family">
            <button type="button" className="obs-picker-run" aria-expanded={expanded} data-family={family}
              onClick={() => setOpenFamilies(previous => ({ ...previous, [family]: !expanded }))}>
              <span className="min-w-0 truncate">{family}</span><span className="chip">{members.length}</span>
            </button>
            {expanded && members.map(row => <div key={row.id} className="pl-2">
              <button className="obs-picker-run" type="button" data-run={row.id} aria-pressed={row.id === run}
                title={row.id} onClick={() => selectRun(row.id)}>
                <span className="min-w-0 truncate">{row.pretty || row.id}</span>
                {row.mtime && <small className="field__hint">{row.mtime}</small>}
              </button>
            </div>)}
          </div>;
        })}
        {filtered && !families.size && <p className="field__hint">{t('No runs match this search.', '没有匹配的实验。')}</p>}
      </div>
      <div className="obs-picker-rounds" role="group" aria-label={t('Rounds for the selected run', '所选实验的轮次')}>
        {selectedRun && <span className="obs-picker-scope field__hint truncate" title={selectedRun.id}>{selectedRun.pretty || selectedRun.id}</span>}
        {loadingRounds ? <span className="field__hint" role="status">{t('Loading rounds…', '读取轮次…')}</span>
          : roundsUnavailable ? <span className="field__hint">{t('Rounds unavailable', '轮次暂不可用')}</span>
          : rounds.length > 0 ? rounds.map(point => <button key={point.round} type="button" className="btn btn--sm"
            data-round={point.round} title={scoreText(point.score)} aria-pressed={point.round === round}
            onClick={() => { chooseRound(point.round); close(); }}>r{point.round}</button>)
          : <span className="field__hint">{t('No recorded rounds', '没有已记录的轮次')}</span>}
      </div>
    </div>
  </div>;
}
