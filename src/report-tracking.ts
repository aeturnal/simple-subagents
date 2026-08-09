import { createHash } from "node:crypto";
import { sanitizeTerminalText } from "./job-status.js";
import {
  REPORT_DEDUPE_MAX_BYTES,
  REPORT_DEDUPE_MAX_ITEMS,
  REPORT_ID_MAX_BYTES,
  REPORT_RECORD_FIXED_BYTES,
  type SubagentReport,
} from "./types.js";

const hashedReportId = (reportId: string): string =>
  `sha256:${createHash("sha256").update(reportId).digest("hex")}`;

export const normalizeReportId = (reportId: string): string => {
  if (Buffer.byteLength(reportId, "utf8") > REPORT_ID_MAX_BYTES) return hashedReportId(reportId);
  const safe = sanitizeTerminalText(reportId).replace(/\s+/gu, " ").trim();
  return safe === reportId ? safe : hashedReportId(reportId);
};

export const reportRecordBytes = (report: SubagentReport): number =>
  Buffer.byteLength(report.sessionId, "utf8")
  + Buffer.byteLength(report.reportId, "utf8")
  + Buffer.byteLength(report.message, "utf8")
  + REPORT_RECORD_FIXED_BYTES;

/** Insertion-ordered recent IDs. Old IDs may be accepted again after either bound evicts them. */
export class BoundedReportIds {
  private readonly ids = new Map<string, number>();
  private bytes = 0;

  add(reportId: string): boolean {
    if (this.ids.has(reportId)) return false;
    const bytes = Buffer.byteLength(reportId, "utf8");
    while (
      this.ids.size >= REPORT_DEDUPE_MAX_ITEMS
      || this.bytes + bytes > REPORT_DEDUPE_MAX_BYTES
    ) {
      const oldest = this.ids.entries().next().value as [string, number] | undefined;
      if (!oldest) break;
      this.ids.delete(oldest[0]);
      this.bytes -= oldest[1];
    }
    this.ids.set(reportId, bytes);
    this.bytes += bytes;
    return true;
  }

  clear(): void {
    this.ids.clear();
    this.bytes = 0;
  }
}
