import type { SessionHttpRequest, SessionWebSocketSend } from "@opencode/plugin/promise/session"
import { isRecord } from "./policy"
import { z } from "zod"
import { Json, type Document } from "./schema"

// These fields carry the freshly compiled conversation or transport envelope. All remaining
// provider fields are the editable option map, including defaults not exposed by context hooks.
const envelope = new Set([
  "type", "model", "messages", "input", "instructions", "system", "systemInstruction", "contents",
  "tools", "stream", "stream_options", "previous_response_id",
])

export function rewriteOptions(source: string, document: Document, authoritative: boolean): string {
  const body: unknown = JSON.parse(source)
  if (!isRecord(body)) throw new Error("Request controls requires a JSON object provider request")
  const options = Object.fromEntries(Object.entries(body).filter(([key]) => !envelope.has(key)))
  if (!authoritative) {
    document.options = z.record(z.string(), Json).parse(options)
    return source
  }
  for (const key of Object.keys(options)) delete body[key]
  Object.assign(body, document.options)
  return JSON.stringify(body)
}

export async function rewriteHttp(event: SessionHttpRequest, document: Document, authoritative: boolean) {
  if (event.request.body === null) return
  const source = await event.request.clone().text()
  const body = rewriteOptions(source, document, authoritative)
  if (body === source) return
  const headers = new Headers(event.request.headers)
  headers.delete("content-length")
  event.request = new Request(event.request, { body, headers })
}

export function rewriteWebSocket(event: SessionWebSocketSend, document: Document, authoritative: boolean) {
  event.frame = rewriteOptions(event.frame, document, authoritative)
}
