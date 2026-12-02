"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { readCsv, reduce, summary, chart } = require("./analysis.js");
const source = fs.readFileSync(path.join(__dirname, "frames.csv"), "utf8");
const frames = readCsv(source);
const out = path.resolve(process.argv[2] || path.join(__dirname, "examples"));
const excluded = process.argv.slice(3);
const result = reduce(frames, excluded);
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "summary.csv"), summary(result));
fs.writeFileSync(path.join(out, "lightcurve.svg"), chart(result) + "\n");
fs.writeFileSync(path.join(out, "review.json"), JSON.stringify({ input: "frames.csv", excluded }, null, 2) + "\n");
if (out === path.join(__dirname, "examples") && !excluded.length) {
    // file:// blocks local fetches. Embed the same input for the offline workbench.
    fs.writeFileSync(path.join(__dirname, "input.js"), "const INPUT_CSV = " + JSON.stringify(source) + ";\n");
}
