import { fileURLToPath } from "node:url"
import path from "node:path"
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
        if (source === "./metrics" && importer?.replaceAll("\\", "/").endsWith("/fixture/main.tsx") && process.env.OPENCODE_TEST_METRICS)
          return path.resolve(process.env.OPENCODE_TEST_METRICS, "src/annotations.tsx").replaceAll("\\", "/")
      },
    },
    solid(),
  ],
  optimizeDeps: { exclude: ["@opencode/plugin"] },
  resolve: { dedupe: ["solid-js"] },
  server: { host: "127.0.0.1", port: 0 },
})
