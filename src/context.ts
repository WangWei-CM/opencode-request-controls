import {
  AssistantMessage, JsonSchema, Media, Message, SystemPart, ToolCallPart, ToolEntry, ToolResultPart, UserMessage,
} from "@opencode/ai/effect"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { SessionMessageInfo } from "@opencode/client"
import { Schema } from "effect"
import { Document, Json, type SessionState } from "./schema"

const messageCodec = Schema.toCodecJson(Message)
const decodeMessage = Schema.decodeUnknownSync(messageCodec)
const systemCodec = Schema.toCodecJson(SystemPart)
const decodeSystem = Schema.decodeUnknownSync(systemCodec)
const hookTool = Schema.Struct({ description: Schema.String, input: JsonSchema })
const decodeHookTool = Schema.decodeUnknownSync(hookTool)

/** JSON round-trip also preserves public Media.Asset's documented JSON representation. */
export const json = (value: unknown): Json => Json.parse(JSON.parse(JSON.stringify(value)))

let hostAsset: typeof Media.Asset | undefined
let hostMessageMedia: ((message: Message) => Message) | undefined

/** AI is bundled into installed plugins, so its Asset class differs from the host's.
 * Retain a live Asset constructor or a message's public Schema.Class JSON codec.
 * Spread metadata erases that message class: a cold, text-only spread window has
 * neither bridge, and 2.4.2's public plugin exports expose no host media codec.
 * Keep the local codec for validation and persistence; never rewrite saved media. */
function hostMedia(messages: SessionContext["messages"]) {
  const asset = messages.filter((message) => message.role === "user" || message.role === "assistant")
    .flatMap((message) => message.content.filter((part) => part.type === "media"))
    .find((part) => part.type === "media" && part.media.constructor !== Media.Asset)
  if (asset?.type === "media") hostAsset = asset.media.constructor as typeof Media.Asset
  if (hostAsset) {
    const Asset = hostAsset
    return (message: Message): Message => message.role !== "user" && message.role !== "assistant" ? message :
      { ...message, content: message.content.map((part) => part.type !== "media" ? part :
        { ...part, media: new Asset({ source: part.media.source, info: part.media.info,
          providerMetadata: part.media.providerMetadata }) }) } as Message
  }
  const sample = messages.find((message) => (message.role === "user" || message.role === "assistant") &&
    message.constructor !== UserMessage && message.constructor !== AssistantMessage &&
    Schema.isSchema(message.constructor))
  if (!sample) return hostMessageMedia ?? ((message: Message) => message)
  // Both host roles expose the same MediaPart codec. The public Schema.Class
  // constructor retains its JSON codec even across the plugin bundle boundary.
  const decode = Schema.decodeUnknownSync(Schema.toCodecJson(sample.constructor as unknown as typeof UserMessage))
  const role = sample.role
  hostMessageMedia = (message: Message): Message => {
    if (message.role !== "user" && message.role !== "assistant") return message
    const parts = message.content.filter((part) => part.type === "media")
    if (!parts.length) return message
    const restored = decode(json({ role, content: parts })).content
    let index = 0
    return { ...message, content: message.content.map((part) => part.type === "media" ? restored[index++]! : part) } as Message
  }
  return hostMessageMedia
}

export function validateDocument(value: unknown): Document {
  const document = Document.parse(value)
  document.system.forEach((part) => decodeSystem(part))
  document.messages.forEach((message) => decodeMessage(message))
  for (const definition of Object.values(document.tools)) {
    if (definition !== null && typeof definition === "object" && !Array.isArray(definition) && "type" in definition)
      Schema.decodeUnknownSync(Schema.toCodecJson(ToolEntry))(definition)
    else decodeHookTool(definition)
  }
  return document
}

export function documentFromContext(context: SessionContext): Document {
  // A capture before the first edit can be the last context that still carries
  // a host class. Remember it even when no baseline has been installed yet.
  hostMedia(context.messages)
  return validateDocument(json({
    version: 1,
    system: context.system,
    messages: context.messages,
    tools: context.tools,
    options: context.options,
  }))
}

