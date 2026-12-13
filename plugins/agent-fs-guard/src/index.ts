import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { folderNames, folderTools, type FolderHookContext, type Owner } from "./folders.js";

const DENIED_COMPONENT = /^(?:\.env.*|\.guard-.*|\.agent-fs-guard|\.ssh|keychains|secrets|credentials|auth-profiles\.json|models\.json|openclaw\.json.*|service-env|agent-fs-guard\.jsonl|.*\.(?:sqlite.*|db|keychain|keychain-db))$/isu;
const TOKEN_COMPONENT = /(?:^|[._-])tokens?(?:[._-]|$)/iu;

type ToolEvent = { toolName: string; params: Record<string, unknown> };
type ToolContext = FolderHookContext;
type Block = { block: true; blockReason: string };
type Hook = (event: ToolEvent, ctx: ToolContext) => Block | { params: ToolEvent["params"] } | undefined;
type PluginApi = {
  registerTool?(factory: ReturnType<typeof folderTools>["factory"], options: {
    names: string[]; optional: true; workspaceAccess: false;
  }): void;
  pluginConfig?: { folderAccess?: boolean; folderOwners?: Owner[]; agents?: string[]; roots?: string[] };
  config?: { agents?: { entries?: Record<string, { workspace?: string }> } };
  on(name: "before_tool_call", handler: Hook): void;
};

function expandHome(path: string, home: string): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? home + path.slice(1) : path;
}

function contains(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(".." + sep);
}

function isDenied(path: string): boolean {
  return path.split(sep).some(name => {
    const component = name.normalize("NFKC");
    return DENIED_COMPONENT.test(component) || TOKEN_COMPONENT.test(component);
  });
}

function optionalRealpath(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function resolveNewPath(path: string): string | undefined {
  const existing = optionalRealpath(path);
  if (existing !== undefined) return existing;
  // Never collapse an unresolved suffix onto a different, unchecked ancestor.
  if (path.split(sep).includes("..")) throw new Error("Unresolved parent traversal");
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("The file path traverses a dangling symlink");
  }
  const parent = dirname(path);
  if (parent === path) return undefined;
  const ancestor = resolveNewPath(parent);
  return ancestor === undefined ? undefined : resolve(ancestor, relative(parent, path));
}

function hasSharedInode(path: string): boolean {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info?.isFile() === true && info.nlink > 1;
}

function normalizeReadPath(input: string, workspace: string, home: string): string {
  let path = input;
  if (input.startsWith("@")) {
    const unprefixed = input.slice(1);
    const explicit = unprefixed === "~" || unprefixed.startsWith("~/") || unprefixed.startsWith("~\\")
      || /^file:\/\//iu.test(unprefixed) || isAbsolute(unprefixed) || win32.isAbsolute(unprefixed);
    if (!explicit && unprefixed) {
      // OpenClaw prefers a literal @-relative file or existing top-level @ directory.
      let top = input;
      while (dirname(top) !== "." && dirname(top) !== top) top = dirname(top);
      if (optionalRealpath(resolve(workspace, input)) || optionalRealpath(resolve(workspace, top))) {
        return workspace + sep + input;
      }
    }
    path = unprefixed;
  }
  if (!path) throw new Error("Missing file path");
  const expanded = /^file:\/\//iu.test(path) ? fileURLToPath(path) : expandHome(path, home);
  // Preserve traversal until realpath so symlink/.. follows filesystem semantics.
  return isAbsolute(expanded) ? expanded : workspace + sep + expanded;
}

function matchesRoot(root: string, path: string): boolean {
  const canonical = optionalRealpath(root);
  return canonical !== undefined && (canonical === path || (contains(canonical, path) && statSync(canonical).isDirectory()));
}

function audit(agent: string, tool: string, path: string | null, decision: "outside" | "denied" | "missing", reason: string) {
  const logDir = join(homedir(), ".openclaw", "logs");
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  for (const dir of [dirname(logDir), logDir]) {
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022)) throw Error("Unsafe log directory");
  }
  const flags = constants.O_NONBLOCK | constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;
  const fd = openSync(join(logDir, "agent-fs-guard.jsonl"), flags, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
      throw Error("Unsafe audit log");
    }
    appendFileSync(fd, JSON.stringify({ ts: new Date().toISOString(), agent, tool, path, decision, reason }) + "\n");
  } finally {
    closeSync(fd);
  }
}

