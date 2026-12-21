import { execFileSync } from "node:child_process";
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: "inherit" });
const names = process.argv.slice(2);
for (const name of names.length ? names : ["ocean", "blender", "cadcraft"]) {
  const dir = "workbenches/" + name;
  if (name === "cadcraft") {
    const archive = process.env.CADCRAFT_ARCHIVE;
    run("python3", dir + "/build.py", ...(archive ? ["--archive", archive] : []));
  } else if (name === "ocean" || name === "blender") {
    run("npm", "--prefix", dir, "ci", "--no-audit", "--no-fund");
    run("npm", "--prefix", dir, "run", "build");
  } else throw new Error("Unknown built-in sidebar: " + name);
  run("npm", "run", "sidebar:publish", "--", dir);
}
