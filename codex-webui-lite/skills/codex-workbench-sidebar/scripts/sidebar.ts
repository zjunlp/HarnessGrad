import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { installWorkbench } from "../../../server/workbench/catalog.ts";
import { isAppWorkbench, parseWorkbenchManifest } from "../../../server/workbench/manifest.ts";
import { runWorkbenchQa } from "./qa.ts";

const assets = fileURLToPath(new URL("../assets/", import.meta.url));

async function verify(directory: string) {
  const registry = await fs.mkdtemp(path.join(os.tmpdir(), "codex-sidebar-"));
  try {
    const key = await installWorkbench(directory, registry, false);
    console.log(`Verified ${key} in a temporary WebUI registry.`);
  } finally {
    await fs.rm(registry, { recursive: true, force: true });
  }
}

async function bundle(directory: string) {
  await build({ configFile: false, root: directory, base: "./" });
  await verify(directory);
}

async function generate(spec: string, source: string, output: string) {
  const authored = JSON.parse(await fs.readFile(spec, "utf8"));
  const permissions = new Set(authored.permissions ?? []);
  if (authored.results || authored.artifacts) permissions.add("agent-results:subscribe");
  if (authored.reads) permissions.add("data:read");
  if (authored.tools) permissions.add("agent-tools:expose");
  const manifest = parseWorkbenchManifest({
    ...authored,
    format: "domain-workbench.v1",
    hostBridgeVersion: 1,
    entry: "dist/index.html",
    permissions: [...permissions],
    ...(authored.tools?.some((tool: { access: string }) => tool.access === "confirm") && {
      followsSessionApproval: true,
    }),
  });
  if (!isAppWorkbench(manifest)) throw new Error("Expected a domain-workbench.v1 manifest.");
  if (!(await fs.stat(path.join(source, "domain.mjs"))).isFile())
    throw new Error("The source directory must contain domain.mjs.");

  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.mkdir(output);
  await fs.cp(source, path.join(output, "src", "domain"), {
    recursive: true,
    filter: async (file) => {
      if (/^(?:\.git|\.env(?:\..*)?|node_modules|dist)$/.test(path.basename(file))) return false;
      if ((await fs.lstat(file)).isSymbolicLink())
        throw new Error(`Use regular source files in ${source}.`);
      return true;
    },
  });
  await Promise.all([
    fs.writeFile(path.join(output, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`),
    fs.copyFile(path.join(assets, "index.html"), path.join(output, "index.html")),
    fs.copyFile(path.join(assets, "main.mjs"), path.join(output, "src", "main.mjs")),
    fs.copyFile(path.join(assets, "host.mjs"), path.join(output, "src", "host.mjs")),
  ]);
  await bundle(output);
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === "generate" && args.length === 3) {
    await generate(args[0], args[1], path.resolve(args[2]));
  } else if (command === "build" && args.length === 1) {
    await bundle(path.resolve(args[0]));
  } else if (command === "verify" && args.length === 1) {
    await verify(path.resolve(args[0]));
  } else if (command === "qa" && args.length >= 1) {
    let packageArg = "";
    let outDir: string | undefined;
    let strict = false;
    let browserPath: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const token = args[i];
      if (token === "--out" && args[i + 1]) {
        outDir = args[++i];
      } else if (token === "--browser" && args[i + 1]) {
        browserPath = args[++i];
      } else if (token === "--strict") {
        strict = true;
      } else if (!token.startsWith("-") && !packageArg) {
        packageArg = token;
      } else {
        throw new Error(`Unknown qa argument: ${token}`);
      }
    }
    if (!packageArg) {
      throw new Error("Usage: sidebar.ts qa PACKAGE_DIR [--out DIR] [--strict] [--browser PATH]");
    }
    const report = await runWorkbenchQa(path.resolve(packageArg), { outDir, strict, browserPath });
    console.log(JSON.stringify(report, null, 2));
    if (report.status === "fail" || (strict && report.status === "warn")) {
      process.exitCode = 1;
    }
  } else {
    throw new Error(
      "Usage: sidebar.ts generate SPEC SOURCE_DIR OUTPUT_DIR | build PACKAGE_DIR | verify PACKAGE_DIR | qa PACKAGE_DIR [--out DIR] [--strict]",
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
