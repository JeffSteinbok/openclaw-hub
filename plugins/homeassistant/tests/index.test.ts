/**
 * Tests for the Home Assistant plugin native TS implementation.
 *
 * Mocks Node's http module to avoid real network calls.
 * Covers: tool registration, parameter validation, entity shaping,
 * service calls, logbook filtering, camera listing, and error handling.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import http from "node:http";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { DEFAULT_COLLAGE_CAMERAS, recheck } from "../src/handlers.js";

beforeEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// HTTP mock helpers
// ---------------------------------------------------------------------------

function makeMockHttpRequest(body: string, statusCode = 200) {
  const res = new EventEmitter() as NodeJS.EventEmitter & { statusCode: number };
  res.statusCode = statusCode;
  const req = new EventEmitter() as NodeJS.EventEmitter & {
    destroy: () => void;
    end: () => void;
    write: () => void;
  };
  req.destroy = vi.fn();
  req.end = vi.fn();
  req.write = vi.fn();

  const flush = () => {
    res.emit("data", Buffer.from(body));
    res.emit("end");
  };

  return { res, req, flush };
}

// ---------------------------------------------------------------------------
// Tool registration harness
// ---------------------------------------------------------------------------

interface ToolDef {
  name: string;
  description: string;
  parameters: unknown;
  execute: (id: string, params: Record<string, unknown>) => Promise<unknown>;
}

function makeApi(config: Record<string, unknown> = {}) {
  const tools: Record<string, ToolDef> = {};
  return {
    pluginConfig: config,
    registerTool(tool: unknown) {
      const t = tool as ToolDef;
      tools[t.name] = t;
    },
    tools,
  };
}

async function loadPlugin(config: Record<string, unknown> = {}) {
  const { createEntry } = await import("../src/index.js");
  const entry = createEntry();
  const api = makeApi({ server: "http://ha.example.test:8123", ...config });
  entry.register(api);
  return { entry, api };
}

function resultText(result: unknown): unknown {
  const text = (result as { content: Array<{ text: string }> }).content[0].text;
  return JSON.parse(text);
}

/** The full result (what code sees); content may be a compact view. */
function resultDetails(result: unknown): unknown {
  return (result as { details: unknown }).details;
}

/** What the model reads. */
function modelText(result: unknown): string {
  return (result as { content: Array<{ text: string }> }).content[0].text;
}

function mockHttp(body: string, statusCode = 200) {
  const mock = makeMockHttpRequest(body, statusCode);
  vi.spyOn(http, "request").mockImplementationOnce((_url, _opts, cb) => {
    if (cb) cb(mock.res as Parameters<typeof cb>[0]);
    setTimeout(mock.flush, 0);
    return mock.req as unknown as ReturnType<typeof http.request>;
  });
  return mock;
}

function mockHttpSequence(steps: Array<{
  body: string;
  statusCode?: number;
  inspect?: (request: { url: string; method: string; body: string }) => void;
}>) {
  function requestMethod(opts: unknown): string {
    if (typeof opts !== "object" || !opts || !("method" in opts)) return "";
    return String((opts as { method?: string }).method ?? "");
  }

  vi.spyOn(http, "request").mockImplementation((url, opts, cb) => {
    const step = steps.shift();
    if (!step) throw new Error("Unexpected HTTP request");

    const mock = makeMockHttpRequest(step.body, step.statusCode ?? 200);
    let requestBody = "";
    mock.req.write = vi.fn((chunk?: string | Buffer) => {
      if (typeof chunk === "string") requestBody += chunk;
      else if (chunk) requestBody += chunk.toString("utf8");
    });

    if (cb) cb(mock.res as Parameters<typeof cb>[0]);
    setTimeout(() => {
      step.inspect?.({
        url: String(url),
        method: requestMethod(opts),
        body: requestBody,
      });
      mock.flush();
    }, 0);
    return mock.req as unknown as ReturnType<typeof http.request>;
  });
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ENTITY_SUN = {
  entity_id: "sun.sun",
  state: "above_horizon",
  attributes: { friendly_name: "Sun", elevation: 45 },
  context: { id: "ctx-1" },
  last_changed: "2026-05-01T12:00:00Z",
};

const ENTITY_LIGHT = {
  entity_id: "light.living_room",
  state: "on",
  attributes: { friendly_name: "Living Room", brightness: 200 },
  context: { id: "ctx-2" },
};

const ENTITY_PERSON = {
  entity_id: "person.alice",
  state: "home",
  attributes: { friendly_name: "Alice" },
  context: { id: "ctx-3" },
};

const ENTITY_SPEAKER = {
  entity_id: "media_player.kitchen",
  state: "playing",
  attributes: {
    friendly_name: "Kitchen Speaker",
    volume_level: 0.5,
    is_volume_muted: false,
  },
  context: { id: "ctx-4" },
};

// ---------------------------------------------------------------------------
// Plugin registration
// ---------------------------------------------------------------------------

describe("plugin entry", () => {
  it("has correct id and name", async () => {
    const { entry } = await loadPlugin();
    expect(entry.id).toBe("homeassistant");
    expect(entry.name).toBe("Home Assistant");
  });

  it("registers all expected tools", async () => {
    const { api } = await loadPlugin();
    const names = Object.keys(api.tools).sort();
    expect(names).toEqual([
      "hass_automation_get",
      "hass_automation_list",
      "hass_automation_set",
      "hass_camera_collage",
      "hass_camera_list",
      "hass_camera_snapshot",
      "hass_event_list",
      "hass_logbook",
      "hass_lovelace_get",
      "hass_lovelace_set",
      "hass_notify",
      "hass_person_find",
      "hass_script_get",
      "hass_script_list",
      "hass_script_set",
      "hass_service_call",
      "hass_speaker_volume_get",
      "hass_speaker_volume_set",
      "hass_state_get",
      "hass_state_list",
    ]);
  });

  it("all tools have name, description, and parameters", async () => {
    const { api } = await loadPlugin();
    for (const tool of Object.values(api.tools)) {
      expect(typeof tool.name).toBe("string");
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.parameters).toBeDefined();
    }
  });
});

