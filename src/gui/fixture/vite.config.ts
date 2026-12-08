import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"
import solid from "vite-plugin-solid"

const adapter = fileURLToPath(new URL("./public-sdk.ts", import.meta.url)).replaceAll("\\", "/")

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [
    {
      name: "fixture-public-context",
      enforce: "pre",
      resolveId(source, importer) {
        if (source === "@opencode/plugin/gui" && importer?.replaceAll("\\", "/") !== adapter) return adapter
      },
    },
    solid(),
  ],
  optimizeDeps: { exclude: ["@opencode/plugin"] },
  server: { host: "127.0.0.1", port: 0 },
})
