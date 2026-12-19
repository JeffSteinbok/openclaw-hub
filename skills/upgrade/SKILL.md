---
name: upgrade
description: Preview an OpenClaw upgrade, verify a user-supplied backup, request approval and check gateway health after updating.
---

# Upgrade OpenClaw

## Preview

Run in the intended profile and record the baseline.

```sh
openclaw --version
openclaw update status --json
openclaw gateway status
openclaw update --dry-run
```

Identify the installation method, channel and available target. Use
`availability.available` when present. The registry latest version may
differ from the channel target. Show the dry run with private values
redacted. Stop for preview-only requests, no update, unresolved errors,
unclear targets or a user hold.

## Prepare recovery

Require the user's backup or run their supplied backup procedure. Verify
success, freshness, size and coverage of config, credentials, state and
workspaces using the supplied verification method or a test restore in
isolation. Stop if verification fails or coverage is uncertain.

Record the backup location and size. Plan recovery with the original
installation method. For packages, confirm the prior version is available
through the same package manager. For source, record the commit and build
steps and stop on local changes. For externally managed installations use
the owner's deployment and rollback procedure and stop this CLI workflow.

## Approve and apply

Show the current and target versions, channel, backup details, recovery
plan and expected restart. Require explicit approval for this exact upgrade.
Honor holds until explicitly lifted. Recheck the plan immediately before
applying. If it changes, preview again and obtain fresh approval.

If the upgrade includes official npm plugins, skip the automatic restart
path below. From a session independent of the Gateway:

1. Verify each target version and integrity hash against npm metadata.
   Stop if an unversioned update would miss the approved target.
2. Stop the Gateway and snapshot all `plugins.installs.*` registry records
   before applying the approved core upgrade offline. Keep the Gateway
   stopped and use the target CLI to run `openclaw plugins update <id> ...`
   with only the approved official plugin IDs. Version arguments pin
   selectors that core rewrites at startup, triggering a plugin reload.
3. Before startup, check only the approved official plugin IDs being updated
   for the original bare package name in `spec`, the exact `package@version`
   in `resolvedSpec`, and matching target `version` and `integrity`. Require
   all other registry records to match the pre-upgrade snapshot exactly.
   Leave the Gateway stopped on any mismatch or missing evidence.
4. Start the Gateway and monitor its logs through verification. Treat any
   further plugin reload as an upgrade failure, even if initial probes pass.

Otherwise, run `openclaw update` from a session that can survive a gateway restart.
Stop on unexpected prompts. Inspect the result for errors and plugin
sync warnings.

## Verify

Recheck `openclaw --version`, `openclaw update status`,
`openclaw gateway status` and `openclaw health`. Compare with the target and
baseline. Report any mismatch, failed probe or plugin warning. On failure,
stop and offer the recovery plan, including restoration of compatible state
if migrations ran. Obtain separate approval before rollback or restore.
Repeat the health checks after recovery.

## Retain recovery copies

Keep rehearsals, temporary files and older snapshots outside new backups.
Preserve the current and previous managed releases, plugin packages and
the inputs needed to reinstall dependencies. Verify that a restore can
recover the credentials, memory and databases before relying on the copy.

Only after a successful upgrade and passing health checks, use the owner's
approved retention procedure. A simple default is two verified pre-upgrade
backups and two verified rollback directories per component. Preview the
removals first. Preserve shared copies still needed by another component,
incident evidence and anything of uncertain origin. Leave scheduled and
offsite backups to their own rotation. Without authorization, report the
candidates and stop before deletion.
