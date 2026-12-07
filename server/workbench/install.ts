import { config } from "../config.js";
import { installWorkbench } from "./catalog.js";

const args = process.argv.slice(2);
const sources = args.filter((arg) => !arg.startsWith("-"));
const flags = args.filter((arg) => arg.startsWith("-"));
if (sources.length !== 1 || flags.some((flag) => flag !== "--set-default") || flags.length > 1) {
  console.error(
    "Usage: npm run workbench:install -- <workbench.json | package-directory> [--set-default]",
  );
  process.exitCode = 1;
} else {
  try {
    const installed = await installWorkbench(sources[0], config.workbenchDirectory, !!flags.length);
    console.log(`Installed ${installed} in ${config.workbenchDirectory}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
