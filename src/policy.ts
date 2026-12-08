import type { Rule, Settings } from "./schema"

export type Failure = {
  type: string
  message: string
  status?: number
  response?: { body: string }
}

/** All decisions use the original error, before any presentation replacement. */
export function decide(settings: Settings, error: Failure, attempts: number, sample = Math.random()) {
  if (!settings.enabled || error.type === "aborted") return { retry: false as const }
  const text = [error.message, error.response?.body].filter((value) => value !== undefined).join("\n")
  const rule = settings.rules.find((item) => item.enabled && text.includes(item.keyword))
  if (!rule) return { retry: false as const }
  const continuation = rule.autoContinue
  const retry = continuation.enabled && continuation.prompts.length > 0
    && (continuation.maxAttempts === undefined || attempts < continuation.maxAttempts)
  const prompt = retry
    ? continuation.prompts[Math.min(continuation.prompts.length - 1, Math.floor(Math.max(0, sample) * continuation.prompts.length))]
    : undefined
  return { rule, retry, prompt, replacement: rule.replacement }
}

export function errorText(error: Failure, rule?: Rule) {
  return rule?.replacement === undefined ? error.message : rule.replacement
}

/** Rewrites only provider error objects; successful output containing a keyword stays untouched. */
export function replaceFrame(frame: string, settings: Settings, report: (error: Failure) => void) {
  const data: unknown = parse(frame)
  if (!isRecord(data)) return frame
  const response = isRecord(data.response) ? data.response : undefined
  const target = isRecord(data.error) ? data.error
    : response && isRecord(response.error) ? response.error
    : data.type === "error" ? data : undefined
  if (!target || typeof target.message !== "string") return frame
  const error = { type: "provider.error", message: target.message, response: { body: frame } }
  const decision = decide(settings, error, 0)
  report(error)
  if (decision.replacement === undefined) return frame
  target.message = decision.replacement
  return JSON.stringify(data)
}

function parse(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Remove generated report wrappers that may have been copied into a compaction checkpoint. */
export function stripReports(text: string, children: ReadonlySet<string>, suppressed: ReadonlySet<string> = new Set(), removed?: (block: string) => void) {
  return text.replace(/<background-result\b([^>]*)>[\s\S]*?<\/background-result>/g, (block, attributes: string) => {
    const values = new Map(Array.from(attributes.matchAll(/([\w-]+)="([^"]*)"/g), (match) => [match[1], match[2]]))
    const hide = values.get("kind") === "subagent" && values.get("state") === "error"
      && (children.has(values.get("sessionID") ?? "") || suppressed.has(block))
    if (hide) removed?.(block)
    return hide ? "" : block
  })
}
