import { labelMethod } from '../experiments/launch';
import type { Translate } from './model';

export interface VersionLabel {
  label: string;
  number?: string;
  display_name?: string;
  display_label?: string;
  generated?: 'initial' | 'method' | null;
  method_id?: string | null;
}

// Older receipts only have the English display name. Use the method ID when
// available so a custom method can share a name with a built-in control.
export function methodCaption(name: string, id: string | null | undefined, t: Translate) {
  const method = id ?? name;
  const label = labelMethod(method);
  if (method.startsWith('custom:')) return label;
  switch (label) {
    case 'Raise step cap': return t(label, '提高步数上限');
    case 'LLM Improver': return t(label, '大模型改进');
    case 'No-op': return t(label, '不改动（No-op）');
    case 'echo_base': return t('Reuse base', '沿用初始版本');
  }
  return label === method && method !== 'SICA' ? name : t(label + ' improvement', label + ' 改进');
}

export function versionCaption(v: VersionLabel, t: Translate) {
  const name = v.display_name ?? v.label;
  if (v.generated === 'initial') return name + t(' initial version', ' 初始版本');
  if (v.generated === 'method') return methodCaption(name, v.method_id, t);
  return name;
}

export function versionTitle(v: VersionLabel, t: Translate) {
  if (!v.number) return v.display_label ?? v.label;
  return v.number + ' ' + versionCaption(v, t);
}

export function launchVersionTitle(v: VersionLabel & { library: string }, t: Translate) {
  return v.library + ' / ' + versionTitle(v, t);
}
