import { useEffect, useMemo, useState } from "react";
import {
  isAppWorkbench,
  parseWorkbenchManifest,
  replacesWorkbench,
  workbenchKey,
  type WorkbenchCatalog,
  type WorkbenchManifest,
} from "../../server/workbench/manifest";

const emptyCatalog: WorkbenchCatalog = { plugins: [], defaultPlugin: null, invalidCount: 0 };
const selectionLimit = 128;
type Selection = Record<string, string>;
const versionOrder = new Intl.Collator("en", { numeric: true });

function compareVersions(left: string, right: string) {
  const [leftCore] = left.split("-", 1);
  const [rightCore] = right.split("-", 1);
  const core = versionOrder.compare(leftCore, rightCore);
  if (core) return core;
  const leftStable = left === leftCore;
  const rightStable = right === rightCore;
  return Number(leftStable) - Number(rightStable) || versionOrder.compare(left, right);
}

export function latestWorkbenchPlugins(plugins: WorkbenchManifest[]) {
  const latest = new Map<string, WorkbenchManifest>();
  for (const plugin of plugins) {
    const previous = latest.get(plugin.id);
    if (!previous || compareVersions(plugin.version, previous.version) > 0)
      latest.set(plugin.id, plugin);
  }
  return [...latest.values()];
}

function readSelections(key: string): Selection {
  try {
    const data = JSON.parse(localStorage.getItem(key) || "{}");
    if (data && typeof data === "object" && !Array.isArray(data))
      return Object.fromEntries(
        Object.entries(data)
          .filter((entry): entry is [string, string] => typeof entry[1] === "string")
          .slice(-selectionLimit),
      );
  } catch {
    // A blocked or reset storage should still allow plugins to be selected.
  }
  return {};
}

export function useWorkbench({
  ephemeral = false,
  enabled,
  open,
  basePath,
  scope,
  launch,
  sending,
}: {
  ephemeral?: boolean;
  enabled: boolean;
  open: boolean;
  basePath: string;
  scope: string;
  launch?: string;
  sending: boolean;
}) {
  const storageKey = `codex-web:workbench-plugins:${basePath}${launch ? `:launch:${launch}` : ""}`;
  const [selections, setSelections] = useState<Selection | null>(null);
  const [remote, setRemote] = useState<WorkbenchCatalog | null>(null);
  const [error, setError] = useState("");
  const [request, setRequest] = useState(0);
  const [frameBinding, setFrameBinding] = useState({ scope, instance: 0, draftScope: "" });
  const [activated, setActivated] = useState("");
  if (frameBinding.scope !== scope) {
    const adoptsDraft =
      sending && frameBinding.scope.startsWith("workspace:") && scope.startsWith("thread:");
    setFrameBinding({
      scope,
      instance: frameBinding.instance + (adoptsDraft ? 0 : 1),
      draftScope: adoptsDraft ? frameBinding.scope : "",
    });
  }
  useEffect(() => {
    if (!enabled) return;
    if (!selections) {
      setSelections(ephemeral ? {} : readSelections(storageKey));
      return;
    }
    try {
      if (!ephemeral) localStorage.setItem(storageKey, JSON.stringify(selections));
    } catch {
      // Keep the selection available for the current page.
    }
  }, [enabled, selections, storageKey, ephemeral]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setError("");
    const timeout = window.setTimeout(() => controller.abort("timeout"), 12_000);
    void fetch(`${basePath === "/" ? "" : basePath}/api/workbench/plugins`, {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("Could not load installed workbenches.");
        const data = await response.json();
        const plugins = data.plugins.map(parseWorkbenchManifest) as WorkbenchCatalog["plugins"];
        if (controller.signal.aborted) return;
        const loaded = {
          plugins,
          defaultPlugin: typeof data.defaultPlugin === "string" ? data.defaultPlugin : null,
          invalidCount: Number(data.invalidCount) || 0,
        };
        setRemote((previous) => {
          if (JSON.stringify(previous) === JSON.stringify(loaded)) return previous;
          // Updating the registry must keep already loaded plugin manifests stable.
          return {
            ...loaded,
            plugins: plugins.map(
              (entry) =>
                previous?.plugins.find((old) => JSON.stringify(old) === JSON.stringify(entry)) ??
                entry,
            ),
          };
        });
      })
      .catch(() => {
        if (!controller.signal.aborted || controller.signal.reason === "timeout")
          setError("Could not load installed workbenches.");
      })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [basePath, open, request]);

  const catalog = remote || emptyCatalog;
  const choices = useMemo(() => latestWorkbenchPlugins(catalog.plugins), [catalog.plugins]);
  const coastal = [...catalog.plugins]
    .reverse()
    .find((candidate) => candidate.id === "coastal-observatory" && isAppWorkbench(candidate));
  const requested = launch
    ? (catalog.plugins.find((candidate) => workbenchKey(candidate) === launch) ??
      choices.find((candidate) => candidate.id === launch))
    : undefined;
  const configured = catalog.plugins.find(
    (candidate) => workbenchKey(candidate) === catalog.defaultPlugin,
  );
  const preferred =
    requested ?? choices.find((candidate) => candidate.id === configured?.id) ?? coastal;
  const saved = selections?.[scope] ?? selections?.[frameBinding.draftScope];
  const legacyCoastal =
    saved === "coastal-observatory@1.0.0" ||
    (!saved && !requested && catalog.defaultPlugin === "coastal-observatory@1.0.0");
  const requestedSelection =
    legacyCoastal && coastal
      ? workbenchKey(coastal)
      : (saved ?? (preferred ? workbenchKey(preferred) : ""));
  const previous = catalog.plugins.find(
    (candidate) => workbenchKey(candidate) === requestedSelection,
  );
  const replacement =
    previous &&
    [...catalog.plugins].reverse().find((candidate) => replacesWorkbench(candidate, previous));
  const plugin = replacement || previous;
  const selection = plugin ? workbenchKey(plugin) : requestedSelection;
  const frameId = plugin ? `${frameBinding.instance}:${workbenchKey(plugin)}` : "";
  const frameActive = Boolean(frameId && (open || activated === frameId));
  if (open && frameId !== activated) setActivated(frameId);
  const save = (target: string, value: string) =>
    setSelections((current) => {
      if (!current || current[target] === value) return current;
      const entries = Object.entries(current).filter(([key]) => key !== target);
      return Object.fromEntries([...entries.slice(1 - selectionLimit), [target, value]]);
    });
  useEffect(() => {
    if (
      open &&
      selections &&
      plugin &&
      scope.startsWith("thread:") &&
      (!Object.hasOwn(selections, scope) || replacement || (legacyCoastal && coastal))
    )
      save(scope, workbenchKey(plugin));
  }, [open, plugin, scope, selections, legacyCoastal, coastal]);

  return {
    catalog,
    choices,
    plugin,
    frameActive,
    frameId,
    coastal: isAppWorkbench(coastal) ? coastal : undefined,
    selection,
    loading: !remote && !error,
    error,
    select: (value: string) => save(scope, value),
    refresh: () => setRequest((current) => current + 1),
    transfer: (threadId: string) => {
      if (selections && Object.hasOwn(selections, scope))
        save(`thread:${threadId}`, selections[scope]);
    },
  };
}
