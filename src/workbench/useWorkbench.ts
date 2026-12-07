import { useEffect, useState } from "react";
import {
  isAppWorkbench,
  parseWorkbenchManifest,
  workbenchKey,
  type WorkbenchCatalog,
} from "../../server/workbench/manifest";

const emptyCatalog: WorkbenchCatalog = { plugins: [], defaultPlugin: null, invalidCount: 0 };
const selectionLimit = 128;
type Selection = Record<string, string>;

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
  open,
  basePath,
  scope,
  launch,
  sending,
}: {
  open: boolean;
  basePath: string;
  scope: string;
  launch?: string;
  sending: boolean;
}) {
  const storageKey = `codex-web:workbench-plugins:${basePath}${launch ? `:launch:${launch}` : ""}`;
  const [selections, setSelections] = useState(() => readSelections(storageKey));
  const [remote, setRemote] = useState<WorkbenchCatalog | null>(null);
  const [error, setError] = useState("");
  const [request, setRequest] = useState(0);
  const [frameBinding, setFrameBinding] = useState({ scope, instance: 0, draftScope: "" });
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
    try {
      localStorage.setItem(storageKey, JSON.stringify(selections));
    } catch {
      // Keep the selection available for the current page.
    }
  }, [selections, storageKey]);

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
        setRemote((previous) =>
          JSON.stringify(previous) === JSON.stringify(loaded) ? previous : loaded,
        );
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
  const coastal = [...catalog.plugins]
    .reverse()
    .find((candidate) => candidate.id === "coastal-observatory" && isAppWorkbench(candidate));
  const requested = launch
    ? [...catalog.plugins]
        .reverse()
        .find((candidate) => workbenchKey(candidate) === launch || candidate.id === launch)
    : undefined;
  const saved = selections[scope] ?? selections[frameBinding.draftScope];
  const legacyCoastal =
    saved === "coastal-observatory@1.0.0" ||
    (!saved && !requested && catalog.defaultPlugin === "coastal-observatory@1.0.0");
  const selection =
    legacyCoastal && coastal
      ? workbenchKey(coastal)
      : (saved ??
        (requested
          ? workbenchKey(requested)
          : (catalog.defaultPlugin ?? (coastal ? workbenchKey(coastal) : ""))));
  const plugin = catalog.plugins.find((candidate) => workbenchKey(candidate) === selection);
  const save = (target: string, value: string) =>
    setSelections((current) => {
      if (current[target] === value) return current;
      const entries = Object.entries(current).filter(([key]) => key !== target);
      return Object.fromEntries([...entries.slice(1 - selectionLimit), [target, value]]);
    });
  useEffect(() => {
    if (
      open &&
      plugin &&
      scope.startsWith("thread:") &&
      (!Object.hasOwn(selections, scope) || (legacyCoastal && coastal))
    )
      save(scope, workbenchKey(plugin));
  }, [open, plugin, scope, selections, legacyCoastal, coastal]);

  return {
    catalog,
    plugin,
    frameInstance: frameBinding.instance,
    coastal: isAppWorkbench(coastal) ? coastal : undefined,
    selection,
    loading: !remote && !error,
    error,
    select: (value: string) => save(scope, value),
    refresh: () => setRequest((current) => current + 1),
    transfer: (threadId: string) => {
      if (Object.hasOwn(selections, scope)) save(`thread:${threadId}`, selections[scope]);
    },
  };
}
