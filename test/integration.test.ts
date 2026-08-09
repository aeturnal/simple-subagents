import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { discoverAgents } from "../src/agents.ts";
import { getChildLaunchToolAllowlist } from "../src/profile-capabilities.ts";
import { PiRpcSessionRunner } from "../src/session-runner.ts";
import { SubagentManager } from "../src/subagent-manager.ts";

const GENERATION_TIMEOUT_MS = 75_000;
const integrationEnabled = process.env.SIMPLE_SUBAGENTS_INTEGRATION === "1";

const genericBuiltinProfile = async (cwd: string) => {
  const { agents } = await discoverAgents(join(cwd, ".missing-agents"));
  const profile = agents.find((candidate) => candidate.name === "generic" && candidate.source === "builtin");
  assert.ok(profile, "Expected the built-in generic agent profile");
  return profile;
};

const assertCompletedGeneration = async (manager: SubagentManager, id: string, generation: number): Promise<void> => {
  const wait = await manager.waitFor({ ids: [id], until: "all", timeoutMs: GENERATION_TIMEOUT_MS });
  assert.equal(
    wait.outcome,
    "completed",
    `Generation ${generation} did not finish within ${GENERATION_TIMEOUT_MS}ms: ${JSON.stringify(wait.jobs)}`,
  );
  assert.equal(
    manager.get(id)?.generation.state,
    "completed",
    `Generation ${generation} ended in ${manager.get(id)?.generation.state ?? "a missing session"}`,
  );
};

test("Task36 read-only child allowlist permits only read tools and controlled reporting", () => {
  const tools = getChildLaunchToolAllowlist({
    name: "generic",
    description: "Generic coding agent",
    systemPrompt: "You are a helpful coding agent.",
    source: "builtin",
  }, "read-only");

  assert.deepEqual(tools, ["read", "grep", "find", "ls", "subagent_report"]);
  for (const forbidden of ["bash", "edit", "write"]) {
    assert.equal(tools.includes(forbidden), false, `Read-only child allowlist must exclude ${forbidden}`);
  }
});

test(
  "Task36 preserves a real child session context across a collected follow-up",
  { skip: integrationEnabled ? false : "Set SIMPLE_SUBAGENTS_INTEGRATION=1 to run this real Pi integration test", timeout: 240_000 },
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "simple-subagents-task36-"));
    const token = randomUUID();
    const manager = new SubagentManager({
      // Tests run under tsx, not the Pi executable. Use Pi from PATH while leaving its model selection unset.
      runner: new PiRpcSessionRunner({ fileExists: () => false }),
    });
    let sessionId: string | undefined;

    try {
      writeFileSync(join(cwd, "answer.txt"), token, "utf8");
      const profile = await genericBuiltinProfile(cwd);
      const [session] = await manager.enqueue(
        [{
          task: "Use the read tool to read the exact contents of answer.txt. Remember those contents and reply with them exactly.",
          agent: profile.name,
          writeAccess: false,
          cwd,
        }],
        new Map([[profile.name, profile]]),
        { cwd },
      );
      assert.ok(session, "Expected the manager to create one child session");
      sessionId = session.id;

      await assertCompletedGeneration(manager, sessionId, 1);
      const firstPeek = manager.peekReadyResult(sessionId);
      assert.equal(firstPeek.generation.number, 1, "First result must belong to generation 1");
      assert.ok(firstPeek.generation.result?.output?.includes(token), "Generation 1 did not return the contents read from answer.txt");
      const firstCollected = manager.collect(sessionId);
      assert.equal(firstCollected.id, sessionId, "Collection must retain the original child session ID");
      assert.ok(firstCollected.generation.result?.output?.includes(token), "Collected generation 1 result did not contain the contents read from answer.txt");

      rmSync(join(cwd, "answer.txt"));
      await manager.send(sessionId, "Without using tools or reading files, repeat the exact file contents you remembered.");

      await assertCompletedGeneration(manager, sessionId, 2);
      const secondPeek = manager.peekReadyResult(sessionId);
      assert.equal(secondPeek.id, sessionId, "Follow-up must use the original persistent child session");
      assert.equal(secondPeek.generation.number, 2, "Follow-up must create generation 2 on the same child");
      assert.ok(secondPeek.generation.result?.output?.includes(token), "Generation 2 did not remember the contents after answer.txt was removed");
      const secondCollected = manager.collect(sessionId);
      assert.equal(secondCollected.id, sessionId, "Collected generation 2 must retain the original child session ID");
      assert.equal(secondCollected.generation.number, 2, "Collected follow-up must be generation 2");
      assert.ok(secondCollected.generation.result?.output?.includes(token), "Collected generation 2 result did not contain the remembered contents");
      assert.equal(manager.get(sessionId)?.state, "open", "Collecting a result must leave the persistent child session open");
      assert.equal(manager.hasOpenChildren(), true, "The persistent child must remain open until explicitly closed");
    } finally {
      try {
        if (sessionId) {
          const closed = await manager.close(sessionId);
          assert.equal(closed.state, "closed", "Explicit close must close the persistent child session");
          assert.equal(manager.get(sessionId)?.state, "closed", "Manager must report the child session as closed");
        }
        assert.equal(manager.hasOpenChildren(), false, "No child process may remain open after integration cleanup");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  },
);
