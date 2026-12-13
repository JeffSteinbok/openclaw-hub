# Agent Filesystem Guard

This native OpenClaw startup plugin checks `read`, `write` and `edit` for every agent and blocks multi-file `apply_patch`. By default there are no external read roots, no folder tools and no grants. Keep `tools.fs.workspaceOnly` enabled and retain OS isolation. A hook allow only permits the host to continue its own checks.

## Install and verify

Tested with OpenClaw 2026.12.10, Node 24, macOS 27.2.1 and POSIX Python 3.9.6 at `/usr/bin/python3`. The Python tests also run on 3.14.11. The helper requires descriptor-relative file operations, no-follow opens and advisory locks.

From the hub root run `npm ci` and `npm test -w plugins/agent-fs-guard`. Tests build the plugin and exercise npm and hub exports outside the checkout. Run `npm pack -w plugins/agent-fs-guard` and install the reviewed local tarball with `openclaw plugins install ./agent-fs-guard-0.8.0.tgz`. Enable the plugin in host policy. Configure an absolute workspace (or `~/...`) in each `agents.entries.<id>.workspace`. Missing workspaces and missing or conflicting agent identity block guarded calls.

Before allowing traffic, restart the host and check `openclaw plugins info agent-fs-guard --json` for the expected loaded version and entry. Confirm a harmless workspace read succeeds, a protected name and a file outside the workspace are denied, and folder tools are absent. Repeat after every upgrade. With folder access enabled, test a disposable read-only grant in a verified direct turn, a refused create, a group denial and immediate revocation. Keep the previous package for rollback and preserve current revocations.

## Optional configuration

Example for `plugins.entries["agent-fs-guard"].config` using synthetic identifiers

```json
{
  "agents": ["alpha"],
  "roots": ["~/Reference", "~/Public/index.txt"],
  "folderAccess": true,
  "folderOwners": [
    { "agent": "alpha", "channel": "chat", "senderId": "user-42", "peer": "owner" }
  ]
}
```

Only agents in `agents` may read from `roots` (directories or exact files), subject to native policy. Writes and edits stay in the workspace. The hook normalizes home, file URLs and @ paths, resolves links and new write ancestors and pins both supplied path spellings to the canonical result. Protected names take precedence on requested and resolved paths, including .env prefixes, .ssh, secrets, credentials, token files, host config, grant state, keychains and databases. Shared hard links are denied.

Avoid other hooks that rewrite or request approval for these tools. On the tested host, hooks can see the original arguments independently. A later rewrite can replace a checked path, and an approval can freeze earlier parameters. Verify the effective hook chain. Native path checks cannot prevent replacement between the check and the actual open. Restrict exec, alternate readers, media tools and integration-specific mutations separately. Keep executable inputs and sensitive files outside writable trees. This plugin does not sandbox arbitrary code or defend against a hostile local account.

## Operator grants

Only a trusted operator should run the following commands from the installed package directory. Keep the operator CLI and state inaccessible to agents.

```sh
/usr/bin/python3 -IB dist/folder-grants.py add-folder "$HOME/Documents/Example" --agent alpha
/usr/bin/python3 -IB dist/folder-grants.py list
/usr/bin/python3 -IB dist/folder-grants.py remove "$HOME/Documents/Example" --agent alpha
```

Repeat `--agent` to select multiple agents. Add `--write` to allow creation and replacement. Re-adding a path updates its mode. An explicit `--agent '*'` adds a baseline for all eligible agents. Write wins on shared paths, so remove wildcard write access to revoke it. Nested roots within one agent are rejected. The CLI locks and atomically replaces private `~/.agent-fs-guard/folders.json`. Each call reloads and validates the registry. Lock contention or malformed state can refuse operations. Revocation takes effect on subsequent calls after the update succeeds.

Enable the five optional names in the agent's tool policy only when needed. Every call requires a user-triggered hook and a v2 factory with workspace-only policy, matching verified owner sender, channel, agent and exact `agent:alpha:chat:direct:owner` session for the example. Use trusted host metadata for all four binding fields. Background, internal and relayed turns are rejected. A single-use admission binds the run, call, tool and arguments for 30 seconds. Live authority is checked before dispatch, before authorizing a write and before returning data. A failure after commit may still leave a changed file. Inspect before retrying. Owner identity cannot prove intent. Treat file contents as untrusted.

| Tool | Parameters and behavior |
| --- | --- |
| `folder_grants` | No parameters. Returns visible roots and modes. Use the absolute root as `id`. |
| `folder_list` | `id` and relative `path`, empty for root. At most 4096 entries scanned and 64 KiB of names. Strip trailing directory markers before reuse. |
| `folder_read` | `id` and relative file `path`. Returns UTF-8 text or base64 and SHA-256. |
| `folder_create` | `id`, `path` and either `text` or `base64`. Exclusive creation in an existing directory. |
| `folder_edit` | Same inputs, whole-file replacement with a private backup. |

Use dedicated owner-controlled folders below home. The operator resolves roots when granting. The helper walks from home by descriptor without following symlinks, rejects shared hard links and group/world-writable entries, and excludes protected names and execution directories including .git, agents, scripts and plugins. Replacing a directory at the same path preserves access. Files are limited to 1 MiB and serialized requests to 2 MiB.

A forced timeout can leave mode-0600 staging files named `.guard-` followed by 32 hexadecimal digits in the target directory or private state. Pause folder operations and confirm no helpers are running. Inspect the destination and backup before removing only confirmed abandoned staging files. They may contain sensitive data.

New files and replacements use mode 0600. Concurrent edits can be lost. Each successful replacement retains one previous version per agent and file in `~/.agent-fs-guard/<backup>`. Revocation leaves backups in place. Protect and expire these separately. The unrotated `~/.openclaw/logs/agent-fs-guard.jsonl` records denials, missing paths and outside requests. Paths and agent identifiers may be sensitive. Folder requests omit paths. Audit entries do not certify completion.

[Report vulnerabilities privately](https://github.com/JeffSteinbok/openclaw-hub/security/advisories/new).
