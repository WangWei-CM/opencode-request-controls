import { Media, Message } from "@opencode/ai/effect"
import { SessionMessage } from "@opencode/schema/session-message"
import type { SessionMessageInfo } from "@opencode/client"
import { Schema } from "effect"
import { assistantMessages, isWake, json, validateDocument } from "./context"
import { Capture } from "./schema"

const recordCodec = Schema.toCodecJson(SessionMessage.Info)
const decodeRecord = Schema.decodeUnknownSync(recordCodec)
const encodeRecord = Schema.encodeSync(recordCodec)
const decodeWindow = Schema.decodeUnknownSync(Schema.toCodecJson(Schema.Array(Message)))

/** Rebuild editable context from the public transcript, never claim a wire capture. */
export function reconstructCapture(sessionID: string, assistantID: string, input: readonly unknown[]): Capture {
  // Locate the boundary before decoding payloads: later tool output and attachments
  // are irrelevant, and must not be normalized or validated for this selection.
  const cutoff = input.findIndex((record) => record !== null && typeof record === "object" && !Array.isArray(record) &&
    "id" in record && record.id === assistantID && "type" in record && record.type === "assistant")
  if (cutoff < 0) throw new Error("The selected assistant is no longer in the conversation")
  const prefix = input.slice(0, cutoff + 1).map((record) => encodeRecord(decodeRecord(record)) as unknown as SessionMessageInfo)
  const selected = prefix[cutoff] as Extract<SessionMessageInfo, { type: "assistant" }>
  const checkpoint = prefix.findLastIndex((record) => record.type === "compaction" && record.status === "completed")
  const messages = prefix.slice(Math.max(0, checkpoint)).filter((record) => !isWake(record)).flatMap((record): Message[] => {
    let result: Message[] = []
    if (record.type === "assistant") result = assistantMessages(record)
    else if (record.type === "user") {
      const content: Array<ReturnType<typeof Message.text> | { type: "media"; media: ReturnType<typeof Media.base64>; filename?: string }> = [
        ...(record.skills ?? []).flatMap((skill) => skill.text === undefined ? [] : [Message.text(skill.text)]),
        ...(record.text ? [Message.text(record.text)] : []),
      ]
      for (const file of record.files ?? []) {
        if (file.mime === "text/plain" || file.mime === "application/x-directory")
          content.push(Message.text(`Attached ${file.mime === "text/plain" ? "file" : "directory"}: ${file.name ?? (file.source.type === "uri" ? file.source.uri : "inline")}\n${file.description ?? ""}\n${Buffer.from(file.data, "base64").toString("utf8")}`))
        else content.push({ type: "media", media: Media.base64(file.data, file.mime), filename: file.name })
      }
      if (content.length) result = [Message.make({ id: record.id, role: "user", content })]
    } else if (record.type === "system") result = [Message.system(record.text)]
    else if (record.type === "synthetic" || record.type === "skill")
      result = [Message.make({ id: record.id, role: "user", content: record.text })]
    else if (record.type === "location-switched")
      result = [Message.make({ id: record.id, role: "user", content: `The working directory has been changed to ${record.location.directory}.` })]
    else if (record.type === "shell" && record.metadata?.background !== true)
      result = [Message.make({ id: record.id, role: "user", content: `The following shell command was executed by the user:\n\nCommand:\n${record.command}\n\nOutput:\n${record.output?.output ?? ""}` })]
    else if (record.type === "compaction" && record.status === "completed") {
      result = record.native?.messages !== undefined ? [...decodeWindow(record.native.messages)]
        : [Message.make({ id: record.id, role: "user", content: `<conversation-checkpoint>\n<summary>\n${record.summary}\n</summary>\n</conversation-checkpoint>` })]
    }
    return result.map((message) => record.metadata ? { ...message, metadata: record.metadata } : message)
  })
  return Capture.parse({
    id: assistantID, sessionID, assistantMessageID: assistantID, created: selected.time.created,
    model: selected.model, status: selected.error ? "failed" : "completed",
    ...(selected.error ? { error: selected.error.message } : {}), provenance: "history",
    filesAvailable: false, inherit: ["system", "tools", "options"], wire: [],
    originalMessageIDs: prefix.map((record) => record.id),
    document: validateDocument({ version: 1, system: [], messages: messages.map(json), tools: {}, options: {} }),
  })
}
