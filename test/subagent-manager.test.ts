import assert from "node:assert/strict";
import test from "node:test";
import { SubagentManager } from "../src/subagent-manager.js";
import { ControlledSessionRunner } from "./helpers/controlled-session.ts";
import type { AgentProfile, JobRequest, SubagentGeneration } from "../src/types.ts";

const profile: AgentProfile = {
  name: "reviewer",
  description: "Reviews code",
  systemPrompt: "Review carefully.",
  source: "user",
};

const profiles = new Map([[profile.name, profile]]);
const defaults = { cwd: "/workspace", parentModel: "parent-model", thinkingLevel: "high" as const };

const requests = (count: number): JobRequest[] =>
  Array.from({ length: count }, (_, index) => ({
    task: `Task ${index + 1}`,
    agent: profile.name,
    writeAccess: false,
  }));

test("open session assigns job-compatible increasing IDs and resolves launch options without prompting", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  const [first] = await manager.enqueue([{ ...requests(1)[0]!, cwd: "/request" }], profiles, defaults);
  const [second] = await manager.enqueue(requests(1), profiles, defaults);

  assert.equal(first?.id, "job-1");
  assert.equal(second?.id, "job-2");
  assert.equal(first?.state, "open");
  assert.equal(first?.generation.state, "queued");
  assert.equal(first?.generation.number, 1);
  assert.equal(first?.createdAt, 100);
  assert.deepEqual(runner.openCalls.map((call) => call.cwd), ["/request", "/workspace"]);
  assert.deepEqual(runner.openCalls[0]?.launchOptions, {
    modelArgument: "parent-model",
    thinkingArgument: "high",
    launchModel: "parent-model",
    launchThinkingLevel: "high",
    launchThinkingSource: "parent",
    diagnostics: [],
  });
  assert.deepEqual(runner.sessions.map((session) => session.prompts), [[], []]);
});

const cancellingGeneration: SubagentGeneration = {
  number: 1,
  state: "cancelling",
  resultState: "none",
  createdAt: 0,
};

test("work state permits cancelling before an active session is stopped", () => {
  assert.equal(cancellingGeneration.state, "cancelling");
});

test("open session opening state reserves capacity until its deferred open settles", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = new SubagentManager({ runner });

  const initial = manager.enqueue(requests(8), profiles, defaults);

  assert.deepEqual(manager.list().map((session) => session.state), Array(8).fill("opening"));
  await assert.rejects(manager.enqueue(requests(1), profiles, defaults), /eight open sessions/i);
  assert.equal(runner.openCalls.length, 8);

  runner.resolveOpen(0);
  runner.rejectOpen(1, new Error("child could not open"));
  await new Promise<void>((resolve) => setImmediate(resolve));

  const partiallySettled = manager.list();
  assert.equal(partiallySettled[0]?.state, "open");
  assert.equal(partiallySettled[1]?.state, "failed");
  assert.equal(partiallySettled[1]?.generation.state, "failed");
  assert.equal(partiallySettled.filter((session) => session.state === "opening").length, 6);

  const replacement = manager.enqueue(requests(1), profiles, defaults);
  assert.equal(runner.openCalls.length, 9);

  for (let index = 2; index < 9; index += 1) runner.resolveOpen(index);

  const opened = await initial;
  const [replacementSession] = await replacement;
  assert.equal(opened[0]?.state, "open");
  assert.equal(opened[1]?.state, "failed");
  assert.equal(replacementSession?.state, "open");
});

test("open limit accepts eight sessions and rejects a ninth batch before any runner open", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  const accepted = await manager.enqueue(requests(8), profiles, defaults);
  await assert.rejects(manager.enqueue(requests(1), profiles, defaults), /eight open sessions/i);

  assert.equal(accepted.length, 8);
  assert.equal(manager.list().length, 8);
  assert.equal(runner.openCalls.length, 8);
});

test("open session failure marks only that session failed and releases its open capacity", async () => {
  const runner = new ControlledSessionRunner();
  runner.failNextOpen(new Error("child could not open"));
  const manager = new SubagentManager({ runner });

  const [failed, open] = await manager.enqueue(requests(2), profiles, defaults);
  const later = await manager.enqueue(requests(7), profiles, defaults);

  assert.equal(failed?.state, "failed");
  assert.equal(failed?.generation.state, "failed");
  assert.equal(failed?.errorMessage, "child could not open");
  assert.equal(open?.state, "open");
  assert.equal(later.length, 7);
  assert.equal(manager.list().filter((session) => session.state === "open").length, 8);
  assert.equal(runner.openCalls.length, 9);
});

test("snapshot APIs return independent structured clones", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  const observedTasks: string[] = [];
  manager.subscribe((sessions) => {
    if (sessions[0]) sessions[0].request.task = "mutated by a listener";
  });
  manager.subscribe((sessions) => observedTasks.push(sessions[0]?.request.task ?? "empty"));

  const [created] = await manager.enqueue(requests(1), profiles, defaults);
  assert.ok(created);
  const listed = manager.list();
  const fetched = manager.get(created.id);
  assert.ok(listed[0] && fetched);

  created.request.task = "mutated created";
  listed[0].profile.description = "mutated listed";
  fetched.generation.state = "failed";

  assert.equal(manager.get(created.id)?.request.task, "Task 1");
  assert.equal(manager.get(created.id)?.profile.description, "Reviews code");
  assert.equal(manager.get(created.id)?.generation.state, "queued");
  assert.equal(observedTasks.at(-1), "Task 1");
});