export const isWake = (message: unknown, wakeIDs: readonly string[] = []) => {
  if (message === null || typeof message !== "object" || Array.isArray(message)) return false
  const record = message as Record<string, unknown>
  const metadata = record.metadata !== null && typeof record.metadata === "object" && !Array.isArray(record.metadata)
    ? record.metadata as Record<string, unknown> : undefined
  return (metadata?.source === "request-controls" && (metadata.kind === "wake" || metadata.wake === true)) ||
    (typeof record.id === "string" && wakeIDs.includes(record.id))
}

/** Anonymous tool result messages belong to their preceding stored assistant, not to a new turn. */
function owners(history: readonly SessionMessageInfo[]) {
  const tools = new Map<string, string>()
  for (const message of history) {
    if (message.type !== "assistant") continue
    for (const item of message.content) if (item.type === "tool") tools.set(item.id, message.id)
  }
  return tools
}

export function newerMessages(
  messages: readonly SessionContext["messages"][number][],
  history: readonly SessionMessageInfo[],
  originalMessageIDs: readonly string[],
): SessionContext["messages"] {
  const original = new Set(originalMessageIDs)
  // The cutoff is a history position, not just a set difference. Otherwise an older anonymous
  // system message or a native-fork ID change can resurrect content the user deleted.
  let cutoff = history.findLastIndex((message) => original.has(message.id))
  if (original.size > 0 && cutoff === -1) {
    // A precomputed summary can be installed without another compaction request hook.
    // Its checkpoint replaces the old window, not the user's overlay; only the later
    // chronological records may append. Never import its raw/retained summary text.
    cutoff = history.findLastIndex((message) => message.type === "compaction" && message.status === "completed")
    if (cutoff === -1) return []
  }
  const newer = new Set(history.slice(cutoff + 1).filter((message) => !original.has(message.id)).map((m) => m.id))
  const toolOwners = owners(history)
  return messages.filter((message) => {
    if (message.id !== undefined) return newer.has(message.id)
    if (message.role === "tool")
      return message.content.length > 0 && message.content.every((part) => newer.has(toolOwners.get(part.id) ?? ""))
    // The 2.4.2 lowering helper intentionally omits IDs on chronological system updates.
    // Match only to newer stored system updates, never to an anonymous generated preamble.
    if (message.role === "system") return history.some((entry) => newer.has(entry.id) &&
      entry.type === "system" && message.content.length === 1 &&
      message.content[0].type === "text" && message.content[0].text === entry.text)
    return false
  })
}

/** Replace, do not merge: deleted system parts, messages, tools and option keys remain deleted. */
export function applyBaseline(context: SessionContext, state: SessionState, history: readonly SessionMessageInfo[]) {
  context.messages = context.messages.filter((message) => !isWake(message, state.wakeIDs))
  const restoreMedia = hostMedia(context.messages)
  if (!state.baseline) return
  const source = state.baseline.cursor ?? state.baseline
  const baseline = validateDocument(source.document)
  const additions = newerMessages(context.messages, history, source.originalMessageIDs)
  if (!state.baseline.inherit?.includes("system")) context.system = baseline.system.map((part) => decodeSystem(part))
  context.messages = [...baseline.messages.map((message) => {
    const decoded = restoreMedia(decodeMessage(message))
    // Preserve the host's provenance across saved baselines and forks. Recovery relies on
    // this structured metadata to recognize a subagent report after applying the edit.
    const metadata = message !== null && typeof message === "object" && !Array.isArray(message) ? message.metadata : undefined
    return metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)
      ? { ...decoded, metadata } : decoded
  }), ...additions]
  if (!state.baseline.inherit?.includes("tools")) context.tools = Object.fromEntries(Object.entries(baseline.tools).map(([name, definition]) => {
    // 2.4.2's context hook edits registered executable tools only. Its public shape is
    // {description,input}; a full plain tool definition can be projected without a cast.
    if (definition !== null && typeof definition === "object" && !Array.isArray(definition) && "type" in definition) {
      const entry = Schema.decodeUnknownSync(Schema.toCodecJson(ToolEntry))(definition)
      if (entry.type !== "tool") throw new Error("OpenCode 2.4.2 context hooks cannot install tool namespaces")
      return [name, { description: entry.description, input: entry.inputSchema }]
    }
    return [name, decodeHookTool(definition)]
  }))
  // Document.options is the complete provider-native wire option map, not the handful of
  // semantic overrides on this hook. The transport adapter enforces it after compilation.
  if (!state.baseline.inherit?.includes("options")) context.options = {}
}

