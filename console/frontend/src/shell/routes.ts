export type Mode = 'harness' | 'build'
export type Label = readonly [en: string, zh: string]

export interface NavItem {
  label: Label
  href: string
}
interface NavSection {
  title: Label
  items: readonly NavItem[]
}

export const modes: Record<Mode, { label: Label; href: string; sections: readonly NavSection[] }> = {
  harness: {
    label: ['Run experiments', '运行实验'],
    href: '/#/runs',
    sections: [
      { title: ['Observe', '观察'], items: [
        { label: ['Runs', '实验'], href: '/#/runs' },
        { label: ['Evidence export', '证据导出'], href: '/evidence.html' },
        { label: ['Trace', '轨迹'], href: '/#/trace' },
        { label: ['Version', '版本'], href: '/#/version' },
      ] },
      { title: ['Act', '动手'], items: [
        { label: ['Edit', '编辑'], href: '/harness.html' },
        { label: ['Launch', '启动'], href: '/launch.html' },
        { label: ['Evaluate', '评测'], href: '/submit.html' },
      ] },
    ],
  },
  build: {
    label: ['Customize a harness', '定制 Harness'],
    href: '/domain.html',
    sections: [
      { title: ['Act', '动手'], items: [
        { label: ['Domain workflow', '领域定制流程'], href: '/domain.html' },
        { label: ['Edit a harness', '编辑 Harness'], href: '/harness.html?mode=build' },
      ] },
      { title: ['Test-time evolving', '测试时演化'], items: [
        { label: ['Personal workspace', '个人工作台'], href: '/evolve.html' },
      ] },
    ],
  },
}

export const modeOptions = ['harness', 'build'] as const
export const commands = modeOptions.flatMap(mode => modes[mode].sections.flatMap(section => section.items))

export function currentMode(url: URL): Mode {
  if (url.pathname === '/domain.html' || url.pathname === '/evolve.html') return 'build'
  return url.pathname === '/harness.html' && url.searchParams.get('mode') === 'build' ? 'build' : 'harness'
}

export function activeHref(url: URL): string {
  const { pathname, hash } = url
  if (pathname === '/' || pathname === '/index.html') {
    const route = hash.replace(/^#\/?/, '').split('?')[0]
    if (route === 'trace') return '/#/trace'
    if (/^(version|harness)(\/|$)/.test(route)) return '/#/version'
    return '/#/runs'
  }
  if (pathname === '/trace.html') return '/#/trace'
  return pathname === '/harness.html' && currentMode(url) === 'build' ? pathname + '?mode=build' : pathname
}
