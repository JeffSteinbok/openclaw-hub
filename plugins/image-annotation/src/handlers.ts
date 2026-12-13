import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import sharp from "sharp";

const GRID = 1000;
const MAX_SHAPES = 20;
const MAX_LABEL = 80;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;

const coordinate = { type: "integer", minimum: 0, maximum: GRID };
const point = { x: coordinate, y: coordinate };
const end = { x2: coordinate, y2: coordinate };
const positive = { ...coordinate, minimum: 1 };
const label = { type: "string", minLength: 1, maxLength: MAX_LABEL };

const shapeFields = {
  box: { ...point, ...end },
  arrow: { ...point, ...end },
  circle: { ...point, radius: positive },
  label: { ...point, text: label },
};

export const parameters = {
  type: "object",
  additionalProperties: false,
  required: ["source", "shapes"],
  properties: {
    source: { type: "string", description: "Absolute path to a JPEG or PNG inside OpenClaw media or the configured capture directory." },
    shapes: {
      type: "array",
      minItems: 1,
      maxItems: MAX_SHAPES,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["type", "x", "y"],
        properties: {
          type: { type: "string", enum: Object.keys(shapeFields) },
          ...point,
          ...end,
          radius: positive,
          text: label,
        },
      },
    },
  },
};

export class AnnotationError extends Error {}

type Point = { x: number; y: number };
type Shape = Point & (
  | { type: "box" | "arrow"; x2: number; y2: number }
  | { type: "circle"; radius: number }
  | { type: "label"; text: string }
);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseShape(value: unknown): Shape {
  if (!record(value) || typeof value.type !== "string" || !Object.hasOwn(shapeFields, value.type)) {
    throw new AnnotationError("Each shape needs a supported type: box, arrow, circle or label.");
  }
  const type = value.type as keyof typeof shapeFields;
  const fields = Object.entries(shapeFields[type]);
  if (Object.keys(value).length !== fields.length + 1) {
    throw new AnnotationError("Supply only the fields required by each shape.");
  }
  for (const [key, rule] of fields) {
    const field = value[key];
    if ("minimum" in rule) {
      if (typeof field !== "number" || !Number.isInteger(field) || field < rule.minimum || field > GRID) {
        throw new AnnotationError(`${key} must be an integer from ${rule.minimum} to ${GRID}.`);
      }
    } else if (
      typeof field !== "string" || !field.trim() || [...field].length > MAX_LABEL ||
      /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(field)
    ) {
      throw new AnnotationError(`Label text must contain 1–${MAX_LABEL} characters on one line.`);
    }
  }
  const shape = value as Shape;
  if (shape.type === "box" && (shape.x >= shape.x2 || shape.y >= shape.y2)) {
    throw new AnnotationError("A box needs a top-left point and a bottom-right point.");
  }
  if (shape.type === "arrow" && shape.x === shape.x2 && shape.y === shape.y2) {
    throw new AnnotationError("An arrow needs two distinct points.");
  }
  return shape;
}

function inDirectory(root: string, file: string) {
  const path = relative(root, file);
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

const denied = "Source must be inside OpenClaw media or its configured capture directory.";

async function checkDirectory(dir: string, privateOnly = false) {
  const info = await lstat(dir);
  if (!info.isDirectory()) throw new AnnotationError(denied);
  if (info.uid !== process.getuid?.() || (info.mode & (privateOnly ? 0o077 : 0o022)) !== 0) {
    throw new AnnotationError(privateOnly ? "Captures require owner-only directories." : denied);
  }
}

// Recheck the opened inode before transferring bytes. O_NOFOLLOW alone only
// guards the final component if an ancestor changes during the open.
async function matchesPath(file: FileHandle, path: string) {
  const opened = await file.stat();
  const current = await lstat(path);
  return opened.dev === current.dev && opened.ino === current.ino && await realpath(path) === path;
}

async function readImage(mediaDir: string, mediaRoot: string, source: string, captureDir?: string) {
  let root = mediaRoot;
  let alias = mediaDir;
  const isCapture = !inDirectory(mediaRoot, source) && !inDirectory(mediaDir, source);
  if (isCapture) {
    if (!captureDir || !isAbsolute(captureDir)) throw new AnnotationError(denied);
    // Allow system aliases such as macOS /tmp above the private directories.
    const captureParent = dirname(captureDir);
    const parent = join(await realpath(dirname(captureParent)), basename(captureParent));
    root = join(parent, basename(captureDir));
    alias = captureDir;
    if (!inDirectory(root, source) && !inDirectory(alias, source)) throw new AnnotationError(denied);
    await checkDirectory(parent, true);
    await checkDirectory(root, true);
  }

  // Only inspect names below a permitted root. Walk from trusted parents to
  // children, rejecting symlinks and directories writable by other users.
  const parts = relative(inDirectory(root, source) ? root : alias, source).split(sep);
  let path = root;
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    await checkDirectory(path);
  }
  path = join(path, parts[parts.length - 1]);
  if ((await lstat(path)).isSymbolicLink()) throw new AnnotationError(denied);
  // Avoid following a replaced final path or blocking on a FIFO.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!await matchesPath(file, path)) throw new AnnotationError(denied);
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES || (isCapture && stat.uid !== process.getuid?.())) {
      throw new AnnotationError("Source must be a regular image file of at most 16 MiB.");
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } finally {
    await file.close();
  }
}

