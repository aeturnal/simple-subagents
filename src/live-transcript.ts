import { sanitizeTerminalText } from "./job-status.js";
import { truncateUtf8 } from "./output.js";

interface TranscriptBase { id: number; generation: number; timestamp: number; text: string }
export type TranscriptEntry = TranscriptBase & (
  | { type: "parent"; label: "Task" | "Follow-up" | "Help reply" | "Redirect" }
  | { type: "report"; label: "Progress" | "Help request" }
  | { type: "answer"; message: number; interruption?: "cancelled" | "failed" }
  | { type: "tool"; state: "started" | "finished" | "failed" }
);
export interface TranscriptSnapshot { entries: readonly TranscriptEntry[]; omitted: boolean }

export class LiveTranscript {
  private entries: TranscriptEntry[] = [];
  private nextId = 1;
  private omitted = false;
  private readonly listeners = new Set<() => void>();
  private closed = false;

  reserve(): number { return this.nextId++; }
  snapshot(): TranscriptSnapshot | undefined {
    return this.closed ? undefined : { entries: structuredClone(this.entries), omitted: this.omitted };
  }
  subscribe(listener: () => void): () => void {
    if (!this.closed) this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  put(entry: TranscriptEntry): void {
    if (this.closed) return;
    const safe = Buffer.from(sanitizeTerminalText(entry.text), "utf8").toString("utf8");
    const bounded = truncateUtf8(safe, 16 * 1024);
    if (bounded.truncation) this.omitted = true;
    const index = this.entries.findIndex((item) => item.id === entry.id);
    const next = { ...entry, text: bounded.text };
    if (index < 0) this.entries.push(next);
    else this.entries[index] = next;
    this.entries.sort((a, b) => a.id - b.id);
    let bytes = this.entries.reduce((total, item) => total + Buffer.byteLength(item.text), 0);
    while (this.entries.length > 128 || bytes > 50 * 1024) {
      bytes -= Buffer.byteLength(this.entries.shift()!.text);
      this.omitted = true;
    }
    this.notify();
  }
  answer(generation: number, message: number, text: string, timestamp: number): void {
    if (!text || this.closed) return;
    const previous = this.entries.find((entry) => entry.type === "answer" && entry.message === message && entry.generation === generation);
    this.put({ type: "answer", id: previous?.id ?? this.reserve(), generation, message, text, timestamp: previous?.timestamp ?? timestamp });
  }
  interrupt(generation: number, interruption: "cancelled" | "failed"): void {
    const entry = [...this.entries].reverse().find((item) => item.type === "answer" && item.generation === generation);
    if (entry?.type === "answer") this.put({ ...entry, interruption });
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.entries = [];
    this.notify();
    this.listeners.clear();
  }
  private notify(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* A listener cannot disrupt the manager. */ }
    }
  }
}