/** Preserve the effective overlay across core history-window replacement, without changing
 * the selected saved edit used by Fork. Incomplete assistants must append after settlement,
 * so neither their partial content nor their IDs are consumed by this cursor. */
export function contextCursor(document: Document, history: readonly SessionMessageInfo[]) {
  const pending = new Set(history.filter((message) => message.type === "assistant" &&
    message.time.completed === undefined).map((message) => message.id))
  const toolOwners = owners(history)
  const messages = document.messages.filter((value) => {
    const message = decodeMessage(value)
    if (message.id && pending.has(message.id)) return false
    return message.role !== "tool" || !message.content.some((part) => pending.has(toolOwners.get(part.id) ?? ""))
  })
  return {
    document: validateDocument({ ...document, messages }),
    originalMessageIDs: history.filter((message) => !pending.has(message.id)).map((message) => message.id),
  }
}

/** Public-schema equivalent of 2.4.2's assistant history lowering; used only when no next context exists. */
export function assistantMessages(
  message: Extract<SessionMessageInfo, { type: "assistant" }>,
  providerMetadataKey = message.model.providerID,
): Message[] {
  const ran = (item: typeof message.content[number]) =>
    item.type === "tool" && (item.time.ran !== undefined || item.state.status === "completed")
  const kept = !message.error || message.error.type === "aborted" ? message.content : message.content.slice(
    0, message.content.findLastIndex((item) => item.type === "tool" && !item.executed && ran(item)) + 1,
  )
  const cut = message.error !== undefined || message.finish === undefined
  const tail = cut ? message.content.at(-1) : undefined
  const items = cut ? kept.filter((item) => item.type !== "tool" || ran(item) ||
    (item.state.status === "error" && item.state.error.type.startsWith("tool.input"))) : kept
  const native = (value: Record<string, unknown> | undefined) => value === undefined ? undefined : { [providerMetadataKey]: value }
  const result = (item: Extract<typeof items[number], { type: "tool" }>) => {
    if (item.state.status === "completed") {
      const single = item.state.content.length === 1 ? item.state.content[0] : undefined
      return ToolResultPart.make({ id: item.id, name: item.name, providerExecuted: item.executed,
        providerMetadata: native(item.native), result: single?.type === "text"
          ? { type: "text", value: single.text } : { type: "content", value: item.state.content } })
    }
    if (item.state.status === "error") return ToolResultPart.make({ id: item.id, name: item.name,
      providerExecuted: item.executed, providerMetadata: native(item.native), resultType: "error",
      result: { error: item.state.error, content: item.state.content ?? [] } })
  }
  const content = items.flatMap((item, index): AssistantMessage["content"][number][] => {
    if (item.type === "text") return [{ type: "text", text: item.text, providerMetadata: item === tail ? undefined : native(item.native) }]
    if (item.type === "reasoning") {
      if (cut && !items.slice(index + 1).some((part) => part.type === "tool" || (part.type === "text" && part.text.trim() !== ""))) return []
      return [{ type: "reasoning", text: item.text, providerMetadata: native(item.native) }]
    }
    let input: unknown = item.state.input
    if (item.state.status === "streaming") {
      try { input = JSON.parse(item.state.input) } catch { /* Incomplete JSON is preserved verbatim. */ }
    }
    const call = ToolCallPart.make({ id: item.id, name: item.name, input,
      providerExecuted: item.executed, providerMetadata: native(item.native) })
    const output = item.executed ? result(item) : undefined
    return output ? [call, output] : [call]
  }).filter((part) => part.type === "text" ? (cut ? part.text.trim() !== "" : part.text !== "") :
    part.type !== "reasoning" || part.text !== "" || (part.providerMetadata !== undefined && Object.keys(part.providerMetadata).length > 0))
  const results = items.flatMap((item) => {
    if (item.type !== "tool" || item.executed) return []
    const output = result(item)
    return output ? [Message.tool(output)] : []
  })
  return [...(content.length ? [Message.make({ id: message.id, role: "assistant", content })] : []), ...results]
}

export function appendAssistant(document: Document, message: Extract<SessionMessageInfo, { type: "assistant" }>, providerMetadataKey?: string): Document {
  return validateDocument({ ...document, messages: [...document.messages, ...assistantMessages(message, providerMetadataKey).map(json)] })
}