function xml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function draw(shapes: Shape[], width: number, height: number) {
  const shortSide = Math.min(width, height);
  const stroke = Math.max(2, Math.round(shortSide / 150));
  const fontSize = Math.max(12, Math.round(shortSide / 22));
  const head = stroke * 4;
  const outlined = (mark: string) =>
    `<g stroke="#161616" stroke-width="${stroke * 3}">${mark}</g>${mark}`;
  const marks = shapes.map((shape) => {
    const x = shape.x / GRID * (width - 1);
    const y = shape.y / GRID * (height - 1);
    if (shape.type === "label") {
      const anchor = shape.x > GRID / 2 ? "end" : "start";
      const baseline = Math.max(fontSize, Math.min(y, height - stroke));
      return `<g font-family="sans-serif" font-size="${fontSize}" font-weight="bold" text-anchor="${anchor}">` +
        `<text x="${x}" y="${baseline}" stroke="#161616" stroke-width="${stroke}" fill="#161616">${xml(shape.text)}</text>` +
        `<text x="${x}" y="${baseline}" stroke="none" fill="#fff">${xml(shape.text)}</text></g>`;
    }
    if (shape.type === "circle") {
      return outlined(`<circle cx="${x}" cy="${y}" r="${shape.radius / GRID * shortSide}"/>`);
    }
    const x2 = shape.x2 / GRID * (width - 1);
    const y2 = shape.y2 / GRID * (height - 1);
    if (shape.type === "box") {
      return outlined(`<rect x="${x}" y="${y}" width="${x2 - x}" height="${y2 - y}"/>`);
    }
    const angle = Math.atan2(y2 - y, x2 - x);
    const left = angle - Math.PI / 6;
    const right = angle + Math.PI / 6;
    return outlined(`<path d="M ${x} ${y} L ${x2} ${y2} M ${x2 - head * Math.cos(left)} ${y2 - head * Math.sin(left)} ` +
      `L ${x2} ${y2} L ${x2 - head * Math.cos(right)} ${y2 - head * Math.sin(right)}"/>`);
  });
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<g fill="none" stroke="#ffcf33" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round">` +
    marks.join("") + "</g></svg>",
  );
}

export async function annotate(params: unknown, mediaDir: string, captureDir?: string) {
  if (!record(params) || Object.keys(params).length !== 2 ||
    typeof params.source !== "string" || !isAbsolute(params.source) || params.source.includes("\0") ||
    !Array.isArray(params.shapes) || params.shapes.length < 1 || params.shapes.length > MAX_SHAPES
  ) {
    throw new AnnotationError("Supply an absolute source path and 1–20 shapes.");
  }
  const shapes = params.shapes.map(parseShape);
  // Outbound media must stay within the operator-owned state directory.
  const root = join(await realpath(dirname(mediaDir)), "media");
  await mkdir(root, { recursive: true, mode: 0o700 });
  await checkDirectory(root);
  const input = await readImage(mediaDir, root, params.source, captureDir);
  const jpeg = input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff;
  const png = input.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
  if (!jpeg && !png) throw new AnnotationError("Source must be a JPEG or PNG image.");

  const image = sharp(input, { limitInputPixels: MAX_PIXELS });
  const { autoOrient: { width, height } } = await image.metadata();
  // Apply EXIF orientation before compositing so points match the displayed image.
  const output = await image.autoOrient()
    .composite([{ input: draw(shapes, width, height) }])
    .flatten({ background: "#fff" })
    .jpeg({ quality: 88 })
    .timeout({ seconds: 10 })
    .toBuffer();

  const outbound = join(root, "outbound");
  await mkdir(outbound, { recursive: true, mode: 0o700 });
  if (await realpath(outbound) !== outbound) {
    throw new AnnotationError("OpenClaw's outbound media directory must be inside its media directory.");
  }
  await checkDirectory(outbound);
  const path = join(outbound, `annotated-${randomUUID()}.jpg`);
  const file = await open(path, "wx", 0o600);
  try {
    if (!await matchesPath(file, path)) throw new AnnotationError(denied);
    await file.writeFile(output);
  } catch (error) {
    if (await matchesPath(file, path).catch(() => false)) await unlink(path);
    throw error;
  } finally {
    await file.close();
  }
  return { ok: true, path, width, height };
}
