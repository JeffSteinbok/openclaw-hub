import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, expect, it, vi } from "vitest";
import { serviceCall } from "../../../plugins/homeassistant/src/handlers.js";
import { parseConfig } from "../src/config.js";
import { OpenClawGateway, type DeviceStore } from "../src/gateway.js";
import { registerTools } from "../src/tools.js";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@openclaw/gateway-client", async (load) => {
  const actual = await load<typeof import("@openclaw/gateway-client")>();
  return {
    ...actual,
    GatewayClient: class {
      constructor(private readonly opts: { onHelloOk: () => void }) {}
      start() { queueMicrotask(this.opts.onHelloOk); }
      request = rpc;
    },
  };
});

const entity_id = "switch.christmas_tree_switch";
const config = parseConfig({
  name: "test",

  agent: "external",
  tools: [{
    name: "control_house", kind: "change", description: "Control the house",
    ask: { prompt: "Request: {request}" },
    params: {
      request: { type: "string", optional: true },
      entity_id: { type: "enum", optional: true, values: [entity_id] },
      action: { type: "enum", optional: true, values: ["turn_on", "turn_off"] },
    },
  }],
});

type ToolArgs = { domain: string; service: string; entity_id: string };
type RpcArgs = { name: string; agentId: string; args: ToolArgs };
type RpcOptions = { timeoutMs: number; onSent: () => void };

async function call(action: "turn_on" | "turn_off") {
  const gateway = new OpenClawGateway({
    url: "ws://127.0.0.1:1",
    store: { loadOrCreateIdentity: () => ({}) } as DeviceStore,
  });
  const mcp = new McpServer({ name: "test", version: "1" });
  const client = new Client({ name: "test", version: "1" });
  registerTools(mcp, config, () => new Date(), {
    destinations: {},
    invoke: (...args) => gateway.invoke(...args),
    prepareInvoke: () => gateway.prepareInvoke(),
    ask: (...args) => gateway.ask(...args),
    send: async () => { throw new Error("unexpected send"); },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await client.callTool({ name: "control_house", arguments: { entity_id, action } });
  } finally {
    await client.close();
    await mcp.close();
  }
}

const toolReply = (details: unknown) => ({ ok: true, output: { details } });

afterEach(() => {
  rpc.mockReset();
  vi.useRealTimers();
});

it.each(["turn_on", "turn_off"] as const)("does one %s and reads through the HA plugin's empty-result path", async (action) => {
  const state = action === "turn_on" ? "on" : "off";
  const requests: string[] = [];
  const ha = createServer(async (request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.setHeader("Content-Type", "application/json");
    if (request.method === "POST") {
      const chunks = await Array.fromAsync(request);
      expect(JSON.parse(Buffer.concat(chunks).toString())).toEqual({ entity_id });
      response.end("[]");
    } else {
      response.end(JSON.stringify({ entity_id, state, attributes: {}, last_updated: new Date().toISOString() }));
    }
  });
  await new Promise<void>((resolve) => ha.listen(0, "127.0.0.1", resolve));
  const server = `http://127.0.0.1:${(ha.address() as AddressInfo).port}`;
  rpc.mockImplementation(async (method: string, params: RpcArgs, opts: RpcOptions) => {
    expect(method).toBe("tools.invoke");
    expect(params).toMatchObject({ agentId: "external", name: "hass_service_call", args: { domain: "switch", service: action, entity_id } });
    expect(opts.timeoutMs).toBe(2500);
    return toolReply(await serviceCall({ server, token: "", captureDir: "" }, params.args));
  });
  try {
    expect(await call(action)).toMatchObject({ isError: false, content: [{ text: `verified ${state}` }] });
    expect(requests).toEqual([`POST /api/services/switch/${action}`, `GET /api/states/${entity_id}`]);
    expect(rpc).toHaveBeenCalledTimes(1);
  } finally {
    ha.close();
  }
});

it("ignores changed-entity echoes and polls exact state through delayed convergence", async () => {
  const read = (id: string, state: string) => toolReply({ output: { entity_id: id, state } });
  rpc.mockResolvedValueOnce(toolReply({ output: [{ entity_id, state: "on" }] }))
    .mockResolvedValueOnce(read("switch.other", "on"))
    .mockResolvedValueOnce(read(entity_id, "unavailable"))
    .mockResolvedValueOnce(read(entity_id, "off"))
    .mockResolvedValueOnce(read(entity_id, "on"));
  expect(await call("turn_on")).toMatchObject({ isError: false, content: [{ text: "verified on" }] });
  expect(rpc.mock.calls.map(([method, params]) => [method, params.agentId, params.name])).toEqual([
    ["tools.invoke", "external", "hass_service_call"],
    ...Array.from({ length: 4 }, () => ["tools.invoke", "external", "hass_state_get"]),
  ]);
  let previous = 2500;
  for (const [, params, opts] of rpc.mock.calls.slice(1)) {
    expect(params.args).toEqual({ entity_id });
    expect(opts.timeoutMs).toBeLessThan(previous);
    expect(opts.timeoutMs).toBeGreaterThan(0);
    previous = opts.timeoutMs;
  }
});

it("reads a stale service observation and verifies an already-correct state", async () => {
  rpc.mockResolvedValueOnce(toolReply({ output: [], states: [{ entity_id, state: "off", updated: false }] }))
    .mockResolvedValueOnce(toolReply({ output: { entity_id, state: "off" } }));
  expect(await call("turn_off")).toMatchObject({ isError: false, content: [{ text: "verified off" }] });
  expect(rpc).toHaveBeenCalledTimes(2);
});

it("never replays or falls back when the write RPC times out after send", async () => {
  rpc.mockImplementationOnce(async (_method, _params, opts: RpcOptions) => {
    opts.onSent();
    throw new Error("timeout");
  });
  expect(await call("turn_on")).toMatchObject({ isError: true, content: [{ text: "command sent; state unconfirmed" }] });
  expect(rpc).toHaveBeenCalledTimes(1);
});

it("reports unconfirmed when the read RPC times out after a write", async () => {
  rpc.mockResolvedValueOnce(toolReply({ output: [] })).mockRejectedValueOnce(new Error("timeout"));
  expect(await call("turn_on")).toMatchObject({ isError: true, content: [{ text: "command sent; state unconfirmed" }] });
  expect(rpc.mock.calls.map(([, params]) => params.name)).toEqual(["hass_service_call", "hass_state_get"]);
});

it("surfaces an explicit Gateway guard refusal without issuing a read", async () => {
  rpc.mockResolvedValueOnce({ ok: false, error: { message: "hass-guard: rejected by policy" } });
  expect(await call("turn_on")).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("hass-guard") }] });
  expect(rpc).toHaveBeenCalledTimes(1);
});

