# ha-smb

List, download and replace Home Assistant configuration files over SMB.
Install Bash and Samba's `smbclient` on the agent host. Enable a Samba
share for the configuration directory and grant only the access needed.

| Environment variable | Value |
|---|---|
| `HA_SMB_HOST` | Required server name, without scheme or share |
| `HA_SMB_CONFIG_SHARE` | Share name, defaults to `config` |
| `HA_SMB_AUTH_FILE` | Absolute path to a private Samba credentials file |

Create the file outside the repository with mode `0600`. Use a private
editor to set `username` and `password` and optionally `domain`, one
`key = value` per line. Keep passwords out of prompts and command arguments.

Run from the skill directory. Keep downloads outside the checkout in a
private temporary directory and remove them after verification.

```bash
bash scripts/ha-smb.sh ls
bash scripts/ha-smb.sh ls blueprints/automation
work=$(mktemp -d /tmp/ha-smb.XXXXXXXX) || exit 1
bash scripts/ha-smb.sh read automations.yaml "$work/original.yaml" || exit 1
cp "$work/original.yaml" "$work/edited.yaml"
# Edit and review edited.yaml before the approved replacement.
bash scripts/ha-smb.sh write "$work/edited.yaml" automations.yaml
```

Use share-relative remote paths and forward slashes. Paths support ASCII
letters, digits, underscores, dots and hyphens. Spaces and parent traversal
are unsupported. Downloads need a new filename. Uploads can overwrite files.

For validation and reload, arrange access to Home Assistant Developer Tools
(YAML) or configure the [Home Assistant plugin](../../plugins/homeassistant/)
with permission to call the relevant services.
