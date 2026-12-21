import fs from "node:fs";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  plugins: [
    {
      name: "novnc-notices",
      generateBundle() {
        for (const name of ["LICENSE.txt", "AUTHORS"]) {
          this.emitFile({
            type: "asset",
            fileName: `licenses/noVNC-${name.endsWith(".txt") ? name : name + ".txt"}`,
            source: fs.readFileSync(
              new URL(`./node_modules/@novnc/novnc/${name}`, import.meta.url),
            ),
          });
        }
      },
    },
  ],
});