export default {
  id: "agent-fs-guard",
  name: "Agent Filesystem Guard",
  description: "Guard native workspace paths and optional direct-owner folder tools.",
  activation: { onStartup: true },
  register(api: PluginApi) {
    const agents = new Set(api.pluginConfig?.agents ?? []);
    const roots = api.pluginConfig?.roots ?? [];
    const folders = api.pluginConfig?.folderAccess === true ? folderTools(api.pluginConfig.folderOwners ?? []) : undefined;
    if (folders) {
      if (!api.registerTool) throw new Error("Folder tools require host registration support");
      api.registerTool(folders.factory, { names: folderNames, optional: true, workspaceAccess: false });
    }

    api.on("before_tool_call", (event, ctx) => {
      let tool = "unknown";
      let agent = "unknown";
      let path: string | null = null;
      const deny = (reason: string, message: string): Block => {
        try {
          audit(agent, tool, path, "denied", reason);
        } catch {
          // Audit failure cannot turn a veto into an allow.
        }
        return { block: true, blockReason: `${tool} blocked by agent-fs-guard: ${message}` };
      };

      try {
        tool = event.toolName;
        if (folderNames.includes(tool)) {
          agent = ctx.agentId ?? "unknown";
          if (!folders?.admit(tool, ctx, event.params, () => audit(agent, tool, null, "outside", "folder_request"))) {
            return deny("folder_owner", "requires the owner’s direct message");
          }
          return;
        }
        if (!["read", "write", "edit", "apply_patch"].includes(tool)) return;
        if (tool === "apply_patch") return deny("patch_disabled", "use write or edit for workspace changes");
        const sessionAgent = /^agent:([a-z0-9_-]+):/u.exec(ctx.sessionKey ?? "")?.[1];
        if (!ctx.agentId || !/^[a-z0-9_-]+$/u.test(ctx.agentId) || (sessionAgent && sessionAgent !== ctx.agentId)) {
          return deny("unknown_agent", "the owning agent could not be verified");
        }
        agent = ctx.agentId;
        const home = homedir();
        const workspace = expandHome(api.config?.agents?.entries?.[agent]?.workspace ?? "", home);
        if (!isAbsolute(workspace) || !statSync(workspace).isDirectory()) {
          return deny("invalid_workspace", "configure an absolute agent workspace");
        }
        const { path: primary, file_path: legacy, ...params } = event.params;
        const input = primary ?? legacy;
        if (typeof input !== "string" || !input || input.trim() !== input) {
          return deny("invalid_path", "a valid file path is required");
        }

        const requested = normalizeReadPath(input, workspace, home);
        const target = tool === "write"
          ? resolveNewPath(requested) : optionalRealpath(requested);
        if (target === undefined) {
          path = resolve(requested);
          audit(agent, tool, path, "missing", "not_found");
          // Return not-found here because the read tool may try alternate spellings.
          return { block: true, blockReason: `File not found: ${path}` };
        }
        path = target;

        if (isDenied(requested) || isDenied(path)) {
          return deny("deny_list", `${path} matches a protected path`);
        }

        // Forward the exact path checked so tool-specific cwd and aliases cannot change it.
        const checked = { params: { ...params, path, ...(legacy !== undefined ? { file_path: path } : {}) } };
        const canonicalWorkspace = realpathSync.native(workspace);
        if (hasSharedInode(path)) return deny("shared_inode", "the file has multiple hard links");
        if (contains(canonicalWorkspace, path)) return checked;
        if (agents.has(agent) && tool === "read" && roots.some((root) => matchesRoot(expandHome(root, home), target))) {
          audit(agent, tool, path, "outside", "allowed_root");
          return checked;
        }
        return deny("outside_allowed_roots", `${path} is outside ${agent}'s allowed folders`);
      } catch {
        return deny("evaluation_error", path ? `could not authorize ${path}` : "could not resolve the file path");
      }
    });
  },
};
