---
name: ha-smb
description: Inspect or edit Home Assistant YAML and blueprints over a configured SMB share.
---

# Home Assistant configuration over SMB

Run `bash scripts/ha-smb.sh` from this skill's directory with the arguments
below. See [setup](README.md) for required environment variables. Never read
the credentials file into chat or display secrets from configuration files.

1. Use `ls [directory]` to locate the requested file. Use absolute local
   paths in a private directory outside the checkout. Keep an untouched
   copy from `read remote-file local-file`.
   Stop on transfer errors and discard partial downloads.
2. Edit a separate copy. Review the diff and confirm the intended replacement
   with the user. Download again to a fresh path and compare with the original.
   Stop if another edit appeared.
3. Use `write local-file remote-file`. Read back and compare. If the transfer
   or comparison fails, report the risk of a partial write and offer recovery
   from the original.
4. Check configuration in Home Assistant before applying changes. Stop on
   errors. For approved reloads use Developer Tools or `hass_service_call`
   with service `reload` and domain `automation` for automations or `script`
   for scripts. Verify the affected entities. Report any pending check or
   reload and ask before restarting Home Assistant.
