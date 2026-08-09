import assert from "node:assert/strict";
import test from "node:test";
import { JsonLineParser } from "../src/json-stream.ts";
import {
  CAPTURED_TEXT_MAX_BYTES,
  COLLECTED_OUTPUT_MAX_BYTES,
  formatCollectedResult,
  truncateUtf8,
} from "../src/output.ts";
import type { SessionResult } from "../src/session-runner.ts";
import type { SubagentSession } from "../src/types.ts";

const session = (overrides: Partial<SubagentSession> = {}): SubagentSession => ({
  id: "session-24",
  request: { task: "Review token handling", agent: "reviewer", writeAccess: false },
  profile: { name: "reviewer" },
  state: "open",
  createdAt: 0,
  reports: [],
  reportBytes: 0,
  omittedReports: 0,
  launchModel: "openai/gpt-5",
  launchThinkingLevel: "high",
  launchThinkingSource: "profile",
  generation: {
    number: 3,
    state: "failed",
    resultState: "collected",
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.5, turns: 6 },
    activity: [],
    reportedModel: "openai/gpt-5",
    createdAt: 0,
    result: {
      output: "Partial findings",
      stderr: "collected stderr",
      usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.5, turns: 6 },
      model: "openai/gpt-5",
      errorMessage: "bounded child error",
      malformedEventCount: 2,
      outputTruncation: { originalBytes: 60_000, keptBytes: 50 * 1024 },
      stderrTruncation: { originalBytes: 70_000, keptBytes: 50 * 1024 },
      errorTruncation: { originalBytes: 80_000, keptBytes: 50 * 1024 },
    },
  },
  ...overrides,
});

const generationSession = (
  sessionOverrides: Omit<Partial<SubagentSession>, "generation"> = {},
  generationOverrides: Omit<Partial<SubagentSession["generation"]>, "result"> = {},
  resultOverrides: Partial<SessionResult> = {},
): SubagentSession => {
  const value = session(sessionOverrides);
  return {
    ...value,
    generation: {
      ...value.generation,
      ...generationOverrides,
      result: { ...value.generation.result!, ...resultOverrides },
    },
  };
};

test("formats a collected generation while leaving its open session unchanged", () => {
  const collected = session({ errorMessage: "PRIVATE_SESSION_ERROR" });
  const original = structuredClone(collected);

  const formatted = formatCollectedResult(collected);

  assert.deepEqual(collected, original);
  for (const expected of [
    "# Subagent result: session-24 · Generation: 3",
    "- Session: open",
    "- Work: failed",
    "- Result: collected",
    "- Launch model: openai/gpt-5",
    "- Launch thinking: high (profile)",
    "- Reported model: openai/gpt-5",
    "- Usage: input 1, output 2, cache read 3, cache write 4, cost 0.5, turns 6",
    "Output capture truncated: retained 51200 of 60000 bytes.",
    "Stderr capture truncated: retained 51200 of 70000 bytes.",
    "Error capture truncated: retained 51200 of 80000 bytes.",
    "## Result\n\nPartial findings",
    "## Error\n\nError:\nbounded child error\n\nStderr:\ncollected stderr\n\nMalformed events: 2",
  ]) assert.ok(formatted.includes(expected), `missing ${expected}`);
  assert.equal(formatted.split("Partial findings").length - 1, 1);
  assert.doesNotMatch(formatted, /PRIVATE_SESSION_ERROR/u);
});

