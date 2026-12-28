import type { Answer } from '../contract.ts'

// Keep only the categories and counts. Discarded paths may be private.
export function omissionSummary(
  omitted: Answer['artifactOmissions'], t: (en: string, zh: string) => string = (_, zh) => zh,
) {
  if (!omitted) return ''
  const labels = {
    path: t('Excluded path', '路径不在收取范围'),
    type: t('Unsupported file type', '文件类型不支持'),
    read: t('Read failure', '读取失败'),
    size: t('Size limit', '超过收取容量'),
    private: t('Protected content', '含受保护内容'),
  }
  return (Object.keys(labels) as (keyof typeof labels)[]).flatMap(key => {
    const count = omitted[key]
    return count && Number.isSafeInteger(count) && count > 0 ? [labels[key] + ' ' + count] : []
  }).join(t(', ', '、'))
}
