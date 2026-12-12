// Engine tool approvals, answered from the chat view.
//
// The engine decides which tool calls need a human (its approval settings are shared
// by every client). When one does, it sends `tool.approval.request` to the client that
// is driving the turn and waits for `tool.approval.response`. This bridge turns that
// request into the extension's in-chat confirmation card and sends the answer back.
//
// An approved call to one of THIS window's tools then reaches the local terminal
// approval check as well. The user has just seen and approved the exact command, so the
// bridge records the approval in a short-lived ledger and the local check consumes it
// instead of asking a second time.
//
// Nothing here imports `vscode`.

import type { ApprovalPrompt, ConfirmationOutcome } from "../tools/approvalManager";
import type { WSFrame } from "./types";

/** `data` of a `tool.approval.request` frame. */
export interface ApprovalRequestData {
  readonly approval_id: string;
  readonly thread_uuid?: string;
  readonly tool_name: string;
  readonly arguments?: unknown;
  /** Whether the engine can remember an "always allow" for this tool. */
  readonly can_remember?: boolean;
  readonly operation?: string;
}

/** What the user chose, in the engine's vocabulary. */
export type EngineDecision = "approve" | "approve_always" | "deny";

/** How long an approval stays valid for the local check to consume. */
const LEDGER_TTL_MS = 5 * 60_000;

/** The engine names a client tool `<group>__<id>`; return the `<id>` part. */
export function toolIdFromEngineName(engineName: string): string {
  const at = engineName.indexOf("__");
  return at >= 0 ? engineName.slice(at + 2) : engineName;
}

/** Same sanitising the engine applies to a tool id when it builds the tool name. */
function sanitize(id: string): string {
  return id.replace(/[^A-Za-z0-9_]/g, "_");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Approvals the user granted through the engine prompt, awaiting the local check. */
export class EngineApprovalLedger {
  private readonly entries: Array<{
    readonly id: string;
    readonly args: unknown;
    readonly expires: number;
  }> = [];

  public constructor(private readonly now: () => number = Date.now) {}

  /** Remember that the user approved `engineName` with `args`. */
  public record(engineName: string, args: unknown): void {
    this.prune();
    this.entries.push({
      id: sanitize(toolIdFromEngineName(engineName)),
      args,
      expires: this.now() + LEDGER_TTL_MS,
    });
  }

  /**
   * Whether the user already approved this exact call through the engine prompt. A
   * match is consumed, so one approval covers one call. Terminal tools are matched on
   * their `command`, the only argument the local check sees.
   */
  public consume(toolId: string, input: unknown): boolean {
    this.prune();
    const wanted = sanitize(toolId);
    const command = commandOf(input);
    const index = this.entries.findIndex((entry) => {
      if (entry.id !== wanted) {
        return false;
      }
      const approved = commandOf(entry.args);
      return command !== undefined && approved !== undefined
        ? command === approved
        : stableStringify(entry.args) === stableStringify(input);
    });
    if (index < 0) {
      return false;
    }
    this.entries.splice(index, 1);
    return true;
  }

  private prune(): void {
    const now = this.now();
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      if (this.entries[i].expires <= now) {
        this.entries.splice(i, 1);
      }
    }
  }
}

function commandOf(value: unknown): string | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const command = (value as Record<string, unknown>).command;
    return typeof command === "string" ? command : undefined;
  }
  return undefined;
}

/** Longest argument summary shown in the prompt. */
const TARGET_MAX_CHARS = 600;

/** A short, readable description of what the call will do, for the prompt's target line. */
export function describeTarget(args: unknown): string {
  if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    for (const key of ["command", "path", "url", "query"]) {
      const value = record[key];
      if (typeof value === "string" && value.length > 0) {
        return clip(value);
      }
    }
  }
  const text = stableStringify(args ?? {});
  return text === "{}" ? "(no arguments)" : clip(text);
}

function clip(text: string): string {
  return text.length > TARGET_MAX_CHARS ? `${text.slice(0, TARGET_MAX_CHARS - 1)}…` : text;
}

/** Collaborators, injected so the bridge runs outside the extension host. */
export interface EngineApprovalBridgeOptions {
  /** Show the in-chat confirmation card and resolve with the user's choice. */
  readonly confirm: (prompt: ApprovalPrompt) => Promise<ConfirmationOutcome>;
  /** Send `tool.approval.response` back to the engine. */
  readonly respond: (
    turnId: string | undefined,
    approvalId: string,
    decision: EngineDecision,
  ) => void;
  readonly ledger: EngineApprovalLedger;
}

/** Answers `tool.approval.request` frames from the engine. */
export class EngineApprovalBridge {
  public constructor(private readonly options: EngineApprovalBridgeOptions) {}

  /**
   * Handle a `tool.approval.request` frame. Resolves once the user has answered and
   * the answer was sent. A failure to show the prompt denies the call: it is returned
   * to the agent as a refusal, and the turn carries on.
   */
  public async handleRequest(frame: WSFrame): Promise<void> {
    const data = frame.data as Partial<ApprovalRequestData> | undefined;
    const approvalId = data?.approval_id;
    const toolName = data?.tool_name;
    if (typeof approvalId !== "string" || typeof toolName !== "string") {
      return;
    }
    let outcome: ConfirmationOutcome;
    try {
      outcome = await this.options.confirm({
        toolId: toolName,
        toolName: toolIdFromEngineName(toolName).replace(/_/g, " "),
        target: describeTarget(data?.arguments),
        affectedResources: [],
        decomposed: true,
      });
    } catch {
      outcome = "decline";
    }
    if (outcome === "decline") {
      this.options.respond(frame.id, approvalId, "deny");
      return;
    }
    this.options.ledger.record(toolName, data?.arguments);
    const remember = outcome === "approve-for-session" && data?.can_remember === true;
    this.options.respond(frame.id, approvalId, remember ? "approve_always" : "approve");
  }
}
