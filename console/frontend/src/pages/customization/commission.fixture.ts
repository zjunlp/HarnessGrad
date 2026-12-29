import type { AcceptanceCase, Run } from '../../../../../customization/contract';
import type { Edit } from './customizationInput.ts';

export function editCases(run: Run, cases: AcceptanceCase[]) {
  const groupId = 'cases/原组';
  const parent: Run = {
    ...run,
    materialGroups: [{
      id: groupId, label: 'Cases', purpose: 'development', caseCount: cases.length,
      mandatory: true, allowOutboundSearch: false, allowDistribution: false,
    }],
    developmentCases: cases.map((item, index) => ({ id: item.id ?? 'item-' + index, groupId, case: item })),
  };
  return { parent, clarify: true } satisfies Edit;
}
