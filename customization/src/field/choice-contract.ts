export const reuseActions = ['trial', 'use', 'avoid'] as const
export const replacementActions = ['replace', 'retain', 'split'] as const
export type FieldAction = typeof reuseActions[number] | typeof replacementActions[number] | 'defer'

export const actionSchema = {
  type: 'string',
  enum: [...reuseActions, ...replacementActions, 'defer'],
  description: '可选。reuse 可用 trial 有限试用、use 按条件使用、avoid 暂不用。' +
    'replacement 可用 replace 换版、retain 保留起始版、split 按条件分用。暂缓判断可填 defer。不同意见并列保留。',
}
