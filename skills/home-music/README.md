# home-music

Use Home Assistant to check playback, adjust volume or control speakers.
Configure the [Home Assistant plugin](../../plugins/homeassistant/) with
its server and credentials. Allow `hass_state_list` and `hass_state_get`.
Only grant `hass_service_call` to trusted agents since it can control other
devices too. The skill needs no additional environment variables.

Ask “Which speakers are playing?” to discover active players. For custom
names, put a mapping in the agent's private workspace instructions, using
actual IDs from discovery. For example:

```yaml
rooms:
  studio: media_player.example_a
  workshop: media_player.example_b
groups:
  workspaces: [media_player.example_a, media_player.example_b]
```

A group can also reference a single existing Home Assistant media player
group. A list sends separate commands without setting up synchronized audio.

Try “Set the studio to 25%” or “Pause music in workspaces.”
