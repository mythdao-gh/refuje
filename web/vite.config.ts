import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

const root = fileURLToPath(new URL(".", import.meta.url));

// m3-svelte's styles.css exports use a `style` condition Vite does not match on
// bare specifiers — alias the package files directly (wallitify's pattern).
const m3Etc = resolve(root, "../node_modules/m3-svelte/package/etc");

export default defineConfig({
  root,
  plugins: [svelte()],
  resolve: {
    alias: {
      "m3-svelte-styles": resolve(m3Etc, "styles.css"),
      "m3-svelte-recommended-styles": resolve(m3Etc, "recommended-styles.css"),
    },
  },
  build: {
    outDir: resolve(root, "../dist/web"),
    emptyOutDir: true,
  },
});
