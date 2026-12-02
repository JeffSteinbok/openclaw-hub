import fs from "node:fs";
import path from "node:path";

export function sameEntry(a: fs.Stats, b: fs.Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export function checkMediaDirectory(dir: string, expected?: fs.Stats): fs.Stats {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || fs.realpathSync(dir) !== dir ||
      (expected && !sameEntry(stat, expected))) {
    throw new Error("Camera media directory changed or is not owned by the current user");
  }
  return stat;
}

export function ensureMediaDirectory(dir: string): fs.Stats {
  // Resolve existing ancestors before mkdir so it cannot follow a symlink.
  if (path.resolve(dir) !== dir) throw new Error("Camera media directory must be absolute");
  try {
    return checkMediaDirectory(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(dir);
    try {
      if (!fs.lstatSync(parent).isDirectory() || fs.realpathSync(parent) !== parent) {
        throw new Error("Invalid camera media parent");
      }
    } catch (parentError) {
      if ((parentError as NodeJS.ErrnoException).code !== "ENOENT") throw parentError;
      ensureMediaDirectory(parent);
    }
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (mkdirError) {
      if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
    }
    return checkMediaDirectory(dir);
  }
}

export async function writeCameraMedia(
  dir: string,
  directory: fs.Stats,
  name: string,
  write: (fd: number) => Promise<void> | void,
): Promise<{ file: string; size: number }> {
  if (path.basename(name) !== name || !name || name === "." || name === "..") {
    throw new Error("Invalid camera media filename");
  }
  checkMediaDirectory(dir, directory);
  const stage = fs.mkdtempSync(path.join(dir, ".capture-"));
  const stageDirectory = checkMediaDirectory(stage);
  const temp = path.join(stage, "image.jpg");
  const checkStage = () => {
    checkMediaDirectory(dir, directory);
    checkMediaDirectory(stage, stageDirectory);
  };
  let fd: number | undefined;
  let created: fs.Stats | undefined;
  try {
    checkStage();
    fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    created = fs.fstatSync(fd);
    checkStage();
    await write(fd);
    const stat = fs.fstatSync(fd);
    checkStage();
    if (stat.nlink !== 1 || !sameEntry(fs.lstatSync(temp), stat)) throw new Error("Camera media file changed");
    const file = path.join(dir, name);
    // Rename replaces an existing link without opening its target.
    fs.renameSync(temp, file);
    checkStage();
    if (!sameEntry(fs.lstatSync(file), stat)) throw new Error("Camera media file changed during handoff");
    return { file, size: stat.size };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      checkStage();
      if (created && fs.existsSync(temp)) {
        if (!sameEntry(fs.lstatSync(temp), created)) throw new Error("Camera media file changed during cleanup");
        fs.unlinkSync(temp);
      }
      fs.rmdirSync(stage);
    } catch (error) {
      console.warn("[camera-media] Cleanup skipped:", error);
    }
  }
}
