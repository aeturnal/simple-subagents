import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { Check } from "typebox/value";
import registerChildExtension from "../src/child-extension.ts";
import { REPORT_MAX_BYTES } from "../src/types.ts";

class FakePi {
  readonly tools = new Map<string, any>();
  readonly commands = new Map<string, any>();

  registerTool(tool: any): void { this.tools.set(tool.name, tool); }
  registerCommand(name: string, command: any): void { this.commands.set(name, command); }
}

test("child extension exposes only the controlled report tool and shutdown command", () => {
  const pi = new FakePi();

  registerChildExtension(pi as never);

  assert.deepEqual([...pi.tools.keys()], ["subagent_report"]);
  assert.deepEqual([...pi.commands.keys()], ["simple-subagent-shutdown"]);
  const report = pi.tools.get("subagent_report");
  assert.ok(report);
  assert.equal(report.description, "Use subagent_report with kind=progress only at meaningful milestones, not routine chatter; when blocked, call kind=help_request alone, then stop/settle; do not combine help with other tool calls.");
  assert.equal(Check(report.parameters, { kind: "progress", message: "working" }), true);
  assert.equal(Check(report.parameters, { kind: "progress", message: "x".repeat(REPORT_MAX_BYTES + 1) }), false);
  assert.equal(Check(report.parameters, { kind: "progress", message: "working", extra: true }), false);
});

test("progress reports continue the child turn", async () => {
  const pi = new FakePi();
  registerChildExtension(pi as never);

  const result = await pi.tools.get("subagent_report").execute(
    "call",
    { kind: "progress", message: "working" },
  );

  assert.deepEqual(result.content, [{ type: "text", text: "working" }]);
  assert.equal(result.terminate, undefined);
});

test("help requests terminate the child turn", async () => {
  const pi = new FakePi();
  registerChildExtension(pi as never);

  const result = await pi.tools.get("subagent_report").execute(
    "call",
    { kind: "help_request", message: "need a decision" },
  );

  assert.equal(result.terminate, true);
});

test("report text is bounded without splitting UTF-8 characters", async () => {
  const pi = new FakePi();
  registerChildExtension(pi as never);

  const result = await pi.tools.get("subagent_report").execute(
    "call",
    { kind: "progress", message: "😀".repeat(1_025) },
  );
  const boundedMessage = "😀".repeat(1_024);

  assert.equal(Buffer.byteLength(result.content[0]?.text, "utf8"), REPORT_MAX_BYTES);
  assert.deepEqual(result.details, { kind: "progress", message: boundedMessage });
});

test("internal shutdown command requests child shutdown", async () => {
  const pi = new FakePi();
  registerChildExtension(pi as never);
  let shutdowns = 0;

  await pi.commands.get("simple-subagent-shutdown").handler("", {
    shutdown: () => { shutdowns += 1; },
  });

  assert.equal(shutdowns, 1);
});
