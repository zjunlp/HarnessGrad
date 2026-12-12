export type WorkbenchToolResult = { server: string; tool: string; data: unknown };
export type WorkbenchToolSource = { server: string; tool: string };

export type AppWorkbench = {
  format: "domain-workbench.v1";
  id: string;
  version: string;
  title: string;
  entry: string;
  hostBridgeVersion: 1;
  permissions: AppPermission[];
  results?: WorkbenchToolSource[];
  artifacts?: string[];
  reads?: string[];
  tools?: WorkbenchTool[];
  toolInstructions?: string;
  followsSessionApproval?: true;
  replacesVersions?: string[];
};
export type WorkbenchTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  access: "read" | "confirm";
};
export type AppPermission =
  | "context:read"
  | "draft:insert"
  | "agent-results:subscribe"
  | "data:read"
  | "agent-tools:expose"
  | "runtime:blender";
export type WorkbenchManifest = AppWorkbench;

export function isAppWorkbench(value: WorkbenchManifest | undefined): value is AppWorkbench {
  return value !== undefined && value.format === "domain-workbench.v1";
}

export type WorkbenchCatalog = {
  plugins: WorkbenchManifest[];
  defaultPlugin: string | null;
  invalidCount: number;
};

export const workbenchKey = ({ id, version }: Pick<WorkbenchManifest, "id" | "version">) =>
  `${id}@${version}`;

export function replacesWorkbench(candidate: WorkbenchManifest, previous: WorkbenchManifest) {
  if (
    candidate.id !== previous.id ||
    !candidate.replacesVersions?.includes(previous.version) ||
    candidate.permissions.length !== previous.permissions.length ||
    !candidate.permissions.every((permission) => previous.permissions.includes(permission))
  )
    return false;
  const contract = (plugin: AppWorkbench) =>
    plugin.tools?.map(({ name, access, inputSchema }) => ({ name, access, inputSchema }));
  return JSON.stringify(contract(candidate)) === JSON.stringify(contract(previous));
}

type Fields = Record<string, unknown>;
const identifier = /^[a-z0-9][a-z0-9-]*$/;
const versionNumber = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;

function fail(path: string, reason: string): never {
  throw new Error(`${path}: ${reason}`);
}

function object(value: unknown, path: string, allowed: string[]): Fields {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    fail(path, "expected an object");
  const fields = value as Fields;
  for (const key of Object.keys(fields))
    if (!allowed.includes(key)) fail(`${path}.${key}`, "unsupported field");
  return fields;
}

function string(value: unknown, path: string, limit: number, pattern?: RegExp): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > limit ||
    (pattern && !pattern.test(value))
  )
    fail(path, "invalid text field");
  return value;
}

function list<T>(
  value: unknown,
  path: string,
  limit: number,
  parse: (entry: unknown, path: string) => T,
): T[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > limit)
    fail(path, `expected 1–${limit} entries`);
  return value.map((entry, index) => parse(entry, `${path}[${index}]`));
}

function distinct(values: string[], path: string) {
  if (new Set(values).size !== values.length) fail(path, "duplicate identifiers");
}

const bundlePermissions = new Set([
  "context:read",
  "draft:insert",
  "agent-results:subscribe",
  "data:read",
  "agent-tools:expose",
  "runtime:blender",
]);
export const validBundlePath = (name: string) =>
  name.length <= 512 && name.split("/").every((part) => /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(part));
export const validWorkbenchKey = (key: string) => {
  const [id, version, extra] = key.split("@");
  return (
    key.length <= 105 &&
    extra === undefined &&
    !!id &&
    !!version &&
    identifier.test(id) &&
    versionNumber.test(version)
  );
};

