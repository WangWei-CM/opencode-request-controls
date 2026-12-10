import { z } from "zod"

export const Json = z.json()
export type Json = z.infer<typeof Json>

export const Document = z.object({
  version: z.literal(1),
  system: z.array(Json),
  messages: z.array(Json),
  tools: z.record(z.string(), Json),
  options: z.record(z.string(), Json),
}).strict()
export type Document = z.infer<typeof Document>

export const InheritedSection = z.enum(["system", "tools", "options"])
export type InheritedSection = z.infer<typeof InheritedSection>

export const Rule = z.object({
  id: z.string().min(1),
  enabled: z.boolean(),
  keyword: z.string().min(1),
  replacement: z.string().optional(),
  autoContinue: z.object({
    enabled: z.boolean(),
    prompts: z.array(z.string().min(1)),
    maxAttempts: z.number().int().positive().optional(),
    retryPrevious: z.boolean(),
  }).strict(),
}).strict()
export type Rule = z.infer<typeof Rule>

export const NativeRetry = z.object({
  mode: z.enum(["default", "immediate", "fixed", "exponential", "disabled"]),
  delayMs: z.number().int().safe().nonnegative().optional(),
  maxAttempts: z.number().int().safe().positive().optional(),
}).strict()
export type NativeRetry = z.infer<typeof NativeRetry>

export const Settings = z.object({
  enabled: z.boolean(),
  rules: z.array(Rule),
  nativeRetry: NativeRetry.optional(),
}).strict()
export type Settings = z.infer<typeof Settings>
export const defaultSettings: Settings = { enabled: true, rules: [] }

export const WireRequest = z.object({
  transport: z.enum(["http", "websocket"]),
  at: z.number(),
  body: z.string(),
}).strict()
export type WireRequest = z.infer<typeof WireRequest>

export const CaptureSummary = z.object({
  id: z.string(),
  sessionID: z.string(),
  assistantMessageID: z.string(),
  created: z.number(),
  model: z.object({ providerID: z.string(), id: z.string(), variant: z.string().optional() }),
  status: z.enum(["completed", "failed"]),
  error: z.string().optional(),
  filesAvailable: z.boolean(),
  provenance: z.literal("history").optional(),
}).strict()
export type CaptureSummary = z.infer<typeof CaptureSummary>

export const Capture = CaptureSummary.extend({
  document: Document,
  wire: z.array(WireRequest),
  originalMessageIDs: z.array(z.string()),
  beforeTree: z.string().optional(),
  afterTree: z.string().optional(),
  snapshotError: z.string().optional(),
  inherit: z.array(InheritedSection).optional(),
}).strict()
export type Capture = z.infer<typeof Capture>

export const SessionState = z.object({
  paused: z.boolean(),
  baseline: z.object({
    captureID: z.string(),
    document: Document,
    originalMessageIDs: z.array(z.string()),
    inherit: z.array(InheritedSection).optional(),
    cursor: z.object({
      document: Document,
      originalMessageIDs: z.array(z.string()),
    }).strict().optional(),
  }).strict().optional(),
  attempts: z.number().int().nonnegative(),
  suppressReports: z.array(z.string()),
  wakeIDs: z.array(z.string()),
}).strict()
export type SessionState = z.infer<typeof SessionState>
export const defaultSessionState: SessionState = {
  paused: false, attempts: 0, suppressReports: [], wakeIDs: [],
}

export const SessionInput = z.object({ sessionID: z.string().min(1) }).strict()
export const CaptureInput = SessionInput.extend({ captureID: z.string().min(1) }).strict()

export const ListResult = z.object({
  captures: z.array(CaptureSummary),
  state: SessionState,
}).strict()

export const ControlResult = z.object({
  sessionID: z.string(),
  paused: z.boolean(),
}).strict()
