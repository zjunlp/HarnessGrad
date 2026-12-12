import manifest from "../plugin.json";
import { mountWorkbench } from "./host.mjs";
import { createWorkbench } from "./domain/domain.mjs";

document.title = manifest.title;
mountWorkbench(document.querySelector("#workbench"), manifest, createWorkbench);
