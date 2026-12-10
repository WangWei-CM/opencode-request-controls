import { afterAll, beforeAll, expect, test } from "bun:test"
import { Media, Message } from "@opencode/ai/effect"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { build } from "esbuild"
import { copyFile, mkdtemp, mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { defaultSessionState, type Document } from "../src/schema"

let directory: string
let imports = 0
beforeAll(async () => {
  const cache = path.join(process.cwd(), "node_modules", ".cache")
  await mkdir(cache, { recursive: true })
  directory = await mkdtemp(path.join(cache, "request-controls-media-"))
  const outfile = path.join(directory, "context.mjs")
  // Match the installed server bundle: AI constructors are private to the plugin;
  // the host supplies only Effect and the plugin SDK as shared runtime modules.
  await build({ entryPoints: ["src/context.ts"], outfile, bundle: true, platform: "node", format: "esm",
    external: ["@opencode/plugin", "@opencode/plugin/*", "effect", "effect/*"] })
})
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }) })

async function coldContext(): Promise<typeof import("../src/context")> {
  // Use a distinct file for every case so neither constructor caches nor the
  // module loader can warm the metadata-only path from an earlier case.
  const outfile = path.join(directory, `context-${++imports}.mjs`)
  await copyFile(path.join(directory, "context.mjs"), outfile)
  return import(pathToFileURL(outfile).href)
}

async function restoreBoundary(mode: string) {
  const bundled = await coldContext()
  const assets = [
    Media.bytes(new Uint8Array([1, 2, 255]), "image/png", { info: { width: 1, height: 1 } }),
    Media.base64("AQID", "image/jpeg", { providerMetadata: { test: { detail: "high" } } }),
    Media.url("https://example.com/image.png", { mediaType: "image/png", expiresAt: 12345 }),
    Media.ref("test", "file-image", "image/png"),
  ]
  const metadata = { source: "desktop", edited: true }
  const messages = [
    { ...Message.make({ id: "msg_image", role: "user", content: assets.map((asset) =>
      Message.media(asset, { filename: "attachment.png", cache: { type: "ephemeral" } })) }), metadata },
    Message.make({ id: "msg_image_reply", role: "assistant", content: Message.media(assets[0]) }),
  ]
  const document: Document = { version: 1, system: [], messages: JSON.parse(JSON.stringify(messages)), tools: {}, options: {} }
  // A fork/compaction can leave only a text user message in the native window.
  // Restoring media must still use the host's runtime, including for edited refs.
  const native = mode === "text window" ? Message.user("native text") : {
    ...Message.user(mode === "media with metadata" ? Message.media(assets[0]) : "native text"), metadata,
  }
  const event = { messages: [native], system: [], tools: {}, options: {} } as unknown as SessionContext
  bundled.applyBaseline(event, { ...structuredClone(defaultSessionState), baseline: {
    captureID: "msg_saved", document, originalMessageIDs: [],
  } }, [])
  expect(bundled.documentFromContext(event).messages).toEqual(document.messages)
  expect(event.messages[0]?.metadata).toEqual(metadata)
  for (const message of event.messages) {
    const { metadata: _metadata, ...input } = message
    expect(() => Message.make(input as Message.Input)).not.toThrow()
    for (const part of message.content) if (part.type === "media") expect(part.media).toBeInstanceOf(Media.Asset)
  }
}

test.each(["text window", "media with metadata"])(
  "installed bundle restores edited media across the host boundary: %s", restoreBoundary,
)
// Expected failure records the unsupported cold path, with its own module import.
// 2.4.2 exports no host media codec, and spread text carries no live host class.
test.failing("installed bundle restores edited media across the host boundary: text with metadata", () =>
  restoreBoundary("text with metadata"))

test.each(["text hook", "media hook", "text capture"])("retains a public host bridge before an edit: %s", async (mode) => {
  const bundled = await coldContext()
  const metadata = { source: "desktop", edited: true }
  const native = mode === "media hook"
    ? { ...Message.user(Message.media(Media.bytes(new Uint8Array([4]), "image/png"))), metadata }
    : Message.user("text before edit")
  const first = { messages: [native], system: [], tools: {}, options: {} } as unknown as SessionContext
  if (mode === "text capture") bundled.documentFromContext(first)
  else bundled.applyBaseline(first, structuredClone(defaultSessionState), [])
  const document: Document = { version: 1, system: [], tools: {}, options: {}, messages: JSON.parse(JSON.stringify([
    { ...Message.user(Message.media(Media.ref("test", "edited-ref", "image/png", {
      info: { width: 2, height: 3 }, providerMetadata: { test: { detail: "high" } },
    }))), metadata },
  ])) }
  const state = { ...structuredClone(defaultSessionState), baseline: {
    captureID: "msg_saved", document, originalMessageIDs: [],
  } }
  for (let attempt = 0; attempt < 2; attempt++) {
    const event = { messages: [{ ...Message.user("text after edit"), metadata }], system: [], tools: {}, options: {} } as unknown as SessionContext
    bundled.applyBaseline(event, state, [])
    expect(bundled.documentFromContext(event).messages).toEqual(document.messages)
    const restored = event.messages[0]!.content[0]!
    expect(restored.type).toBe("media")
    if (restored.type === "media") expect(restored.media).toBeInstanceOf(Media.Asset)
    expect(() => Message.make(event.messages[0]!)).not.toThrow()
  }
})
