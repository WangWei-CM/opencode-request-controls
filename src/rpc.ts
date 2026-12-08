import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import {
  Capture, CaptureInput, ControlResult, Document, InheritedSection, Json, ListResult, SessionInput, Settings,
} from "./schema"

export const Controls = Rpc.define({
  id: "request-controls",
  methods: {
    list: { input: SessionInput, output: ListResult },
    get: { input: CaptureInput, output: Capture },
    reconstruct: {
      input: SessionInput.extend({ assistantMessageID: z.string().min(1), history: z.array(Json).optional() }).strict(),
      output: Capture,
    },
    pause: { input: SessionInput, output: ControlResult },
    save: {
      input: CaptureInput.extend({ document: Document, inherit: z.array(InheritedSection).optional() }).strict(),
      output: ControlResult,
    },
    restoreFiles: { input: CaptureInput, output: z.object({ restored: z.boolean() }).strict() },
    rewind: { input: SessionInput.extend({ assistantMessageID: z.string().min(1) }).strict(), output: ControlResult },
    fork: {
      input: CaptureInput.extend({ targetSessionID: z.string().min(1) }).strict(),
      output: ControlResult,
    },
    resume: { input: SessionInput, output: ControlResult },
    settings: { input: z.object({}).strict(), output: Settings },
    configure: { input: Settings, output: Settings },
  },
  events: {
    updated: { schema: SessionInput },
    settingsUpdated: { schema: z.object({}).strict() },
  },
})
