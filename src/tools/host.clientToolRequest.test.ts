// The engine's client-tool protocol: `tool.register` groups, `client.tool.request`
// in, `client.tool.result` out on the same turn id.
//
// The agent can call this window's tools from any chat turn on any connected client, so
// the reply must echo the turn id of the request (not any thread this window has open),
// and a failing tool must come back as a result the model can read, never a thrown error.

import * as assert from "assert";

import { ConfigStore, type MementoLike } from "./configStore";
import {
  BUILTIN_GROUP,
  MCP_GROUP,
  ToolHost,
  assignWireIds,
  operationOf,
  type ToolFrameTransport,
} from "./host";
import { BUILTIN_TOOL_DEFINITIONS, ToolRegistry } from "./registry";
import type {
  ClientToolRequestFrame,
  ClientToolResultFrame,
  CodingTool,
  ToolContext,
  ToolDefinition,
  ToolRegisterFrame,
  ToolResultFrame,
} from "./types";
import { ToolExecutionError } from "./errors";

class InMemoryMemento implements MementoLike {
  private readonly store = new Map<string, string>();
  get<T>(key: string): T | undefined {
    const raw = this.store.get(key);
    return raw === undefined ? undefined : (JSON.parse(raw) as T);
  }
  update(key: string, value: unknown): PromiseLike<void> {
    if (value === undefined) {
      this.store.delete(key);
    } else {
      this.store.set(key, JSON.stringify(value));
    }
    return Promise.resolve();
  }
}

class RecordingTransport implements ToolFrameTransport {
  public readonly sent: Array<ToolRegisterFrame | ToolResultFrame | ClientToolResultFrame> = [];
  send(frame: ToolRegisterFrame | ToolResultFrame | ClientToolResultFrame): void {
    this.sent.push(frame);
  }
  isOpen(): boolean {
    return true;
  }
}

function makeHost(tools: CodingTool[]): { host: ToolHost; transport: RecordingTransport; registry: ToolRegistry } {
  const registry = new ToolRegistry(
    new ConfigStore(new InMemoryMemento(), new InMemoryMemento(), BUILTIN_TOOL_DEFINITIONS),
  );
  const transport = new RecordingTransport();
  const host = new ToolHost({
    registry,
    tools,
    transport,
    createContext: (signal: AbortSignal): ToolContext => ({ signal } as unknown as ToolContext),
  });
  return { host, transport, registry };
}

function request(toolName: string, args: unknown, requestId = "req-1", turnId = "turn-9"): ClientToolRequestFrame {
  return {
    v: 1,
    type: "client.tool.request",
    id: turnId,
    data: { request_id: requestId, tool_name: toolName, group: BUILTIN_GROUP, arguments: args },
  };
}

function mcpDefinition(id: string, description = "An MCP tool."): ToolDefinition {
  return {
    id,
    displayName: id,
    description,
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    category: "mcp",
    classification: "mutating",
    defaultEnabled: true,
    source: "mcp",
    serverId: "srv",
    serverLabel: "Server",
  };
}

describe("ToolHost: engine client-tool protocol", () => {
  it("answers a request with client.tool.result echoing the turn id and request id", async () => {
    const readFile: CodingTool = { id: "read_file", execute: async () => ({ content: "hello" }) };
    const { host, transport } = makeHost([readFile]);

    await host.handleRequest(request("read_file", { path: "a.txt" }));

    assert.strictEqual(transport.sent.length, 1);
    assert.deepStrictEqual(transport.sent[0], {
      v: 1,
      type: "client.tool.result",
      id: "turn-9",
      data: { request_id: "req-1", ok: true, result: "hello" },
    });
  });

  it("returns a tool failure to the agent as an error result and keeps going", async () => {
    const failing: CodingTool = {
      id: "read_file",
      execute: async () => {
        throw new ToolExecutionError({ kind: "out-of-scope", message: "Path escapes the workspace." });
      },
    };
    const { host, transport } = makeHost([failing]);

    await host.handleRequest(request("read_file", { path: "../x" }));
    await host.handleRequest(request("read_file", { path: "../y" }, "req-2"));

    assert.strictEqual(transport.sent.length, 2, "each request gets its own reply");
    const first = transport.sent[0] as ClientToolResultFrame;
    assert.strictEqual(first.type, "client.tool.result");
    assert.strictEqual(first.data.ok, false);
    assert.ok(first.data.ok === false && first.data.error.startsWith("out-of-scope:"));
  });

  it("answers an unknown tool with an error result", async () => {
    const { host, transport } = makeHost([]);
    await host.handleRequest(request("no_such_tool", {}));
    const reply = transport.sent[0] as ClientToolResultFrame;
    assert.strictEqual(reply.type, "client.tool.result");
    assert.ok(reply.data.ok === false && reply.data.error.startsWith("unknown-tool:"));
  });

  it("includes structured data and truncation in the result when present", async () => {
    const tool: CodingTool = {
      id: "read_file",
      execute: async () => ({ content: "abc", truncated: true, data: { bytes: 3 } }),
    };
    const { host, transport } = makeHost([tool]);
    await host.handleRequest(request("read_file", { path: "a" }));
    const reply = transport.sent[0] as ClientToolResultFrame;
    assert.deepStrictEqual(reply.data.ok === true && reply.data.result, {
      content: "abc",
      truncated: true,
      data: { bytes: 3 },
    });
  });

  it("ignores a request it cannot correlate (no ids) without throwing", async () => {
    const { host, transport } = makeHost([]);
    await host.handleRequest({ v: 1, type: "client.tool.request", id: "", data: { request_id: "", tool_name: "" } });
    assert.strictEqual(transport.sent.length, 0);
  });

  it("does not use the internal tool.result frame for engine requests", async () => {
    const tool: CodingTool = { id: "read_file", execute: async () => ({ content: "x" }) };
    const { host, transport } = makeHost([tool]);
    await host.handleRequest(request("read_file", { path: "a" }));
    assert.ok(transport.sent.every((frame) => frame.type !== "tool.result"));
  });
});

