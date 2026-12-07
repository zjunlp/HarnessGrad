import type { ShellIconName } from './ShellIcon'

export type Label = readonly [en: string, zh: string]

export interface NavItem {
  label: Label
  href: string
  icon: ShellIconName
}
interface NavSection {
  title?: Label
  items: readonly NavItem[]
}

export const navSections: readonly NavSection[] = [
  {
    title: ['Experiments & evaluation', '实验与评测'],
    items: [
      { label: ['Runs', '实验'], href: '/#/runs', icon: 'runs' },
      { label: ['Launch experiment', '启动实验'], href: '/launch.html', icon: 'launch' },
      { label: ['Trace', '轨迹'], href: '/#/trace', icon: 'trace' },
      { label: ['Version', '版本'], href: '/#/version', icon: 'version' },
      { label: ['Evaluate', '评测'], href: '/submit.html', icon: 'evaluate' },
      { label: ['Evidence export', '证据导出'], href: '/evidence.html', icon: 'evidence' },
    ],
  },
  {
    title: ['Customize Harness', '定制 Harness'],
    items: [
      { label: ['Domain workflow', '领域定制'], href: '/domain.html', icon: 'domain' },
      { label: ['Plugin library', '插件库'], href: '/plugins.html', icon: 'plugins' },
    ],
  },
  {
    items: [
      { label: ['Edit Harness', '编辑 Harness'], href: '/harness.html', icon: 'editor' },
      { label: ['Personal workspace', '个人工作台'], href: '/evolve.html', icon: 'personal' },
    ],
  },
]

export function activeHref(url: URL): string {
  const { pathname, hash } = url
  if (pathname === '/' || pathname === '/index.html') {
    const route = hash.replace(/^#\/?/, '').split('?')[0]
    if (route === 'trace') return '/#/trace'
    if (/^(version|harness)(\/|$)/.test(route)) return '/#/version'
    return '/#/runs'
  }
  if (pathname === '/trace.html') return '/#/trace'
  return pathname
}
