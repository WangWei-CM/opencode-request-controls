// Fixture-only adapter: keep the real public SDK, replacing only the host context lookup.
// Vite resolves this file's own SDK import normally; production never imports this file.
export * from "@opencode/plugin/gui"
import { usePlugin as sdkUsePlugin, type Context } from "@opencode/plugin/gui"

let context: Context
export function installContext(value: Context) { context = value }
export const usePlugin: typeof sdkUsePlugin = () => context as never
