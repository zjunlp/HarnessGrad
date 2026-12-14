import type { ShellIconName } from './ShellIcon'

export type Label = readonly [en: string, zh: string]

export interface NavItem {
  label: Label
  href: string
  icon: ShellIconName
}
export interface NavSection {
  title?: Label
  items: readonly NavItem[]
}

export const navSections = (quick: boolean): readonly NavSection[] => [
  {
    title: ['Experiments & evaluation', '实验与评测'],
    items: [
      { label: ['Runs', '实验'], href: '/#/runs', icon: 'runs' },
      { label: ['Launch experiment', '启动实验'], href: '/launch.html', icon: 'launch' },
      { label: ['Trace', '轨迹'], href: '/#/trace', icon: 'trace' },
      { label: ['Version', '版本'], href: '/#/version', icon: 'version' },
      { label: ['Evidence export', '证据导出'], href: '/evidence.html', icon: 'evidence' },
    ],
  },
  {
    title: ['Customize Harness', '定制 Harness'],
    items: [
      quick
        ? { label: ['Quick customization', '快速定制'], href: '/domain.html?preview=1', icon: 'domain' }
        : { label: ['Domain workflow', '领域定制'], href: '/domain.html', icon: 'domain' },
      { label: ['Plugin library', '插件库'], href: quick ? '/plugins.html?preview=1' : '/plugins.html', icon: 'plugins' },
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
  if (pathname === '/submit.html') return '/launch.html'
  return pathname
}
