// Engine tool approvals answered from the in-chat card.

import * as assert from "assert";

import type { ApprovalPrompt, ConfirmationOutcome } from "../tools/approvalManager";
import {
  EngineApprovalBridge,
  EngineApprovalLedger,
  describeTarget,
  toolIdFromEngineName,
  type EngineDecision,
} from "./approvalBridge";
import { normalizeMessageEvent } from "./eventShapes";

function makeBridge(outcome: ConfirmationOutcome | Error) {
  const prompts: ApprovalPrompt[] = [];
  const responses: Array<{ turnId: string | undefined; approvalId: string; decision: EngineDecision }> = [];
  const ledger = new EngineApprovalLedger();
  const bridge = new EngineApprovalBridge({
    confirm: async (prompt) => {
      prompts.push(prompt);
      if (outcome instanceof Error) {
        throw outcome;
      }
      return outcome;
    },
    respond: (turnId, approvalId, decision) => responses.push({ turnId, approvalId, decision }),
    ledger,
  });
  return { bridge, prompts, responses, ledger };
}

const request = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  type: "tool.approval.request",
  id: "turn-1",
  data: {
    approval_id: "ap-1",
    thread_uuid: "th-1",
    tool_name: "vscode__run_terminal",
    arguments: { command: "npm test" },
    can_remember: true,
    operation: "update",
    ...overrides,
  },
});

describe("EngineApprovalBridge", () => {
  it("shows the command and answers approve on the request's turn id", async () => {
    const { bridge, prompts, responses } = makeBridge("approve");
    await bridge.handleRequest(request());
    assert.strictEqual(prompts[0].target, "npm test");
    assert.deepStrictEqual(responses, [{ turnId: "turn-1", approvalId: "ap-1", decision: "approve" }]);
  });

  it("maps decline to deny", async () => {
    const { bridge, responses } = makeBridge("decline");
    await bridge.handleRequest(request());
    assert.strictEqual(responses[0].decision, "deny");
  });

  it("only sends approve_always when the engine can remember it", async () => {
    const remembered = makeBridge("approve-for-session");
    await remembered.bridge.handleRequest(request());
    assert.strictEqual(remembered.responses[0].decision, "approve_always");

    const notRemembered = makeBridge("approve-for-session");
    await notRemembered.bridge.handleRequest(request({ can_remember: false }));
    assert.strictEqual(notRemembered.responses[0].decision, "approve");
  });

  it("denies, rather than hanging the turn, when the prompt cannot be shown", async () => {
    const { bridge, responses } = makeBridge(new Error("webview gone"));
    await bridge.handleRequest(request());
    assert.strictEqual(responses[0].decision, "deny");
  });

  it("ignores a malformed request", async () => {
    const { bridge, responses } = makeBridge("approve");
    await bridge.handleRequest({ v: 1, type: "tool.approval.request", data: {} });
    assert.strictEqual(responses.length, 0);
  });

  it("records an approval so the local terminal check does not ask again", async () => {
    const { bridge, ledger } = makeBridge("approve");
    await bridge.handleRequest(request());
    assert.strictEqual(ledger.consume("run_terminal", { command: "npm test" }), true);
    assert.strictEqual(ledger.consume("run_terminal", { command: "npm test" }), false, "one approval covers one call");
  });

  it("does not record a denial", async () => {
    const { bridge, ledger } = makeBridge("decline");
    await bridge.handleRequest(request());
    assert.strictEqual(ledger.consume("run_terminal", { command: "npm test" }), false);
  });
});

describe("EngineApprovalLedger", () => {
  it("does not let an approval cover a different command", () => {
    const ledger = new EngineApprovalLedger();
    ledger.record("vscode__run_terminal", { command: "npm test" });
    assert.strictEqual(ledger.consume("run_terminal", { command: "rm -rf ." }), false);
  });

  it("matches a terminal call on its command even when the engine sent extra arguments", () => {
    const ledger = new EngineApprovalLedger();
    ledger.record("vscode__run_terminal", { command: "ls", cwd: "src" });
    assert.strictEqual(ledger.consume("run_terminal", { command: "ls" }), true);
  });

  it("expires old approvals", () => {
    let now = 1_000;
    const ledger = new EngineApprovalLedger(() => now);
    ledger.record("vscode__run_terminal", { command: "ls" });
    now += 10 * 60_000;
    assert.strictEqual(ledger.consume("run_terminal", { command: "ls" }), false);
  });
});

describe("approval helpers", () => {
  it("extracts the tool id from an engine tool name", () => {
    assert.strictEqual(toolIdFromEngineName("vscode__read_file"), "read_file");
    assert.strictEqual(toolIdFromEngineName("vscode_mcp__mcp.a.b"), "mcp.a.b");
    assert.strictEqual(toolIdFromEngineName("plain"), "plain");
  });

  it("describes a call by its command, path, or arguments", () => {
    assert.strictEqual(describeTarget({ command: "git status" }), "git status");
    assert.strictEqual(describeTarget({ path: "src/a.ts", content: "x" }), "src/a.ts");
    assert.strictEqual(describeTarget({}), "(no arguments)");
    assert.strictEqual(describeTarget({ q: 1 }), '{"q":1}');
    assert.ok(describeTarget({ command: "x".repeat(5_000) }).length <= 600);
  });
});

describe("normalizeMessageEvent", () => {
  it("reads the engine's camelCase event", () => {
    assert.deepStrictEqual(
      normalizeMessageEvent({ messageId: "m1", threadId: "t1", role: "user", content: "hi" }),
      { uuid: "m1", thread_uuid: "t1", role: "user", content: "hi" },
    );
  });

  it("still reads the REST row shape", () => {
    assert.deepStrictEqual(
      normalizeMessageEvent({ uuid: "m1", thread_uuid: "t1", role: "assistant", content: "yo" }),
      { uuid: "m1", thread_uuid: "t1", role: "assistant", content: "yo" },
    );
  });

  it("rejects an event that names no thread", () => {
    assert.strictEqual(normalizeMessageEvent({ messageId: "m1" }), undefined);
    assert.strictEqual(normalizeMessageEvent(undefined), undefined);
  });
});
