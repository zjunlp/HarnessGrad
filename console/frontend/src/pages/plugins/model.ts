export interface Plugin {
  ref: string;
  description: string;
  domains: string[];
  categories: string[];
  kinds: string[];
  license: string | null;
  official: boolean;
  local: boolean;
  conflict: boolean;
}

export interface PluginDetailData extends Plugin {
  components: { name: string; kind: string; format: string }[];
  network: boolean;
  external_knowledge: boolean;
  upstream: { repository?: string; commit?: string; path?: string; url?: string } | null;
  source_kind: 'official' | 'git' | 'directory' | 'zip' | null;
  license_files: string[];
  usage?: string;
}

export type PluginView = 'grid' | 'list';
export type PluginTagField = 'kinds' | 'domains' | 'categories';

export const AVAILABILITY = {
  'available-locally': ['Available locally', '本地可用'],
  available: ['Available to download', '可下载'],
  local: ['Local import', '本地导入'],
  conflict: ['Version conflict', '版本冲突'],
} as const;

export type Availability = keyof typeof AVAILABILITY;

export function availability(plugin: Plugin): Availability {
  if (plugin.conflict) return 'conflict';
  if (!plugin.official) return 'local';
  return plugin.local ? 'available-locally' : 'available';
}

export function pluginIdentity(ref: string) {
  const [identity, version = ''] = ref.split('@');
  const separator = identity.indexOf('/');
  return {
    publisher: separator < 0 ? '' : identity.slice(0, separator),
    name: identity.slice(separator + 1),
    version,
  };
}

export function kindLabel(kind: string) {
  return kind === 'mcp' ? 'MCP' : kind.charAt(0).toUpperCase() + kind.slice(1);
}