// ---------------------------------------------------------------------------
// hass_state_get
// ---------------------------------------------------------------------------

describe("hass_state_get", () => {
  it("returns error when entity_id is missing", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_state_get"].execute("id", {}));
    expect(data).toMatchObject({ error: expect.stringContaining("entity_id") });
  });

  it("strips context from response", async () => {
    const { api } = await loadPlugin();
    mockHttp(JSON.stringify(ENTITY_SUN));

    const data = resultText(await api.tools["hass_state_get"].execute("id", { entity_id: "sun.sun" })) as { output: Record<string, unknown> };
    expect(data.output.entity_id).toBe("sun.sun");
    expect(data.output.context).toBeUndefined();
    expect(data.output.state).toBe("above_horizon");
  });

  it("surfaces HTTP errors", async () => {
    const { api } = await loadPlugin();
    mockHttp("Not found", 404);

    const data = resultText(await api.tools["hass_state_get"].execute("id", { entity_id: "sensor.missing" }));
    expect(data).toHaveProperty("error");
  });
});

// ---------------------------------------------------------------------------
// hass_state_list
// ---------------------------------------------------------------------------

describe("hass_state_list", () => {
  it("returns per-domain counts, not entities, without domain or search", async () => {
    const { api } = await loadPlugin();
    const bedroom = { entity_id: "light.bedroom", state: "off", attributes: { friendly_name: "Bedroom" } };
    mockHttp(JSON.stringify([ENTITY_SUN, ENTITY_LIGHT, bedroom, ENTITY_PERSON]));

    const data = resultDetails(await api.tools["hass_state_list"].execute("id", {})) as Record<string, unknown>;
    expect(data.output).toBeUndefined();
    expect(data.total).toBe(4);
    expect(data.domains).toEqual([
      { domain: "light", count: 2 },
      { domain: "person", count: 1 },
      { domain: "sun", count: 1 },
    ]);
    expect(data.hint).toEqual(expect.stringContaining("domain"));
  });

  it("filters by several comma-separated domains", async () => {
    const { api } = await loadPlugin();
    mockHttp(JSON.stringify([ENTITY_SUN, ENTITY_LIGHT, ENTITY_PERSON]));

    const data = resultDetails(await api.tools["hass_state_list"].execute("id", { domain: "light, person" })) as { output: Array<{ entity_id: string }>; count: number };
    expect(data.output.map((e) => e.entity_id)).toEqual(["light.living_room", "person.alice"]);
  });

  it("searches friendly names and entity IDs, with or without a domain", async () => {
    const { api } = await loadPlugin();
    const bonusLight = { entity_id: "light.bonus_room_lights", state: "on", attributes: { friendly_name: "Ceiling" } };
    const bonusFan = { entity_id: "fan.loft", state: "off", attributes: { friendly_name: "Bonus Room Fan" } };
    const entities = JSON.stringify([ENTITY_LIGHT, bonusLight, bonusFan]);

    mockHttp(entities);
    const all = resultDetails(await api.tools["hass_state_list"].execute("id", { search: "Bonus Room" })) as { output: Array<{ entity_id: string }> };
    expect(all.output.map((e) => e.entity_id)).toEqual(["light.bonus_room_lights", "fan.loft"]);

    mockHttp(entities);
    const lights = resultDetails(await api.tools["hass_state_list"].execute("id", { domain: "light", search: "bonus room" })) as { output: Array<{ entity_id: string }> };
    expect(lights.output.map((e) => e.entity_id)).toEqual(["light.bonus_room_lights"]);
  });

  it("filters by domain", async () => {
    const { api } = await loadPlugin();
    mockHttp(JSON.stringify([ENTITY_SUN, ENTITY_LIGHT, ENTITY_PERSON]));

    const data = resultDetails(await api.tools["hass_state_list"].execute("id", { domain: "light" })) as { output: Array<{ entity_id: string }>; count: number };
    expect(data.count).toBe(1);
    expect(data.output[0].entity_id).toBe("light.living_room");
  });

  it("uses compact mode for domain filter with many results", async () => {
    const { api } = await loadPlugin();
    // Generate 101 light entities to trigger compact mode
    const entities = Array.from({ length: 101 }, (_, i) => ({
      entity_id: `light.room_${i}`,
      state: "on",
      attributes: { friendly_name: `Room ${i}` },
    }));
    mockHttp(JSON.stringify(entities));

    const data = resultDetails(await api.tools["hass_state_list"].execute("id", { domain: "light" })) as { output: Array<Record<string, unknown>> };
    // Compact mode: only entity_id, state, friendly_name
    const keys = Object.keys(data.output[0]);
    expect(keys).toContain("entity_id");
    expect(keys).toContain("state");
    expect(keys).not.toContain("last_changed");
  });
  it("shows the model one line per entity, with useful attributes; details keep everything", async () => {
    const { api } = await loadPlugin();
    const entities = [
      { entity_id: "light.kitchen", state: "on", attributes: { friendly_name: "Kitchen", brightness: 128, supported_color_modes: ["xy"], effect_list: ["a", "b"] } },
      { entity_id: "climate.home", state: "heat", attributes: { friendly_name: "Thermostat", current_temperature: 67.4, temperature: 66, hvac_modes: ["heat", "cool"] } },
      { entity_id: "sensor.outside", state: "52.1", attributes: { friendly_name: "Outside", unit_of_measurement: "°F" } },
    ];
    mockHttp(JSON.stringify(entities));
    const result = await api.tools["hass_state_list"].execute("id", { domain: "light,climate,sensor" });
    expect(modelText(result).split("\n")).toEqual([
      "3 entities",
      'light.kitchen "Kitchen": on (brightness 50%)',
      'climate.home "Thermostat": heat (current temperature 67.4, temperature 66)',
      'sensor.outside "Outside": 52.1 °F',
    ]);
    const details = resultDetails(result) as { output: Array<{ attributes: Record<string, unknown> }> };
    expect(details.output[0].attributes.supported_color_modes).toEqual(["xy"]);
  });

  it("leaves domain counts and errors as they are", async () => {
    const { api } = await loadPlugin();
    mockHttp(JSON.stringify([ENTITY_LIGHT]));
    expect(JSON.parse(modelText(await api.tools["hass_state_list"].execute("id", {})))).toHaveProperty("domains");
  });
});

