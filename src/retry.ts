import type { SessionRetryDecision } from "@opencode/plugin/promise/session"
import type { Settings } from "./schema"

export const MAX_RETRY_DELAY = 2_147_483_647
export const DEFAULT_RETRY_DELAY = 1_000

/** `attempt` counts physical requests, including the initial request as 1. */
export function nativeRetryDecision(settings: Settings, attempt: number, eligible: boolean): SessionRetryDecision | undefined {
  const retry = settings.nativeRetry
  if (!settings.enabled || !retry || retry.mode === "default") return undefined
  if (retry.mode === "disabled") return { retry: false }
  // Classification belongs to the host. This policy never promotes a terminal error.
  if (!eligible) return undefined
  if (retry.maxAttempts !== undefined && attempt > retry.maxAttempts) return { retry: false }
  if (retry.mode === "immediate") return { retry: true, delay: 0 }
  const base = retry.delayMs ?? DEFAULT_RETRY_DELAY
  // Test zero separately: 0 * Infinity would otherwise become NaN on long retry chains.
  const delay = base === 0 ? 0 : retry.mode === "fixed" ? base : base * 2 ** Math.max(0, attempt - 2)
  return { retry: true, delay: Math.min(MAX_RETRY_DELAY, delay) }
}
