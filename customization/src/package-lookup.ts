import { isDeepStrictEqual } from 'node:util'
import type { Run } from '../contract.ts'
import { currentMessages } from './conversation.ts'
import { normalizePackage, validateDependencies } from './import-dependencies.ts'
import { privateContent } from './planner-data.ts'
import type { PackageLookup } from './project-contract.ts'
import { researchSecret } from './research-privacy.ts'
import { wheelHosts } from './wheel-source.ts'

function declaration(purpose: PackageLookup['purpose'], packages: string[]): PackageLookup {
  return { purpose, packages: [...new Set(packages)].sort(), hosts: wheelHosts() }
}

export function lookupQuestion(input: unknown, apiKey: string) {
  const { purpose, packages: names } = (input ?? {}) as Partial<PackageLookup>
  if ((purpose !== 'plugin' && purpose !== 'analysis') || !Array.isArray(names) || !names.length ||
    privateContent(names, apiKey) || researchSecret(names)) return
  let packages: string[]
  try {
    packages = names.map(normalizePackage)
    validateDependencies({ packages, python: [], commands: [], services: [], notes: [], network: false })
  } catch { return }
  const lookup = declaration(purpose, packages)
  if (!lookup.hosts.length) return
  const use = purpose === 'analysis' ? '研究分析' : '答题插件'
  return {
    lookup,
    text: '是否允许本次委托为' + use + '向 ' + lookup.hosts.join('、') + ' 查询并下载以下 Python 包及其间接依赖？' +
      '\n' + lookup.packages.join('、') + '\n只允许这组声明。拒绝后仍可使用本地资源。',
  }
}

// A continued run can read the history but cannot inherit the decision.
export function restrictedLookup(run: Run, purpose: PackageLookup['purpose'], packages: string[]) {
  const scope = declaration(purpose, packages)
  if (!scope.hosts.length || !packages.length)
    return { allowed: false as const, reason: '当前会话不能直接联网查包，请使用本地资源。' }
  const reply = currentMessages(run).findLast(({ originRunId, packageLookup }) =>
    !originRunId && packageLookup?.purpose === purpose && isDeepStrictEqual(packageLookup.packages, scope.packages) &&
    isDeepStrictEqual(packageLookup.hosts, scope.hosts))
  if (reply?.packageLookup?.allowed) return { allowed: true as const }
  return {
    allowed: false as const,
    reason: reply ? '用户未同意本次查包，请使用本地资源或其他方法。'
      : '尚未获准外发这组依赖声明。请使用本地资源或获准的原声明。如确有必要，请主 Agent 用 ask_user 说明原因并附上 packageLookup=' +
        JSON.stringify({ purpose, packages: scope.packages }),
  }
}
