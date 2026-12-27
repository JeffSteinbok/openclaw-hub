import { describe, it, expect, vi, afterEach } from "vitest";
import http from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";

afterEach(() => vi.restoreAllMocks());

function mockHttp(body: string | Buffer, statusCode = 200, beforeResponse?: () => void) {
  const res = new EventEmitter() as NodeJS.EventEmitter & { statusCode: number; headers: Record<string,string> };
  res.statusCode = statusCode; res.headers = {};
  const req = new EventEmitter() as NodeJS.EventEmitter & { destroy:()=>void; end:()=>void; write:(data: string)=>void };
  req.destroy = vi.fn(); req.end = vi.fn(); req.write = vi.fn();
  vi.spyOn(http, "request").mockImplementationOnce((_url, _opts, cb) => {
    if (cb) cb(res as Parameters<typeof cb>[0]);
    setTimeout(() => { beforeResponse?.(); res.emit("data", typeof body === "string" ? Buffer.from(body) : body); res.emit("end"); }, 0);
    return req as unknown as ReturnType<typeof http.request>;
  });
  return req;
}

interface ToolDef { name: string; description: string; execute: (id: string, params: Record<string,unknown>) => Promise<unknown> }
function makeApi(config: Record<string,unknown> = {}) {
  const tools: Record<string,ToolDef> = {};
  return { pluginConfig: { server:"http://ha.local:8123", token:"test", ...config }, registerTool(t: unknown) { tools[(t as ToolDef).name] = t as ToolDef; }, tools };
}
function resultText(r: unknown) { return JSON.parse((r as { content: Array<{text:string}> }).content[0].text); }

async function loadPlugin(config: Record<string,unknown> = {}) {
  const { createEntry } = await import("../src/index.js");
  const entry = createEntry();
  const api = makeApi(config);
  entry.register(api);
  return { entry, api };
}

describe("plugin entry", () => {
  it("has correct id and name", async () => {
    const { entry } = await loadPlugin();
    expect(entry.id).toBe("llmvision");
    expect(entry.name).toContain("LLM Vision");
  });

  it("registers all 4 tools", async () => {
    const { api } = await loadPlugin();
    expect(Object.keys(api.tools).sort()).toEqual(["llmvision_analyze_image","llmvision_create_event","llmvision_get_image","llmvision_timeline_get"]);
  });
});

describe("llmvision_timeline_get", () => {
  it("returns filtered events", async () => {
    const response = { events: [
      { title:"Motion", description:"Person detected", uid:"a1", start: new Date().toISOString(), end: new Date().toISOString(), camera_name:"front", key_frame:"/media/x.jpg" },
      { title:"Old", description:"Old event", uid:"a2", start:"2020-01-01T00:00:00Z", end:"2020-01-01T00:00:01Z", camera_name:"back", key_frame:"" },
    ]};
    mockHttp(JSON.stringify(response));
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["llmvision_timeline_get"].execute("id", { days: 1, limit: 10 })) as { count: number; events: unknown[] };
    expect(data.count).toBe(1);
    expect((data.events[0] as Record<string,unknown>).title).toBe("Motion");
  });

  it("surfaces HA errors", async () => {
    mockHttp("Unauthorized", 401);
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["llmvision_timeline_get"].execute("id", {}));
    expect(data).toHaveProperty("error");
  });
});

describe("llmvision_analyze_image", () => {
  it("returns error when required fields missing", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["llmvision_analyze_image"].execute("id", { message: "What?", provider: "openai" }));
    expect(data).toMatchObject({ error: expect.stringContaining("camera_entity") });
  });

  it("calls HA service and returns result", async () => {
    mockHttp(JSON.stringify([{ context: {} }]));
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["llmvision_analyze_image"].execute("id", { camera_entity: "camera.front", message: "Describe", provider: "openai" })) as { result: unknown };
    expect(data).toHaveProperty("result");
  });
});