describe("ToolHost: tool.register groups", () => {
  it("registers built-ins as the vscode group with schema, operation and read_only", () => {
    const { host } = makeHost([]);
    const [builtin] = host.buildRegistrationFrames();
    assert.strictEqual(builtin.data.group, BUILTIN_GROUP);
    assert.ok(builtin.data.tools.length > 0);
    // run_terminal is off by default; run_tests is an enabled mutating tool.
    assert.ok(!builtin.data.tools.some((tool) => tool.id === "run_terminal"));
    const tests = builtin.data.tools.find((tool) => tool.id === "run_tests");
    assert.ok(tests, "run_tests is advertised");
    assert.strictEqual(tests.operation, "execute");
    assert.strictEqual(tests.read_only, false);
    const read = builtin.data.tools.find((tool) => tool.id === "read_file");
    assert.ok(read);
    assert.strictEqual(read.operation, "read");
    assert.strictEqual(read.read_only, true);
    for (const tool of builtin.data.tools) {
      assert.strictEqual(tool.input_schema.type, "object");
      assert.match(tool.id, /^[A-Za-z][A-Za-z0-9_.\-]{0,63}$/);
    }
  });

  it("registers MCP tools in their own group, with ids the engine accepts", () => {
    const { host, registry } = makeHost([]);
    registry.updateDynamicTools([
      mcpDefinition("mcp.my server.do thing"),
      mcpDefinition("mcp.my server.do_thing"),
      mcpDefinition("mcp.srv.ok"),
    ]);

    const [, mcp] = host.buildRegistrationFrames();
    assert.strictEqual(mcp.data.group, MCP_GROUP);
    assert.strictEqual(mcp.data.tools.length, 3);
    const ids = mcp.data.tools.map((tool) => tool.id);
    assert.strictEqual(new Set(ids).size, ids.length, "wire ids are unique");
    for (const id of ids) {
      assert.match(id, /^[A-Za-z][A-Za-z0-9_.\-]{0,63}$/);
    }
    assert.ok(mcp.data.tools.every((tool) => tool.operation === "execute"));
  });

  it("maps a sanitised wire id back to the registry id when a request arrives", async () => {
    const seen: string[] = [];
    const mcpTool: CodingTool = {
      id: "mcp.my server.do thing",
      execute: async () => {
        seen.push("ran");
        return { content: "done" };
      },
    };
    const { host, transport, registry } = makeHost([]);
    registry.updateDynamicTools([mcpDefinition("mcp.my server.do thing")]);
    host.setDynamicTools([mcpTool]);

    const wireId = [...assignWireIds(registry.enabledDefinitions()).entries()].find(
      ([id]) => id === "mcp.my server.do thing",
    )?.[1];
    assert.ok(wireId);
    await host.handleRequest({ ...request(wireId, { q: "x" }), data: { ...request(wireId, { q: "x" }).data, group: MCP_GROUP } });

    assert.deepStrictEqual(seen, ["ran"]);
    assert.ok((transport.sent[0] as ClientToolResultFrame).data.ok);
  });

  it("sends an empty MCP group so removed servers disappear from the engine", () => {
    const { host } = makeHost([]);
    const frames = host.buildRegistrationFrames();
    assert.strictEqual(frames[1].data.group, MCP_GROUP);
    assert.deepStrictEqual(frames[1].data.tools, []);
  });

  it("classifies mutating built-ins into the engine's operations", () => {
    const byId = (id: string): ToolDefinition => {
      const def = BUILTIN_TOOL_DEFINITIONS.find((d) => d.id === id);
      assert.ok(def, id);
      return def;
    };
    assert.strictEqual(operationOf(byId("create_file")), "create");
    assert.strictEqual(operationOf(byId("edit_file")), "update");
    assert.strictEqual(operationOf(byId("run_tests")), "execute");
  });
});
