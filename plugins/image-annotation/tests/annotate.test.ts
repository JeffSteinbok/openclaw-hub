import { chmod, link, mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEntry } from "../src/index.js";
import { annotate } from "../src/handlers.js";

let state: string;
let media: string;
let source: string;
const box = { type: "box", x: 100, y: 200, x2: 400, y2: 800 };

beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), "image-annotation-"));
  media = join(state, "media");
  const keyframes = join(media, "llmvision", "snapshots");
  await mkdir(keyframes, { recursive: true, mode: 0o700 });
  source = join(keyframes, "keyframe.png");
  await sharp({ create: { width: 200, height: 100, channels: 3, background: "black" } })
    .png().toFile(source);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(state, { recursive: true, force: true });
});

describe("annotate_image", () => {
  it("draws all four shapes and leaves the source intact", async () => {
    const original = await readFile(source);
    const result = await annotate({ source, shapes: [
      box,
      { type: "arrow", x: 450, y: 200, x2: 650, y2: 200 },
      { type: "circle", x: 800, y: 700, radius: 170 },
      { type: "label", x: 450, y: 500, text: "<&>" },
    ] }, media);
    expect(result).toMatchObject({ ok: true, width: 200, height: 100 });
    expect(result.path).toMatch(/\/media\/outbound\/annotated-[\w-]+\.jpg$/);
    expect((await stat(result.path)).mode & 0o777).toBe(0o600);
    expect(await readFile(source)).toEqual(original);

    const raw = await sharp(result.path).raw().toBuffer();
    const red = (x: number, y: number) => raw[(y * 200 + x) * 3];
    expect(red(20, 40)).toBeGreaterThan(150); // box edge
    expect(red(110, 20)).toBeGreaterThan(150); // arrow shaft
    expect(red(176, 69)).toBeGreaterThan(150); // circle edge
    const labelPixels = Array.from({ length: 16 }, (_, row) =>
      Array.from({ length: 40 }, (_, column) => red(90 + column, 35 + row)));
    expect(Math.max(...labelPixels.flat())).toBeGreaterThan(150);
    expect(red(50, 50)).toBeLessThan(30); // unmarked area
  });

  it("returns the displayed dimensions for an EXIF rotated JPEG", async () => {
    const rotated = join(media, "rotated.jpg");
    await sharp(source).jpeg().withMetadata({ orientation: 6 }).toFile(rotated);
    const result = await annotate({ source: rotated, shapes: [box] }, media);
    expect(result).toMatchObject({ width: 100, height: 200 });
    expect(await sharp(result.path).metadata()).toMatchObject({ format: "jpeg", width: 100, height: 200 });
  });

  it("refuses paths outside media, including links and sibling directories", async () => {
    const sibling = join(state, "media-other");
    await mkdir(sibling);
    const outside = join(sibling, "outside.png");
    await writeFile(outside, await readFile(source));
    const link = join(media, "link.png");
    await symlink(outside, link);
    for (const path of [outside, link]) {
      await expect(annotate({ source: path, shapes: [box] }, media)).rejects.toThrow("inside OpenClaw");
    }
  });

  describe("fresh camera captures", () => {
    let captures: string;
    let snapshot: string;

    beforeEach(async () => {
      const parent = join(state, "openclaw");
      captures = join(parent, "captures");
      await mkdir(parent, { mode: 0o700 });
      await mkdir(captures, { mode: 0o700 });
      snapshot = join(captures, "frame.png");
      await writeFile(snapshot, await readFile(source), { mode: 0o600 });
    });

    it("reads a capture and writes the annotation to media/outbound", async () => {
      for (const path of [snapshot, await realpath(snapshot)]) {
        const result = await annotate({ source: path, shapes: [box] }, media, captures);
        expect(result.path).toMatch(/\/media\/outbound\/annotated-[\w-]+\.jpg$/);
      }
    });

    it("creates missing media for a first capture", async () => {
      await rm(media, { recursive: true });
      const result = await annotate({ source: snapshot, shapes: [box] }, media, captures);
      expect(result.ok).toBe(true);
      expect((await stat(media)).mode & 0o777).toBe(0o700);
    });

    it("refuses a capture symlink that escapes to another root", async () => {
      const escape = join(captures, "escape.png");
      await symlink(source, escape);
      await expect(annotate({ source: escape, shapes: [box] }, media, captures))
        .rejects.toThrow("inside OpenClaw");
    });

    it("refuses a symlinked capture root", async () => {
      await rm(captures, { recursive: true });
      await symlink(media, captures);
      await expect(annotate({ source: join(captures, "llmvision", "snapshots", "keyframe.png"),
        shapes: [box] }, media, captures)).rejects.toThrow("inside OpenClaw");
    });

    it("refuses a capture when either directory is accessible to others", async () => {
      for (const path of [captures, join(state, "openclaw")]) {
        await chmod(path, 0o755);
        await expect(annotate({ source: snapshot, shapes: [box] }, media, captures))
          .rejects.toThrow("owner-only");
        await chmod(path, 0o700);
      }
    });

    it("refuses hard-linked captures and directories", async () => {
      await link(snapshot, join(state, "hard-link.png"));
      await mkdir(join(captures, "directory"));
      for (const path of [snapshot, join(captures, "directory")]) {
        await expect(annotate({ source: path, shapes: [box] }, media, captures))
          .rejects.toThrow("regular image file");
      }
    });
  });

  it("rejects symlinked and shared writable ancestors", async () => {
    const alias = join(media, "alias");
    await symlink(join(media, "llmvision"), alias);
    await expect(annotate({ source: join(alias, "snapshots", "keyframe.png"), shapes: [box] }, media))
      .rejects.toThrow("inside OpenClaw");
    await chmod(join(media, "llmvision"), 0o777);
    await expect(annotate({ source, shapes: [box] }, media)).rejects.toThrow("inside OpenClaw");
  });

  it("refuses a symlinked outbound directory", async () => {
    await symlink(state, join(media, "outbound"));
    await expect(annotate({ source, shapes: [box] }, media)).rejects.toThrow("outbound media directory");
  });

  it("refuses SVG input even with a PNG extension", async () => {
    await writeFile(source, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    await expect(annotate({ source, shapes: [box] }, media)).rejects.toThrow("JPEG or PNG");
  });

  it("rejects oversized images before rendering", async () => {
    await sharp({ create: { width: 4001, height: 4000, channels: 3, background: "black" } })
      .jpeg().toFile(join(media, "oversized.jpg"));
    await expect(annotate({ source: join(media, "oversized.jpg"), shapes: [box] }, media))
      .rejects.toThrow(/pixel limit/i);
  });

  it.each([
    [[], "1–20 shapes"],
    [Array(21).fill(box), "1–20 shapes"],
    [[{ ...box, x: -1 }], "integer"],
    [[{ ...box, x2: 1001 }], "integer"],
    [[{ ...box, y: 0.1 }], "integer"],
    [[{ ...box, x2: 10 }], "top-left"],
    [[{ ...box, width: 10 }], "fields"],
    [[{ type: "arrow", x: 0, y: 0, x2: 0, y2: 0 }], "distinct"],
    [[{ type: "label", x: 0, y: 0, text: "abc\n" }], "one line"],
    [[{ type: "label", x: 0, y: 0, text: "a".repeat(81) }], "one line"],
  ])("validates malformed shape input", async (shapes, message) => {
    await expect(annotate({ source, shapes }, media)).rejects.toThrow(message as string);
  });

  it("rejects files larger than 16 MiB", async () => {
    await writeFile(source, Buffer.alloc(16 * 1024 * 1024 + 1));
    await expect(annotate({ source, shapes: [box] }, media)).rejects.toThrow("16 MiB");
  });

  function register(pluginConfig = {}) {
    vi.stubEnv("OPENCLAW_STATE_DIR", state);
    const registerTool = vi.fn();
    createEntry().register({ registerTool, pluginConfig });
    const [[factory, options]] = registerTool.mock.calls;
    expect(options).toEqual({ name: "annotate_image", optional: true });
    return factory;
  }

  it("defaults to main and hides the tool without an authorized agent", () => {
    const factory = register();
    expect(factory({ agentId: "main" })).toMatchObject({ name: "annotate_image" });
    expect(factory({ agentId: "other" })).toBeNull();
    expect(factory({})).toBeNull();
    expect(factory()).toBeNull();
  });

  it("does not disclose whether an out-of-root path exists", async () => {
    const tool = register()({ agentId: "main" });
    const outside = join(state, "outside.png");
    const input = { source: outside, shapes: [box] };
    const missing = await tool.execute("call", input);
    await writeFile(outside, await readFile(source));
    expect(missing.isError).toBe(true);
    expect(await tool.execute("call", input)).toEqual(missing);
  });

  it("requires explicit capture access and honors a custom agent", async () => {
    const captureDir = join(state, "captures");
    await mkdir(captureDir, { mode: 0o700 });
    const path = join(captureDir, "frame.png");
    await writeFile(path, await readFile(source));
    const input = { source: path, shapes: [box] };
    const main = { agentId: "main" };
    const denied = await register()(main).execute("call", input);
    expect(denied).toMatchObject({ isError: true, details: { ok: false } });
    const factory = register({ captureDir, agentId: "editor" });
    expect(factory(main)).toBeNull();
    const result = await factory({ agentId: "editor" }).execute("call", input);
    expect(result.details).toMatchObject({ ok: true, width: 200, height: 100 });
    expect(JSON.parse(result.content[0].text)).toEqual(result.details);
  });
});
