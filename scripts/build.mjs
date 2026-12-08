import { build } from "esbuild"

await build({
  entryPoints: { server: "src/index.ts", rpc: "src/rpc.ts" },
  outdir: "dist",
  outExtension: { ".js": ".js" },
  entryNames: "[name]",
  bundle: true,
  external: ["@opencode/plugin", "@opencode/plugin/*", "effect", "effect/*"],
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: true,
})