test("sanitizes collected output, metadata, and diagnostics without mutating the result", () => {
  const output = "Visible output\nSecond line\twith text\u0000\u0001\u0008\u000b\u000c\u000e\u001f\u007f\u0080\u009b2J\u009d0;hidden\u0007\u001b[31mred\u001b[0m\n最後 😀";
  const collected = session({
    generation: {
      number: 3,
      state: "failed",
      resultState: "collected",
      usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.5, turns: 6 },
      activity: [],
      reportedModel: "openai/gpt-5\n## forged\u0000\u009f\u001b[31mred\u001b[0m\u001b]8;;https://invalid.example\u0007link\u001b]8;;\u0007",
      createdAt: 0,
      result: {
        output,
        stderr: "\u009b31mwarning\u009b0m\n\u009d0;hidden\u0007next",
        usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.5, turns: 6 },
        errorMessage: "first\n\u0000\u009f\u001b[31mred\u001b[0m\n\u001b]0;hidden\u0007second",
        malformedEventCount: 0,
      },
    },
  });
  const original = structuredClone(collected);

  const formatted = formatCollectedResult(collected);

  assert.deepEqual(collected, original);
  assert.equal(collected.generation.result?.output, output);
  assert.equal(JSON.parse(JSON.stringify(formatted)), formatted);
  assert.match(formatted, /- Reported model: openai\/gpt-5 ## forgedredlink$/mu);
  assert.match(formatted, /## Result\n\nVisible output\nSecond line   with textred\n最後 😀/u);
  assert.doesNotMatch(formatted, /hidden|https:\/\/invalid\.example|\u001b|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u);
  assert.match(formatted, /## Error\n\nError:\nfirst\nred\nsecond\n\nStderr:\nwarning\nnext\n\nMalformed events: 0/u);
});

test("bounds every collected metadata field before interpolation without mutation", () => {
  const attack = (label: string): string => `${label}\tkept\n## forged ${label}\u0000\u0080\u009b31mCSI\u009d0;PRIVATE_METADATA\u0007\u001b[2J`;
  const collected = session({
    id: attack("session"),
    request: {
      task: `${attack("task")} ${"x".repeat(CAPTURED_TEXT_MAX_BYTES)}`,
      agent: attack("agent"),
      writeAccess: false,
    },
    profile: { name: attack("profile") },
    launchModel: attack("launch-model"),
    launchThinkingLevel: attack("thinking") as never,
    launchThinkingSource: "profile",
    generation: {
      number: 3,
      state: "completed",
      resultState: "collected",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
      activity: [],
      reportedModel: attack("reported-model"),
      createdAt: 0,
      result: {
        output: "useful result",
        stderr: "",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
        model: attack("result-model"),
        malformedEventCount: 0,
      },
    },
  });
  const original = structuredClone(collected);

  const formatted = formatCollectedResult(collected);

  assert.deepEqual(collected, original);
  assert.ok(Buffer.byteLength(formatted, "utf8") <= COLLECTED_OUTPUT_MAX_BYTES);
  assert.match(formatted, /- Task: task kept/u);
  assert.doesNotMatch(formatted, /PRIVATE_METADATA|\u001b|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u);
  assert.doesNotMatch(formatted, /^## forged/mu);
});

test("sanitizes child output before the combined payload cap", () => {
  const formatted = formatCollectedResult(session({
    generation: {
      number: 3,
      state: "failed",
      resultState: "collected",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
      activity: [],
      createdAt: 0,
      result: {
        output: `\u001b]0;${"x".repeat(COLLECTED_OUTPUT_MAX_BYTES + 1)}\u0007${"s".repeat(COLLECTED_OUTPUT_MAX_BYTES + 1)}`,
        stderr: "stderr",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
        malformedEventCount: 0,
      },
    },
  }));

  assert.ok(Buffer.byteLength(formatted, "utf8") <= COLLECTED_OUTPUT_MAX_BYTES);
  assert.match(formatted, /## Result\n\ns+/u);
  assert.doesNotMatch(formatted, /x/u);
});

test("caps a collected generation's combined UTF-8 result and error payload", () => {
  const formatted = formatCollectedResult(session({
    generation: {
      number: 3,
      state: "failed",
      resultState: "collected",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
      activity: [],
      createdAt: 0,
      result: {
        output: "😀".repeat(15_000),
        stderr: "😀".repeat(15_000),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
        errorMessage: "😀".repeat(15_000),
        malformedEventCount: 0,
        outputTruncation: { originalBytes: 60_000, keptBytes: 50 * 1024 },
        stderrTruncation: { originalBytes: 60_000, keptBytes: 50 * 1024 },
        errorTruncation: { originalBytes: 60_000, keptBytes: 50 * 1024 },
      },
    },
  }));

  assert.ok(Buffer.byteLength(formatted, "utf8") <= COLLECTED_OUTPUT_MAX_BYTES);
  assert.ok(!formatted.includes("\uFFFD"));
  assert.match(formatted, /Output capture truncated: retained 51200 of 60000 bytes/u);
  assert.match(formatted, /Stderr capture truncated: retained 51200 of 60000 bytes/u);
  assert.match(formatted, /Error capture truncated: retained 51200 of 60000 bytes/u);
});

test("parses JSON records split across chunks", () => {
  const parser = new JsonLineParser();

  assert.deepEqual(parser.push(Buffer.from('{"type":"message_')), []);
  assert.deepEqual(parser.push(Buffer.from('end"}\r\n')), [{ type: "message_end" }]);
  assert.deepEqual(parser.finish(), []);
});

test("decodes UTF-8 characters split across chunks", () => {
  const parser = new JsonLineParser();
  const line = Buffer.from('{"message":"😀"}\n');

  assert.deepEqual(parser.push(line.subarray(0, 14)), []);
  assert.deepEqual(parser.push(line.subarray(14)), [{ message: "😀" }]);
});

test("ignores blank records and only treats LF as a record boundary", () => {
  const parser = new JsonLineParser();

  assert.deepEqual(parser.push(Buffer.from("\n\r\n{\"first\":true}\r{\"second\":true}\n")), []);
  assert.equal(parser.malformedCount, 1);
});

test("counts malformed reasoning records without retaining their text", () => {
  const parser = new JsonLineParser();
  const secret = "PRIVATE_REASONING_TEXT_MUST_NOT_SURVIVE";

  assert.deepEqual(
    parser.push(Buffer.from(`{"type":"reasoning","reasoning":"${secret}"\n`)),
    [],
  );
  assert.equal(parser.malformedCount, 1);
  assert.equal("malformedSamples" in parser, false);
  assert.doesNotMatch(JSON.stringify(parser), new RegExp(secret, "u"));
});

test("parses a final unterminated record when finished", () => {
  const parser = new JsonLineParser();

  assert.deepEqual(parser.push(Buffer.from('{"complete":true}')), []);
  assert.deepEqual(parser.finish(), [{ complete: true }]);
});

test("drops an oversized unterminated malformed record before finish and recovers", () => {
  const parser = new JsonLineParser();
  const chunk = Buffer.from("😀".repeat(3_201));

  for (let index = 0; index < 4; index += 1) assert.deepEqual(parser.push(chunk), []);

  assert.equal(parser.malformedCount, 1);
  assert.equal((parser as unknown as { pending: string }).pending, "");
  assert.deepEqual(parser.push(Buffer.from('{"recovered":true}\n')), [{ recovered: true }]);
  assert.deepEqual(parser.finish(), []);
  assert.equal(parser.malformedCount, 1);
});

test("resets UTF-8 decoder state after an oversized unterminated record", () => {
  const parser = new JsonLineParser();
  const incompleteCharacter = Buffer.from("😀").subarray(0, 2);
  const oversized = Buffer.concat([
    Buffer.alloc(CAPTURED_TEXT_MAX_BYTES + 1, "a"),
    incompleteCharacter,
  ]);

  assert.deepEqual(parser.push(oversized), []);
  assert.equal(parser.malformedCount, 1);

  const recovered = parser.push(Buffer.from(`${JSON.stringify({ ok: true })}\n`));
  assert.deepEqual(
    { recovered, malformedCount: parser.malformedCount },
    { recovered: [{ ok: true }], malformedCount: 1 },
  );
  assert.deepEqual(parser.finish(), []);
  assert.equal(parser.malformedCount, 1);
});

test("truncates without splitting UTF-8 characters", () => {
  const result = truncateUtf8("a😀b", 5);

  assert.equal(result.text, "a😀");
  assert.deepEqual(result.truncation, { originalBytes: 6, keptBytes: 5 });
});

test("backs up from incomplete UTF-8 prefixes", () => {
  for (const maxBytes of [2, 3, 4]) {
    assert.deepEqual(truncateUtf8("a😀b", maxBytes), {
      text: "a",
      truncation: { originalBytes: 6, keptBytes: 1 },
    });
  }
});

test("does not add truncation metadata when text fits", () => {
  const result = truncateUtf8("a😀b", 6);

  assert.deepEqual(result, { text: "a😀b" });
});

test("formats a completed persistent generation deterministically", () => {
  const formatted = formatCollectedResult(generationSession(
    {},
    { state: "completed" },
    {
      output: "Final findings",
      stderr: "",
      errorMessage: undefined,
      malformedEventCount: 0,
      outputTruncation: undefined,
      stderrTruncation: undefined,
      errorTruncation: undefined,
    },
  ));

  assert.equal(
    formatted,
    "# Subagent result: session-24 · Generation: 3\n\n- Session: open\n- Work: completed\n- Result: collected\n- Agent: reviewer\n- Access: read-only\n- Task: Review token handling\n- Launch model: openai/gpt-5\n- Launch thinking: high (profile)\n- Reported model: openai/gpt-5\n- Usage: input 1, output 2, cache read 3, cache write 4, cost 0.5, turns 6\n\n## Result\n\nFinal findings",
  );
});

test("formats persistent launch selections and differing reported models", () => {
  const override = formatCollectedResult(generationSession({
    launchThinkingLevel: "high",
    launchThinkingSource: "job",
  }));
  const parent = formatCollectedResult(generationSession({
    launchThinkingLevel: "low",
    launchThinkingSource: "parent",
  }));
  const defaults = formatCollectedResult(generationSession({
    launchThinkingLevel: undefined,
    launchThinkingSource: "model_or_pi_default",
  }, {}, { model: "anthropic/claude-sonnet" }));

  assert.match(override, /- Launch thinking: high \(job override\)/);
  assert.match(parent, /- Launch thinking: low \(parent session\)/);
  assert.match(defaults, /- Launch thinking: model or Pi default/);
  assert.match(defaults, /- Reported model: anthropic\/claude-sonnet/);
});

test("keeps persistent launch selection beside unavailable-model diagnostics", () => {
  const formatted = formatCollectedResult(generationSession({
    launchModel: "missing/provider-model",
    launchThinkingLevel: "low",
    launchThinkingSource: "job",
  }, {}, {
    stderr: "Model not found or provider authentication unavailable",
  }));

  assert.match(formatted, /- Launch model: missing\/provider-model/);
  assert.match(formatted, /Model not found or provider authentication unavailable/);
});

test("keeps persistent capture notices visible while capping oversized content", () => {
  const formatted = formatCollectedResult(generationSession({
    request: { task: "task ".repeat(20_000), agent: "reviewer", writeAccess: false },
  }, { state: "completed" }, {
    output: "output ".repeat(20_000),
    stderr: "",
    errorMessage: undefined,
    malformedEventCount: 0,
    outputTruncation: { originalBytes: 70_000, keptBytes: 50 * 1024 },
  }));

  assert.ok(Buffer.byteLength(formatted, "utf8") <= COLLECTED_OUTPUT_MAX_BYTES);
  assert.match(formatted, /Output capture truncated: retained 51200 of 70000 bytes/);
  assert.ok(formatted.indexOf("## Capture limits") < formatted.indexOf("- Task:"));
  assert.ok(!formatted.includes("\uFFFD"));
});

test("caps cancelled persistent generation diagnostics on UTF-8 boundaries", () => {
  const formatted = formatCollectedResult(generationSession(
    {},
    { state: "cancelled" },
    { output: "partial", stderr: "😀".repeat(20_000) },
  ));

  assert.ok(Buffer.byteLength(formatted, "utf8") <= COLLECTED_OUTPUT_MAX_BYTES);
  assert.ok(!formatted.includes("\uFFFD"));
});
