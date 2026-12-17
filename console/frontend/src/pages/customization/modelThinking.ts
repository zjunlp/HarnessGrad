import type { Harness, Run, Status } from '../../../../../customization/contract';
import { thinkingLevels, type ThinkingLevel } from '../../../../../customization/src/thinking.ts';
import { actorWires, availableWires, harnessName, type ActorWire } from './answerHarness.ts';

type Translate = (en: string, zh: string) => string;

export function thinkingLabel(level: ThinkingLevel, t: Translate) {
  const labels: Record<ThinkingLevel, string> = {
    default: t('Default', '默认'), off: t('Off', '关闭'), on: t('On', '开启'),
    minimal: t('Minimal', '最低'), low: t('Low', '低'), medium: t('Medium', '中'),
    high: t('High', '高'), xhigh: t('Extra high', '极高'), max: t('Maximum', '最高'),
  };
  return Object.hasOwn(labels, level) ? labels[level] : t('Unknown', '未知');
}

// A component comparison keeps the original protocol even if the default changed.
export function thinkingIssue(status: Status, harness: Harness, t: Translate, replay?: Run, choice?: ActorWire) {
  if (replay && !replay.actorWireApi && actorWires(harness).length > 1)
    return t('The original answer protocol was not recorded. Start a new run before comparing components.',
      '原运行未记录答题协议，请先新建运行再对照组件。');
  const wires = availableWires(status.harnesses, harness);
  const wire = replay?.actorWireApi ?? choice ?? wires[0];
  if (!wires.includes(wire)) return t('The saved answer protocol is unavailable for this harness.',
    '这个底座已不支持原运行的答题协议。');
  const level = status.actorThinkingLevel;
  if (level && !thinkingLevels(status.actor, wire).includes(level)) {
    const name = harnessName(harness);
    return t(`The answer model cannot use this thinking level with ${name}. Change the harness or model settings.`,
      `当前答题模型在 ${name} 上不支持此思考强度，请更换底座或调整模型设置。`);
  }
  if (!replay) return;
  for (const field of ['plannerThinkingLevel', 'actorThinkingLevel'] as const) {
    if (status[field] === replay[field]) continue;
    if (!replay[field]) return t('The original thinking level was not recorded. Start a new run before comparing components.',
      '原运行未记录思考强度，请先新建运行再对照组件。');
    const value = thinkingLabel(replay[field], t);
    return field === 'plannerThinkingLevel'
      ? t(`Restore the customization model’s thinking level to ${value}.`, `请将定制模型的思考强度恢复为「${value}」。`)
      : t(`Restore the answer model’s thinking level to ${value}.`, `请将答题模型的思考强度恢复为「${value}」。`);
  }
}