// ---------------------------------------------------------------------------
// hass_service_call
// ---------------------------------------------------------------------------

describe("hass_service_call", () => {
  it("returns error when domain is missing", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_service_call"].execute("id", { service: "turn_on" }));
    expect(data).toMatchObject({ error: expect.stringContaining("domain") });
  });

  it("returns error when service is missing", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_service_call"].execute("id", { domain: "light" }));
    expect(data).toMatchObject({ error: expect.stringContaining("service") });
  });

  it("calls correct HA service endpoint", async () => {
    const { api } = await loadPlugin();
    let capturedUrl = "";
    const mock = makeMockHttpRequest(JSON.stringify([]));
    vi.spyOn(http, "request").mockImplementationOnce((url, _opts, cb) => {
      capturedUrl = url as string;
      if (cb) cb(mock.res as Parameters<typeof cb>[0]);
      setTimeout(mock.flush, 0);
      return mock.req as unknown as ReturnType<typeof http.request>;
    });

    await api.tools["hass_service_call"].execute("id", {
      domain: "light",
      service: "turn_on",
      entity_id: "light.living_room",
    });
    expect(capturedUrl).toContain("/api/services/light/turn_on");
  });

  describe("empty reply re-check", () => {
    beforeEach(() => {
      recheck.delayMs = 0;
    });
    const call = async (api: Awaited<ReturnType<typeof loadPlugin>>["api"], entity_id: string) =>
      resultText(await api.tools["hass_service_call"].execute("id", { domain: "light", service: "turn_on", entity_id })) as Record<string, unknown>;

    it("confirms an entity that updated after the reply", async () => {
      const { api } = await loadPlugin();
      const now = new Date().toISOString();
      mockHttpSequence([
        { body: JSON.stringify([]) },
        { body: JSON.stringify({ entity_id: "light.patio_lights", state: "on", last_updated: now }) },
      ]);
      const data = await call(api, "light.patio_lights");
      expect(data.warning).toBeUndefined();
      expect(data.states).toEqual([{ entity_id: "light.patio_lights", state: "on", updated: true }]);
    });

    it("warns when the entity has not updated since the call", async () => {
      const { api } = await loadPlugin();
      mockHttpSequence([
        { body: JSON.stringify([]) },
        { body: JSON.stringify({ entity_id: "light.patio_lights", state: "on", last_updated: "2026-01-01T00:00:00+00:00" }) },
      ]);
      const data = await call(api, "light.patio_lights");
      expect(data.warning).toEqual(expect.stringContaining("no update since the call: light.patio_lights is on"));
    });

    it("warns when the entity does not exist", async () => {
      const { api } = await loadPlugin();
      mockHttpSequence([
        { body: JSON.stringify([]) },
        { body: "Entity not found.", statusCode: 404 },
      ]);
      const data = await call(api, "light.does_not_exist");
      expect(data.warning).toEqual(expect.stringContaining("not found: light.does_not_exist"));
    });
  });

  it("has no warning when an entity changed", async () => {
    const { api } = await loadPlugin();
    mockHttp(JSON.stringify([ENTITY_LIGHT]));
    const data = resultText(await api.tools["hass_service_call"].execute("id", {
      domain: "light",
      service: "turn_on",
      entity_id: "light.living_room",
    })) as Record<string, unknown>;
    expect(data.warning).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// hass_lovelace_get
// ---------------------------------------------------------------------------

describe("hass_lovelace_get", () => {
  it("reads the default Lovelace config", async () => {
    const { api } = await loadPlugin();
    let capturedUrl = "";
    const mock = makeMockHttpRequest(JSON.stringify({ title: "Home", views: [] }));
    vi.spyOn(http, "request").mockImplementationOnce((url, _opts, cb) => {
      capturedUrl = url as string;
      if (cb) cb(mock.res as Parameters<typeof cb>[0]);
      setTimeout(mock.flush, 0);
      return mock.req as unknown as ReturnType<typeof http.request>;
    });

    const data = resultText(await api.tools["hass_lovelace_get"].execute("id", {})) as { output: Record<string, unknown> };
    expect(capturedUrl).toContain("/api/lovelace/config");
    expect(data.output.title).toBe("Home");
  });

  it("resolves dashboard title and returns a matching view", async () => {
    const { api } = await loadPlugin();
    const seenUrls: string[] = [];
    mockHttpSequence([
      {
        body: JSON.stringify([{ url_path: "system", title: "System" }]),
        inspect: ({ url }) => { seenUrls.push(url); },
      },
      {
        body: JSON.stringify({
          title: "System",
          views: [
            { title: "Matter", path: "matter", cards: [{ type: "entities" }] },
            { title: "Other", path: "other", cards: [] },
          ],
        }),
        inspect: ({ url }) => { seenUrls.push(url); },
      },
    ]);

    const data = resultText(await api.tools["hass_lovelace_get"].execute("id", {
      dashboard: "System",
      view: "Matter",
    })) as { dashboard: string; view: string; output: Record<string, unknown> };

    expect(seenUrls[0]).toContain("/api/lovelace/dashboards");
    expect(seenUrls[1]).toContain("/api/lovelace/system/config");
    expect(data.dashboard).toBe("system");
    expect(data.view).toBe("Matter");
    expect(data.output.path).toBe("matter");
  });
});

// ---------------------------------------------------------------------------
// hass_lovelace_set
// ---------------------------------------------------------------------------

describe("hass_lovelace_set", () => {
  it("returns error when config is missing", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_lovelace_set"].execute("id", {}));
    expect(data).toMatchObject({ error: expect.stringContaining("config") });
  });

  it("writes the default Lovelace config with PUT", async () => {
    const { api } = await loadPlugin();
    const seen: Array<{ url: string; method: string; body: string }> = [];
    mockHttpSequence([
      {
        body: JSON.stringify({ status: "ok" }),
        inspect: (request) => { seen.push(request); },
      },
    ]);

    const payload = { title: "Home", views: [{ title: "Matter", path: "matter" }] };
    const data = resultText(await api.tools["hass_lovelace_set"].execute("id", {
      config: payload,
    })) as { output: Record<string, unknown> };

    expect(seen).toHaveLength(1);
    expect(seen[0].url).toContain("/api/lovelace/config");
    expect(seen[0].method).toBe("PUT");
    expect(JSON.parse(seen[0].body)).toEqual(payload);
    expect(data.output.status).toBe("ok");
  });
});

// ---------------------------------------------------------------------------
// hass_automation_* / hass_script_*
// ---------------------------------------------------------------------------

const ENTITY_AUTOMATION = {
  entity_id: "automation.patio_lights",
  state: "on",
  attributes: { id: "1719755681387", friendly_name: "Patio Lights", last_triggered: "2026-10-01T00:00:00Z" },
  context: { id: "ctx-5" },
};

const ENTITY_SCRIPT = {
  entity_id: "script.bedtime",
  state: "off",
  attributes: { friendly_name: "Bedtime", last_triggered: null },
  context: { id: "ctx-6" },
};

describe("hass_automation_list / hass_script_list", () => {
  it("lists automations keyed by their config id", async () => {
    const { api } = await loadPlugin();
    mockHttp(JSON.stringify([ENTITY_AUTOMATION, ENTITY_SCRIPT, ENTITY_LIGHT]));
    const data = resultText(await api.tools["hass_automation_list"].execute("id", {})) as {
      output: Array<Record<string, unknown>>; count: number;
    };
    expect(data.count).toBe(1);
    expect(data.output[0]).toEqual({
      id: "1719755681387",
      entity_id: "automation.patio_lights",
      alias: "Patio Lights",
      state: "on",
      last_triggered: "2026-10-01T00:00:00Z",
    });
  });

  it("lists scripts keyed by their object id", async () => {
    const { api } = await loadPlugin();
    mockHttp(JSON.stringify([ENTITY_AUTOMATION, ENTITY_SCRIPT]));
    const data = resultText(await api.tools["hass_script_list"].execute("id", {})) as {
      output: Array<Record<string, unknown>>;
    };
    expect(data.output).toHaveLength(1);
    expect(data.output[0]).toMatchObject({ id: "bedtime", entity_id: "script.bedtime" });
  });
});

describe("hass_automation_get / hass_script_get", () => {
  it("returns error when id is missing", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_automation_get"].execute("id", {}));
    expect(data).toMatchObject({ error: expect.stringContaining("id") });
  });

  it("reads an automation by config id", async () => {
    const { api } = await loadPlugin();
    const seen: string[] = [];
    mockHttpSequence([
      { body: JSON.stringify({ id: "123", alias: "A" }), inspect: (r) => { seen.push(r.url); } },
    ]);
    const data = resultText(await api.tools["hass_automation_get"].execute("id", { id: "123" })) as {
      output: Record<string, unknown>; id: string;
    };
    expect(seen[0]).toContain("/api/config/automation/config/123");
    expect(data).toEqual({ output: { id: "123", alias: "A" }, id: "123" });
  });

  it("resolves an automation entity ID to its config id", async () => {
    const { api } = await loadPlugin();
    const seen: string[] = [];
    mockHttpSequence([
      { body: JSON.stringify(ENTITY_AUTOMATION), inspect: (r) => { seen.push(r.url); } },
      { body: JSON.stringify({ alias: "Patio Lights" }), inspect: (r) => { seen.push(r.url); } },
    ]);
    const data = resultText(await api.tools["hass_automation_get"].execute("id", {
      id: "automation.patio_lights",
    })) as { id: string };
    expect(seen[0]).toContain("/api/states/automation.patio_lights");
    expect(seen[1]).toContain("/api/config/automation/config/1719755681387");
    expect(data.id).toBe("1719755681387");
  });

  it("strips the script. prefix without a lookup", async () => {
    const { api } = await loadPlugin();
    const seen: string[] = [];
    mockHttpSequence([
      { body: JSON.stringify({ alias: "Bedtime", sequence: [] }), inspect: (r) => { seen.push(r.url); } },
    ]);
    await api.tools["hass_script_get"].execute("id", { id: "script.bedtime" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("/api/config/script/config/bedtime");
  });

  it("surfaces HTTP errors such as a non-admin token", async () => {
    const { api } = await loadPlugin();
    mockHttp("401: Unauthorized", 401);
    const data = resultText(await api.tools["hass_script_get"].execute("id", { id: "bedtime" }));
    expect(data).toMatchObject({ error: expect.stringContaining("401") });
  });
});

describe("hass_automation_set / hass_script_set", () => {
  it("returns error when config is missing", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_automation_set"].execute("id", { id: "123" }));
    expect(data).toMatchObject({ error: expect.stringContaining("config") });
  });

  it("writes an automation config with POST", async () => {
    const { api } = await loadPlugin();
    const seen: Array<{ url: string; method: string; body: string }> = [];
    mockHttpSequence([
      { body: JSON.stringify({ result: "ok" }), inspect: (r) => { seen.push(r); } },
    ]);
    const payload = { alias: "A", triggers: [], actions: [] };
    const data = resultText(await api.tools["hass_automation_set"].execute("id", {
      id: "123",
      config: payload,
    })) as { output: Record<string, unknown>; id: string };
    expect(seen[0].url).toContain("/api/config/automation/config/123");
    expect(seen[0].method).toBe("POST");
    expect(JSON.parse(seen[0].body)).toEqual(payload);
    expect(data).toEqual({ output: { result: "ok" }, id: "123" });
  });

  it("generates an id for a new automation", async () => {
    const { api } = await loadPlugin();
    const seen: string[] = [];
    mockHttpSequence([
      { body: JSON.stringify({ result: "ok" }), inspect: (r) => { seen.push(r.url); } },
    ]);
    const data = resultText(await api.tools["hass_automation_set"].execute("id", {
      config: { alias: "New" },
    })) as { id: string };
    expect(data.id).toMatch(/^\d+$/);
    expect(seen[0]).toContain(`/api/config/automation/config/${data.id}`);
  });

  it("requires an id for scripts", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_script_set"].execute("id", { config: { alias: "X" } }));
    expect(data).toMatchObject({ error: expect.stringContaining("id is required") });
  });
});