function parseAppWorkbench(value: unknown): AppWorkbench {
  const input = object(value, "manifest", [
    "format",
    "id",
    "version",
    "title",
    "entry",
    "hostBridgeVersion",
    "permissions",
    "results",
    "artifacts",
    "reads",
    "tools",
    "toolInstructions",
    "followsSessionApproval",
    "replacesVersions",
  ]);
  const id = string(input.id, "manifest.id", 64, identifier);
  const version = string(input.version, "manifest.version", 40, versionNumber);
  const title = string(input.title, "manifest.title", 80);
  const entry = string(input.entry, "manifest.entry", 512);
  if (!entry.startsWith("dist/") || !validBundlePath(entry) || !entry.endsWith(".html"))
    fail("manifest.entry", "expected an HTML path under dist");
  if (input.hostBridgeVersion !== 1) fail("manifest.hostBridgeVersion", "expected version 1");
  const permissions =
    Array.isArray(input.permissions) && !input.permissions.length
      ? []
      : list(
          input.permissions,
          "manifest.permissions",
          bundlePermissions.size,
          (permission, name) => {
            if (typeof permission !== "string" || !bundlePermissions.has(permission))
              fail(name, "unsupported permission");
            return permission as AppPermission;
          },
        );
  distinct(permissions, "manifest.permissions");
  if (permissions.includes("runtime:blender") && id !== "blender")
    fail("manifest.permissions", "the Blender runtime requires the Blender workbench");
  const result: AppWorkbench = {
    format: "domain-workbench.v1",
    id,
    version,
    title,
    entry,
    hostBridgeVersion: 1,
    permissions,
  };
  if (input.results !== undefined) {
    if (!permissions.includes("agent-results:subscribe"))
      fail("manifest.results", "missing agent-results:subscribe permission");
    result.results = list(input.results, "manifest.results", 32, (value, name) => {
      const source = object(value, name, ["server", "tool"]);
      return {
        server: string(source.server, `${name}.server`, 120),
        tool: string(source.tool, `${name}.tool`, 120),
      };
    });
  }
  if (input.artifacts !== undefined) {
    if (!permissions.includes("agent-results:subscribe"))
      fail("manifest.artifacts", "missing agent-results:subscribe permission");
    result.artifacts = list(input.artifacts, "manifest.artifacts", 16, (value, name) =>
      string(value, name, 64, identifier),
    );
    distinct(result.artifacts, "manifest.artifacts");
  }
  if (input.reads !== undefined) {
    if (!permissions.includes("data:read")) fail("manifest.reads", "missing data:read permission");
    result.reads = list(input.reads, "manifest.reads", 20, (value, name) =>
      string(value, name, 100, /^[a-z0-9][a-z0-9.-]*$/),
    );
    distinct(result.reads, "manifest.reads");
  }
  if (input.tools !== undefined) {
    if (!permissions.includes("agent-tools:expose"))
      fail("manifest.tools", "missing agent-tools:expose permission");
    result.tools = list(input.tools, "manifest.tools", 12, (value, name) => {
      const tool = object(value, name, ["name", "description", "inputSchema", "access"]);
      const schema = tool.inputSchema as Fields | undefined;
      if (!schema || schema.type !== "object" || JSON.stringify(schema).length > 6000)
        fail(`${name}.inputSchema`, "expected a JSON Schema for an object");
      if (tool.access !== "read" && tool.access !== "confirm")
        fail(`${name}.access`, "expected read or confirm");
      return {
        name: string(tool.name, `${name}.name`, 64, /^[a-z][a-z0-9_]*$/),
        description: string(tool.description, `${name}.description`, 1200),
        inputSchema: schema,
        access: tool.access,
      };
    });
    distinct(
      result.tools.map(({ name }) => name),
      "manifest.tools",
    );
  }
  if (input.toolInstructions !== undefined) {
    if (!result.tools) fail("manifest.toolInstructions", "missing tools");
    result.toolInstructions = string(input.toolInstructions, "manifest.toolInstructions", 6000);
  }
  if (input.followsSessionApproval !== undefined) {
    if (
      input.followsSessionApproval !== true ||
      !result.tools?.some(({ access }) => access === "confirm")
    )
      fail("manifest.followsSessionApproval", "requires mutating tools and a value of true");
    result.followsSessionApproval = true;
  }
  if (input.replacesVersions !== undefined) {
    result.replacesVersions = list(
      input.replacesVersions,
      "manifest.replacesVersions",
      20,
      (value, name) => string(value, name, 40, versionNumber),
    );
    distinct(result.replacesVersions, "manifest.replacesVersions");
    if (result.replacesVersions.includes(version))
      fail("manifest.replacesVersions", "cannot replace its own version");
  }
  return result;
}

export function parseWorkbenchManifest(value: unknown): WorkbenchManifest {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    fail("manifest", "expected an object");
  if ((value as Fields).format !== "domain-workbench.v1")
    fail("manifest.format", 'expected "domain-workbench.v1"');
  return parseAppWorkbench(value);
}