describe("llmvision_create_event", () => {
  it("returns error when title missing", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["llmvision_create_event"].execute("id", { description: "d" }));
    expect(data).toMatchObject({ error: expect.stringContaining("title") });
  });

  it("returns error for invalid label", async () => {
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["llmvision_create_event"].execute("id", { title: "t", description: "d", label: "Invalid" }));
    expect(data).toMatchObject({ error: expect.stringContaining("Invalid") });
  });

  const camera = { title: "Motion", description: "At door", camera_entity: "camera.front" };
  const image_path = "/media/llmvision/snapshots/event 1.jpg";

  it.each([undefined, "", "  ", "/Users/me/.openclaw/media/event.jpg", "/media/../x.jpg", "/media/%2e%2e/x.jpg"])(
    "rejects missing or non-HA paths without a request: %s", async (path) => {
      const { api } = await loadPlugin();
      const request = vi.spyOn(http, "request").mockImplementation(() => { throw new Error("unexpected request"); });
      const data = resultText(await api.tools.llmvision_create_event.execute("id", { ...camera, image_path: path }));
      expect(data).toHaveProperty("error");
      expect(request).not.toHaveBeenCalled();
    },
  );

  it.each([[404, "missing"], [200, "<html>"], [200, Buffer.from([0xff, 0xd8, 0xff, 0xd9])]] as const)(
    "never POSTs after a failed or corrupt frame GET (%i)", async (status, frame) => {
      const { api } = await loadPlugin();
      mockHttp(frame, status);
      const data = resultText(await api.tools.llmvision_create_event.execute("id", { ...camera, image_path }));
      expect(data).toHaveProperty("error");
      expect(http.request).toHaveBeenCalledExactlyOnceWith(
        "http://ha.local:8123/media/local/llmvision/snapshots/event%201.jpg",
        expect.objectContaining({ method: "GET" }), expect.any(Function),
      );
    },
  );

  it("rejects OpenClaw paths even without camera metadata", async () => {
    const { api } = await loadPlugin();
    const request = vi.spyOn(http, "request").mockImplementation(() => { throw new Error("unexpected request"); });
    const data = resultText(await api.tools.llmvision_create_event.execute("id", {
      title: "Note", description: "At door", image_path: "/Users/me/.openclaw/media/event.jpg",
    }));
    expect(data).toHaveProperty("error");
    expect(request).not.toHaveBeenCalled();
  });

  it("never POSTs after a network failure", async () => {
    const { api } = await loadPlugin();
    const request = vi.spyOn(http, "request").mockImplementation(() => { throw new Error("offline"); });
    const data = resultText(await api.tools.llmvision_create_event.execute("id", { ...camera, image_path }));
    expect(data).toHaveProperty("error");
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ method: "GET" }), expect.any(Function));
  });

  it.skipIf(spawnSync("ffmpeg", ["-version"]).status !== 0)("checks the JPEG then POSTs the exact path and camera metadata", async () => {
    const { api } = await loadPlugin();
    const jpeg = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=s=32x32", "-frames:v", "1", "-f", "mjpeg", "-"]);
    mockHttp(jpeg);
    const post = mockHttp("[]");
    const data = resultText(await api.tools.llmvision_create_event.execute("id", { ...camera, image_path }));
    expect(data).toHaveProperty("result");
    expect(http.request).toHaveBeenNthCalledWith(2, "http://ha.local:8123/api/services/llmvision/create_event",
      expect.objectContaining({ method: "POST" }), expect.any(Function));
    expect(JSON.parse(vi.mocked(post.write).mock.calls[0][0])).toEqual({ ...camera, image_path });
  });

  it("creates an intentional text-only event", async () => {
    mockHttp(JSON.stringify([{}]));
    const { api } = await loadPlugin();
    const data = resultText(await api.tools["llmvision_create_event"].execute("id", { title: "Motion", description: "Person at door", label: "Person" }));
    expect(data).toHaveProperty("result");
  });
});

describe("llmvision_get_image", () => {
  const jpeg = Buffer.from([255, 216, 255, 217]);
  const params = { key_frame: "/media/llmvision/snapshots/event.jpg" };

  it("publishes a new keyframe without modifying a hardlinked destination", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "llmvision-keyframe-")));
    try {
      const keyframeDir = join(root, "snapshots");
      const { api } = await loadPlugin({ keyframeDir });
      const download = () => api.tools["llmvision_get_image"].execute("id", params);
      const file = join(keyframeDir, "event.jpg");
      mockHttp(jpeg);
      expect(resultText(await download())).toMatchObject({ file });
      expect(fs.statSync(keyframeDir).mode & 0o777).toBe(0o700);
      const victim = join(root, "keep.jpg");
      fs.unlinkSync(file);
      fs.writeFileSync(victim, "untouched");
      fs.linkSync(victim, file);
      mockHttp(jpeg);
      expect(resultText(await download())).toMatchObject({ file });
      expect(fs.readFileSync(file)).toEqual(jpeg);
      expect(fs.readFileSync(victim, "utf8")).toBe("untouched");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a replacement directory after a download begins", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "llmvision-keyframe-")));
    try {
      const keyframeDir = join(root, "snapshots");
      const { api } = await loadPlugin({ keyframeDir });
      mockHttp(jpeg, 200, () => {
        fs.renameSync(keyframeDir, join(root, "original"));
        fs.mkdirSync(keyframeDir, { mode: 0o700 });
      });
      const result = await api.tools["llmvision_get_image"].execute("id", params);
      expect(resultText(result)).toMatchObject({ error: "Could not save keyframe" });
      expect(fs.readdirSync(keyframeDir)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
