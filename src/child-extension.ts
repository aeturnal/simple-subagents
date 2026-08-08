import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Buffer } from "node:buffer";
import { Type } from "typebox";
import { REPORT_MAX_BYTES } from "./types.js";

export const ReportParams = Type.Object({
  kind: StringEnum(["progress", "help_request"] as const),
  message: Type.String({ minLength: 1 }),
}, { additionalProperties: false });

const truncateReportText = (text: string): string => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= REPORT_MAX_BYTES) return text;

  let end = REPORT_MAX_BYTES;
  while (end > 0) {
    const truncated = bytes.subarray(0, end).toString("utf8");
    if (Buffer.from(truncated, "utf8").equals(bytes.subarray(0, end))) return truncated;
    end -= 1;
  }
  return "";
};

export default function registerChildExtension(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "subagent_report",
    label: "Subagent Report",
    description: "Report progress or request help from the parent.",
    parameters: ReportParams,
    execute: async (_id, input) => ({
      content: [{ type: "text", text: truncateReportText(input.message) }],
      details: {},
      ...(input.kind === "help_request" ? { terminate: true } : {}),
    }),
  });
  pi.registerCommand("simple-subagent-shutdown", {
    description: "Internal child shutdown command.",
    handler: async (_args, ctx) => { ctx.shutdown(); },
  });
}
