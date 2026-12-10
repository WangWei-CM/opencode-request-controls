import { Plugin } from "@opencode/plugin"
import { installCapture, type CaptureController } from "./capture"
import { createSnapshots } from "./snapshots"
import { installRecovery } from "./recovery"
import { rewriteHttp, rewriteWebSocket } from "./transport"

export { installCapture } from "./capture"
export type { CaptureController, CaptureOptions, Snapshots } from "./capture"

export default Plugin.define({
  id: "request-controls",
  async setup(ctx) {
    let ready!: (controller: CaptureController) => void
    const pending = new Promise<CaptureController>((resolve) => { ready = resolve })
    const recovery = await installRecovery(ctx, {
      settings: async () => (await pending).settings(),
      state: async (sessionID) => (await pending).state(sessionID),
      update: async (sessionID, transform) => (await pending).update(sessionID, transform),
      retryPrevious: async (sessionID) => (await pending).retryPrevious(sessionID),
      retryCurrent: async (sessionID, assistantMessageID) => (await pending).retryCurrent(sessionID, assistantMessageID),
      notify: async (sessionID) => (await pending).notify(sessionID),
    })
    const controls: CaptureController = await installCapture(ctx, {
      snapshots: createSnapshots(ctx.location.directory),
      filterContext: recovery.filterContext,
      cancelRecovery: recovery.cancelPending,
      cancelRecoveries: recovery.cancelAllPending,
      onError: () => console.warn("[request-controls] Capture could not be completed; request history may be unavailable."),
      httpRequest: async (event, document) => { const baseline = (await controls.state(event.sessionID)).baseline; return rewriteHttp(event, document, !!baseline && !baseline.inherit?.includes("options")) },
      webSocketSend: async (event, document) => { const baseline = (await controls.state(event.sessionID)).baseline; return rewriteWebSocket(event, document, !!baseline && !baseline.inherit?.includes("options")) },
    })
    ready(controls)
    const compaction = await ctx.session.hook("compaction", controls.onCompaction)
    const generate = await ctx.session.hook("generate", recovery.filterContext)
    const handshake = await ctx.session.hook("experimental.ws.handshake", async (event) => {
      if (event.kind === "primary" && (await controls.state(event.sessionID)).baseline)
        event.headers["x-request-controls-context"] = crypto.randomUUID()
    })
    return async () => {
      recovery.dispose()
      await Promise.all([compaction.dispose(), generate.dispose(), handshake.dispose(), controls.dispose()])
    }
  },
})