it("reports a Home Assistant HTTP failure without claiming the switch state", async () => {
  const ha = createServer((_request, response) => {
    response.writeHead(503).end();
  });
  await new Promise<void>((resolve) => ha.listen(0, "127.0.0.1", resolve));
  const server = `http://127.0.0.1:${(ha.address() as AddressInfo).port}`;
  rpc.mockImplementationOnce(async (_method, params: RpcArgs) =>
    toolReply(await serviceCall({ server, token: "", captureDir: "" }, params.args)),
  );
  try {
    expect(await call("turn_off")).toMatchObject({ isError: true, content: [{ text: "Home Assistant did not confirm the command." }] });
    expect(rpc).toHaveBeenCalledTimes(1);
  } finally {
    ha.close();
  }
});

it("ends polling within the shared deadline when the switch never converges", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  rpc.mockResolvedValueOnce(toolReply({ output: [] }))
    .mockResolvedValue(toolReply({ output: { entity_id, state: "unknown" } }));
  const result = call("turn_on");
  await vi.advanceTimersByTimeAsync(2500);
  expect(await result).toMatchObject({ isError: true, content: [{ text: "command sent; state unconfirmed" }] });
  const writes = rpc.mock.calls.filter(([, params]) => params.name === "hass_service_call");
  expect(writes).toHaveLength(1);
  expect(rpc.mock.calls.at(-1)?.[2].timeoutMs).toBe(100);
});
