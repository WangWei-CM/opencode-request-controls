import { Document, Settings, type Rule } from "../schema"

export class ControlError extends Error {
  constructor(readonly code: "boundaryMissing" | "pagination" | "restoreFailed", options?: ErrorOptions) {
    super(code, options)
  }
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  if (error && typeof error === "object" && "message" in error) return String(error.message)
  return "Unknown error"
}

export function describeControlError(error: unknown, translate: (key: ControlError["code"]) => string): string {
  if (!(error instanceof ControlError)) return errorText(error)
  const message = translate(error.code)
  return error.code === "restoreFailed" && error.cause !== undefined
    ? `${message}\n${errorText(error.cause)}`
    : message
}

export function formatDocument(document: Document): string {
  const { system, messages, tools, options } = document
  return JSON.stringify({ system, messages, tools, options }, null, 2)
}

export function parseDocument(source: string): Document {
  const value: unknown = JSON.parse(source)
  if (!value || typeof value !== "object" || Array.isArray(value) || "version" in value) {
    throw new Error("Expected {system, messages, tools, options}; version is managed automatically.")
  }
  return Document.parse({ version: 1, ...value })
}

export interface MessageIdentity { id: string; type: string }
export interface MessagePage<T extends MessageIdentity = MessageIdentity> {
  data: T[]
  cursor: { next?: string | null; previous?: string | null }
}

/** Request chronological order on the first page; subsequent cursors encode it. */
export async function allMessages<T extends MessageIdentity>(
  page: (input: { order?: "asc"; limit: number; cursor?: string }) => Promise<MessagePage<T>>,
  through?: string,
): Promise<T[]> {
  const result: T[] = []
  const ids = new Set<string>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const current = await page({ limit: 100, ...(cursor ? { cursor } : { order: "asc" as const }) })
    for (const item of current.data) {
      if (!ids.has(item.id)) result.push(item)
      ids.add(item.id)
      if (item.id === through) return result
    }
    cursor = current.cursor.next ?? undefined
    if (cursor && cursors.has(cursor)) throw new ControlError("pagination")
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return result
}

export function nextMessage(messages: readonly MessageIdentity[], assistantID: string): string | undefined {
  const index = messages.findIndex((message) => message.id === assistantID && message.type === "assistant")
  if (index < 0) throw new ControlError("boundaryMissing")
  return messages[index + 1]?.id
}

export interface ChangeServices {
  validate(document: Document): Promise<unknown>
  pause(): Promise<unknown>
  messages(): Promise<readonly MessageIdentity[]>
  restore(): Promise<{ restored: boolean }>
  stage(nextID: string): Promise<unknown>
  commit(): Promise<unknown>
  save(document: Document): Promise<unknown>
}

/** Rewind native history when no original request or file snapshot exists. */
export async function rewindConversation(
  services: Pick<ChangeServices, "pause" | "messages" | "stage" | "commit"> & { rewind(assistantID: string): Promise<unknown> },
  assistantID: string,
): Promise<void> {
  await services.pause()
  const nextID = nextMessage(await services.messages(), assistantID)
  if (nextID) {
    await services.stage(nextID)
    await services.commit()
  }
  await services.rewind(assistantID)
}

/** Shared by Save and manual Revert. Never stage the selected assistant itself. */
export async function changeRequest(
  services: ChangeServices,
  assistantID: string,
  document: Document,
  restoreFiles: boolean,
): Promise<void> {
  await services.validate(document)
  await services.pause()
  const nextID = nextMessage(await services.messages(), assistantID)
  if (restoreFiles) {
    try {
      if (!(await services.restore()).restored) throw new Error("No files restored")
    } catch (cause) {
      throw new ControlError("restoreFailed", { cause })
    }
  }
  if (nextID) {
    await services.stage(nextID)
    await services.commit()
  }
  await services.save(document)
}

export interface RuleDraft {
  id: string
  enabled: boolean
  keyword: string
  replaceEnabled: boolean
  replacement: string
  continueEnabled: boolean
  prompts: string[]
  maxAttempts: string
  retryPrevious: boolean
}

export function draftRule(rule?: Rule): RuleDraft {
  return {
    id: rule?.id ?? crypto.randomUUID(),
    enabled: rule?.enabled ?? true,
    keyword: rule?.keyword ?? "",
    replaceEnabled: rule?.replacement !== undefined,
    replacement: rule?.replacement ?? "",
    continueEnabled: rule?.autoContinue.enabled ?? false,
    prompts: [...(rule?.autoContinue.prompts ?? [])],
    maxAttempts: rule?.autoContinue.maxAttempts?.toString() ?? "",
    retryPrevious: rule?.autoContinue.retryPrevious ?? false,
  }
}

export class SettingsError extends Error {
  constructor(readonly code: "keywordRequired" | "attemptsInvalid" | "retryDelayInvalid") { super(code) }
}

export interface NativeRetryDraft {
  mode: NonNullable<Settings["nativeRetry"]>["mode"]
  delayMs: string
  maxAttempts: string
}

export const draftNativeRetry = (value?: Settings["nativeRetry"]): NativeRetryDraft => ({
  mode: value?.mode ?? "default",
  delayMs: (value?.delayMs ?? 1000).toString(),
  maxAttempts: value?.maxAttempts?.toString() ?? "",
})

export function nativeRetryFromDraft(value?: NativeRetryDraft): Settings["nativeRetry"] {
  if (!value || value.mode === "default") return undefined
  if (value.mode === "disabled") return { mode: value.mode }
  const limit = value.maxAttempts.trim()
  if (limit && (!/^[0-9]+$/.test(limit) || !Number.isSafeInteger(Number(limit)) || Number(limit) <= 0))
    throw new SettingsError("attemptsInvalid")
  const delayed = value.mode === "fixed" || value.mode === "exponential"
  const delay = value.delayMs.trim()
  if (delayed && (!/^[0-9]+$/.test(delay) || !Number.isSafeInteger(Number(delay)) || Number(delay) > 2147483647))
    throw new SettingsError("retryDelayInvalid")
  return { mode: value.mode, ...(delayed ? { delayMs: Number(delay) } : {}), ...(limit ? { maxAttempts: Number(limit) } : {}) }
}

export function settingsFromDraft(enabled: boolean, rules: readonly RuleDraft[], retry?: NativeRetryDraft): Settings {
  const nativeRetry = nativeRetryFromDraft(retry)
  return Settings.parse({
    enabled,
    ...(nativeRetry ? { nativeRetry } : {}),
    rules: rules.map((rule) => {
      if (!rule.keyword.trim()) throw new SettingsError("keywordRequired")
      const limit = rule.maxAttempts.trim()
      if (limit && (!/^[0-9]+$/.test(limit) || !Number.isSafeInteger(Number(limit)) || Number(limit) <= 0)) {
        throw new SettingsError("attemptsInvalid")
      }
      return {
        id: rule.id,
        enabled: rule.enabled,
        keyword: rule.keyword,
        ...(rule.replaceEnabled ? { replacement: rule.replacement } : {}),
        autoContinue: {
          enabled: rule.continueEnabled,
          prompts: rule.prompts.filter((prompt) => prompt.trim().length > 0),
          ...(limit ? { maxAttempts: Number(limit) } : {}),
          retryPrevious: rule.retryPrevious,
        },
      }
    }),
  })
}

export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items]
  if (from < 0 || from >= next.length || to < 0 || to >= next.length) return next
  const [item] = next.splice(from, 1)
  next.splice(to, 0, item!)
  return next
}
