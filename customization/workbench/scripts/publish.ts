import { publishSidebar } from "../server/workbench/publish.js";

const [source, sha, ...rest] = process.argv.slice(2);
if (!source || rest.length)
  throw new Error("Usage: npm run sidebar:publish -- PACKAGE_DIR [ARCHIVE_SHA256]");
console.log(JSON.stringify(await publishSidebar(source, sha)));