// ---------------------------------------------------------------------------
// hass_person_find
// ---------------------------------------------------------------------------

describe("hass_person_find", () => {
  it("returns error when neither name nor entity_id is provided", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_person_find"].execute("id", {}));
    expect(data).toMatchObject({ error: expect.stringContaining("required") });
  });

  it("finds person by name substring match", async () => {
    const { api } = await loadPlugin();
    mockHttp(JSON.stringify([ENTITY_SUN, ENTITY_LIGHT, ENTITY_PERSON]));

    const data = resultText(await api.tools["hass_person_find"].execute("id", { name: "alice" })) as { output: Array<{ entity_id: string }>; count: number };
    expect(data.count).toBe(1);
    expect(data.output[0].entity_id).toBe("person.alice");
  });

  it("returns empty when name not found", async () => {
    const { api } = await loadPlugin();
    mockHttp(JSON.stringify([ENTITY_SUN, ENTITY_LIGHT]));

    const data = resultText(await api.tools["hass_person_find"].execute("id", { name: "nobody" })) as { count: number };
    expect(data.count).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// hass_speaker_volume_get
// ---------------------------------------------------------------------------

describe("hass_speaker_volume_get", () => {
  it("returns single speaker by entity_id", async () => {
    const { api } = await loadPlugin();
    mockHttp(JSON.stringify(ENTITY_SPEAKER));

    const data = resultText(await api.tools["hass_speaker_volume_get"].execute("id", { entity_id: "media_player.kitchen" })) as { output: Record<string, unknown> };
    expect(data.output.entity_id).toBe("media_player.kitchen");
    expect(data.output.volume_level).toBe(0.5);
  });

  it("lists all speakers when no entity_id given", async () => {
    const { api } = await loadPlugin();
    mockHttp(JSON.stringify([ENTITY_SUN, ENTITY_SPEAKER]));

    const data = resultText(await api.tools["hass_speaker_volume_get"].execute("id", {})) as { count: number; output: unknown[] };
    expect(data.count).toBe(1);
    expect(Array.isArray(data.output)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// hass_speaker_volume_set
// ---------------------------------------------------------------------------

describe("hass_speaker_volume_set", () => {
  it("returns error when entity_id is missing", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_speaker_volume_set"].execute("id", { volume_level: 0.5 }));
    expect(data).toMatchObject({ error: expect.stringContaining("entity_id") });
  });

  it("returns error when volume_level is missing", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_speaker_volume_set"].execute("id", { entity_id: "media_player.kitchen" }));
    expect(data).toMatchObject({ error: expect.stringContaining("volume_level") });
  });

  it("returns error when volume_level > 1", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_speaker_volume_set"].execute("id", { entity_id: "media_player.kitchen", volume_level: 1.5 }));
    expect(data).toMatchObject({ error: expect.stringContaining("1.0") });
  });

  it("returns error when volume_level < 0", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_speaker_volume_set"].execute("id", { entity_id: "media_player.kitchen", volume_level: -0.1 }));
    expect(data).toMatchObject({ error: expect.stringContaining("0.0") });
  });

  it("calls volume_set service for valid input", async () => {
    const { api } = await loadPlugin();
    let capturedUrl = "";
    const mock = makeMockHttpRequest(JSON.stringify([]));
    vi.spyOn(http, "request").mockImplementationOnce((url, _opts, cb) => {
      capturedUrl = url as string;
      if (cb) cb(mock.res as Parameters<typeof cb>[0]);
      setTimeout(mock.flush, 0);
      return mock.req as unknown as ReturnType<typeof http.request>;
    });

    await api.tools["hass_speaker_volume_set"].execute("id", {
      entity_id: "media_player.kitchen",
      volume_level: 0.7,
    });
    expect(capturedUrl).toContain("/api/services/media_player/volume_set");
  });
});

// ---------------------------------------------------------------------------
// hass_notify
// ---------------------------------------------------------------------------

describe("hass_notify", () => {
  const NOTIFY_CONFIG = {
    token: "secret-token",
    notifyTargets: {
      alex: { service: "mobile_app_alex_iphone", description: "Alex's iPhone" },
      family: { service: "family_phones" },
    },
  };

  function noHttp() {
    return vi.spyOn(http, "request").mockImplementation(() => {
      throw new Error("Unexpected HTTP request");
    });
  }

  it("sends to an allowed target with title, url, and interruption level in data", async () => {
    const { api } = await loadPlugin(NOTIFY_CONFIG);
    let seen: { url: string; method: string; body: string } | undefined;
    mockHttpSequence([{ body: "[]", inspect: (r) => { seen = r; } }]);

    const data = resultText(await api.tools["hass_notify"].execute("id", {
      target: "alex",
      message: "Dinner is ready",
      title: "Kitchen",
      url: "hassonic://assistant",
      interruptionLevel: "time-sensitive",
    }));
    expect(data).toEqual({ ok: true, target: "alex" });
    expect(seen?.method).toBe("POST");
    expect(seen?.url).toBe("http://ha.example.test:8123/api/services/notify/mobile_app_alex_iphone");
    expect(JSON.parse(seen!.body)).toEqual({
      message: "Dinner is ready",
      title: "Kitchen",
      data: { url: "hassonic://assistant", push: { "interruption-level": "time-sensitive" } },
    });
  });

  it("sends only the message when no optional fields are given", async () => {
    const { api } = await loadPlugin(NOTIFY_CONFIG);
    let body = "";
    mockHttpSequence([{ body: "[]", inspect: (r) => { body = r.body; } }]);

    const data = resultText(await api.tools["hass_notify"].execute("id", { target: "family", message: "Hi" }));
    expect(data).toEqual({ ok: true, target: "family" });
    expect(JSON.parse(body)).toEqual({ message: "Hi" });
  });

  it("rejects an unknown target without calling Home Assistant", async () => {
    const { api } = await loadPlugin(NOTIFY_CONFIG);
    const spy = noHttp();
    const data = resultText(await api.tools["hass_notify"].execute("id", { target: "mobile_app_alex_iphone", message: "Hi" })) as { error: string };
    expect(data.error).toContain("Unknown notify target");
    expect(data.error).toContain("alex, family");
    expect(spy).not.toHaveBeenCalled();
  });

  it("does not treat inherited object keys as targets", async () => {
    const { api } = await loadPlugin(NOTIFY_CONFIG);
    const spy = noHttp();
    const data = resultText(await api.tools["hass_notify"].execute("id", { target: "constructor", message: "Hi" })) as { error: string };
    expect(data.error).toContain("Unknown notify target");
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses when no targets are configured", async () => {
    const { api } = await loadPlugin();
    const spy = noHttp();
    const data = resultText(await api.tools["hass_notify"].execute("id", { target: "alex", message: "Hi" })) as { error: string };
    expect(data.error).toContain("No notify targets are configured");
    expect(spy).not.toHaveBeenCalled();
  });

  it("accepts notifyTargets as a JSON string (CLI env config)", async () => {
    const { api } = await loadPlugin({ notifyTargets: JSON.stringify(NOTIFY_CONFIG.notifyTargets) });
    mockHttpSequence([{ body: "[]" }]);
    const data = resultText(await api.tools["hass_notify"].execute("id", { target: "alex", message: "Hi" }));
    expect(data).toEqual({ ok: true, target: "alex" });
  });

  it("rejects critical and other unknown interruption levels", async () => {
    const { api } = await loadPlugin(NOTIFY_CONFIG);
    const spy = noHttp();
    for (const interruptionLevel of ["critical", "loud"]) {
      const data = resultText(await api.tools["hass_notify"].execute("id", { target: "alex", message: "Hi", interruptionLevel })) as { error: string };
      expect(data.error).toContain("interruptionLevel must be one of: passive, active, time-sensitive");
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("rejects URL schemes that are not allowed", async () => {
    const { api } = await loadPlugin(NOTIFY_CONFIG);
    const spy = noHttp();
    for (const url of ["https://example.com", "javascript:alert(1)", "not a url"]) {
      const data = resultText(await api.tools["hass_notify"].execute("id", { target: "alex", message: "Hi", url })) as { error: string };
      expect(data.error).toMatch(/not allowed|not a valid URL/);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("accepts schemes from notifyUrlSchemes instead of the default", async () => {
    const { api } = await loadPlugin({ ...NOTIFY_CONFIG, notifyUrlSchemes: ["https"] });
    mockHttpSequence([{ body: "[]" }]);
    const ok = resultText(await api.tools["hass_notify"].execute("id", { target: "alex", message: "Hi", url: "https://example.com" }));
    expect(ok).toEqual({ ok: true, target: "alex" });
    const data = resultText(await api.tools["hass_notify"].execute("id", { target: "alex", message: "Hi", url: "hassonic://x" })) as { error: string };
    expect(data.error).toContain("not allowed");
  });

  it("rejects an empty message and over-long title or message", async () => {
    const { api } = await loadPlugin(NOTIFY_CONFIG);
    const spy = noHttp();
    const run = async (params: Record<string, unknown>) =>
      (resultText(await api.tools["hass_notify"].execute("id", { target: "alex", ...params })) as { error: string }).error;
    expect(await run({ message: "  " })).toContain("message is required");
    expect(await run({ message: "x".repeat(1001) })).toContain("message is too long");
    expect(await run({ message: "Hi", title: "x".repeat(101) })).toContain("title is too long");
    expect(spy).not.toHaveBeenCalled();
  });

  it("reports an HTTP error from Home Assistant without the token or server", async () => {
    const { api } = await loadPlugin(NOTIFY_CONFIG);
    mockHttp("Service not found", 400);
    const data = resultText(await api.tools["hass_notify"].execute("id", { target: "alex", message: "Hi" })) as { error: string };
    expect(data.error).toContain('Notification to "alex" failed: HTTP 400');
    expect(data.error).not.toContain("secret-token");
    expect(data.error).not.toContain("ha.example.test");
  });

  it("redacts the server host from network errors", async () => {
    const { api } = await loadPlugin(NOTIFY_CONFIG);
    const { req } = makeMockHttpRequest("");
    vi.spyOn(http, "request").mockImplementationOnce(() => {
      setTimeout(() => req.emit("error", new Error("getaddrinfo ENOTFOUND ha.example.test")), 0);
      return req as unknown as ReturnType<typeof http.request>;
    });
    const data = resultText(await api.tools["hass_notify"].execute("id", { target: "alex", message: "Hi" })) as { error: string };
    expect(data.error).toContain("ENOTFOUND <home-assistant>");
    expect(data.error).not.toContain("ha.example.test");
  });
});

// ---------------------------------------------------------------------------
// hass_logbook
// ---------------------------------------------------------------------------

describe("hass_logbook", () => {
  const LOG_ENTRIES = [
    { when: "2026-05-01T10:00:00Z", entity_id: "light.living_room", name: "Living Room", state: "on", message: null, domain: "light" },
    { when: "2026-05-01T10:01:00Z", entity_id: "sensor.temp", name: "Temperature", state: "22", message: "changed", domain: "sensor" },
  ];

  it("returns logbook entries", async () => {
    const { api } = await loadPlugin();
    mockHttp(JSON.stringify(LOG_ENTRIES));

    const data = resultText(await api.tools["hass_logbook"].execute("id", {})) as { count: number; entries: unknown[] };
    expect(data.count).toBe(2);
    expect(data.entries).toHaveLength(2);
  });

  it("filters by keyword", async () => {
    const { api } = await loadPlugin();
    mockHttp(JSON.stringify(LOG_ENTRIES));

    const data = resultText(await api.tools["hass_logbook"].execute("id", { keyword: "living" })) as { count: number };
    expect(data.count).toBe(1);
  });

  it("respects limit", async () => {
    const { api } = await loadPlugin();
    mockHttp(JSON.stringify(LOG_ENTRIES));

    const data = resultText(await api.tools["hass_logbook"].execute("id", { limit: 1 })) as { count: number; entries: unknown[] };
    expect(data.count).toBe(1);
    expect(data.entries).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// hass_camera_list
// ---------------------------------------------------------------------------

describe("hass_camera_list", () => {
  it("returns all known cameras", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_camera_list"].execute("id", {})) as { cameras: Array<{ name: string; entity_id: string }> };
    expect(Array.isArray(data.cameras)).toBe(true);
    const names = data.cameras.map((c) => c.name);
    expect(names).toContain("front-doorbell");
    expect(names).toContain("driveway");
    expect(data.cameras).toContainEqual({ name: "garage", entity_id: "camera.garage_camera_high_resolution_channel" });
    expect(data.cameras).toContainEqual({ name: "garage-door-3", entity_id: "camera.garage_garage_door_3_camera" });
    expect(DEFAULT_COLLAGE_CAMERAS).toEqual([
      "front-doorbell", "front-doorbell-package", "driveway", "backyard-left", "backyard-right", "garage",
    ]);
    for (const tool of ["hass_camera_snapshot", "hass_camera_collage"]) {
      expect(JSON.stringify(api.tools[tool].parameters)).toContain(names.join(", "));
    }
    for (const cam of data.cameras) {
      expect(typeof cam.entity_id).toBe("string");
      expect(cam.entity_id.startsWith("camera.")).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// hass_camera_snapshot — unknown camera
// ---------------------------------------------------------------------------

describe("hass_camera_snapshot", () => {
  it("requests the Door 3 proxy and stops on a failed fetch", async ({ onTestFinished }) => {
    const captureDir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "door-snapshot-")));
    onTestFinished(() => fs.rmSync(captureDir, { recursive: true, force: true }));
    const { api } = await loadPlugin({ captureDir });
    mockHttp("unavailable", 503);
    const result = await api.tools["hass_camera_snapshot"].execute("id", { camera_name: "garage-door-3" });
    expect(resultText(result)).toMatchObject({ error: expect.stringContaining("Snapshot failed") });
    expect(http.request).toHaveBeenCalledExactlyOnceWith(
      "http://ha.example.test:8123/api/camera_proxy/camera.garage_garage_door_3_camera",
      expect.objectContaining({ method: "GET" }), expect.any(Function),
    );
  });

  it("returns error for unknown camera name", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_camera_snapshot"].execute("id", { camera_name: "nonexistent" }));
    expect(data).toMatchObject({ error: expect.stringContaining("Unknown camera") });
  });

  it("returns error when camera_name is missing", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["hass_camera_snapshot"].execute("id", {}));
    expect(data).toMatchObject({ error: expect.stringContaining("camera_name") });
  });
});

// ---------------------------------------------------------------------------
// HTTP error propagation
// ---------------------------------------------------------------------------

describe("HTTP error propagation", () => {
  it("surfaces network errors for state_get", async () => {
    const { api } = await loadPlugin();
    const { req } = makeMockHttpRequest("");
    vi.spyOn(http, "request").mockImplementationOnce((_url, _opts, _cb) => {
      setTimeout(() => req.emit("error", new Error("ECONNREFUSED")), 0);
      return req as unknown as ReturnType<typeof http.request>;
    });

    const data = resultText(await api.tools["hass_state_get"].execute("id", { entity_id: "sun.sun" }));
    expect(data).toMatchObject({ error: expect.stringContaining("ECONNREFUSED") });
  });

  it("surfaces HTTP 401 Unauthorized", async () => {
    const { api } = await loadPlugin();
    mockHttp("Unauthorized", 401);

    const data = resultText(await api.tools["hass_state_get"].execute("id", { entity_id: "sun.sun" }));
    expect(data).toHaveProperty("error");
    expect((data as { error: string }).error).toContain("401");
  });
});

describe("server configuration", () => {
  it("fails clearly when no server is configured (no built-in address)", async () => {
    const { createEntry } = await import("../src/index.js");
    const api = makeApi({});
    createEntry().register(api);
    const data = resultText(await api.tools["hass_state_get"].execute("id", { entity_id: "sun.sun" })) as { error?: string };
    expect(data.error).toContain("server is not configured");
  });
});
