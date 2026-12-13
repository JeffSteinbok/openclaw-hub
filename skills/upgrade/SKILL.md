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

Run `openclaw update` from a session that can survive a gateway restart.
Stop on unexpected prompts. Inspect the result for errors and plugin
sync warnings.

## Verify

Recheck `openclaw --version`, `openclaw update status`,
`openclaw gateway status` and `openclaw health`. Compare with the target and
baseline. Report any mismatch, failed probe or plugin warning. On failure,
stop and offer the recovery plan, including restoration of compatible state
if migrations ran. Obtain separate approval before rollback or restore.
Repeat the health checks after recovery.
