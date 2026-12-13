# upgrade

Preview and apply an OpenClaw update with a recovery plan. Use the
`openclaw` CLI on PATH in the intended installation and profile. No
additional environment variables are required.

Supply a fresh backup and a way to verify it, or provide your trusted
backup and verification commands. Include configuration, credentials,
state and workspaces. Keep private contents out of chat. Have the prior
package version or source revision and restore instructions ready.

Example prompts:

- “Preview the update for the current channel and stop after the dry run.”
- “Prepare an upgrade using my verified backup archive and its manifest.
  Show me the plan before applying it.”
