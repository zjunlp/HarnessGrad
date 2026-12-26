import type { DiscoveryCandidate, DiscoverySettings, Provider } from '../../../../../customization/src/discovery-contract';

export const discoveryPath = '/api/customization/discovery';
export const sourcesPath = discoveryPath + '/settings';
export const sourcesSaved = 'customization-plugin-sources-saved';

// An omitted provider leaves ambiguous slash-separated terms unsent. Never
// expand automatic routing into an explicit list of enabled platforms.
export function searchRequest(query: string, provider: string) {
  return { query: query.trim(), ...(provider && { providers: [provider] }) };
}

export function fromProvider(candidates: DiscoveryCandidate[], provider?: Provider) {
  if (!provider) return candidates;
  return candidates.filter(item => item.listing.provider === provider
    || item.listings.some(listing => listing.provider === provider));
}

export function providerName(provider: Provider, t: (en: string, zh: string) => string) {
  return {
    'skills-sh': 'skills.sh', skillsmp: 'SkillsMP', clawhub: 'ClawHub', skillnet: 'SkillNet',
    mcp: 'MCP Registry', opensauce: 'OpenSauce', github: 'GitHub',
    marketplace: t('Plugin marketplaces', '插件市场'),
  }[provider];
}

export function listingUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {
    // An invalid link must not hide the rest of a listing.
  }
}

export function prepareSources(draft: DiscoverySettings): DiscoverySettings | undefined {
  const marketplaces = [];
  for (const item of draft.marketplaces) {
    const repo = item.repo.trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/, '');
    const ref = item.ref?.trim();
    if (!/^[\w-]+\/[\w.-]+$/.test(repo) || /\/\.+$/.test(repo)) return;
    marketplaces.push({ format: item.format, repo, ...(ref && { ref }) });
  }
  return { enabled: draft.enabled, marketplaces };
}
