---
name: home-music
description: Find Home Assistant media players, report tracks and volume, or control playback in rooms and groups.
---

# Home music

1. Discover with `hass_state_list(domain="media_player")`. Resolve the
   request against current IDs, friendly names and the user's [local
   mappings](README.md). Ask about ambiguous or stale matches. Use an
   explicit mapping or confirm the members before acting on “everywhere”.
   Avoid targeting both a group and its members.
2. Read each target with `hass_state_get(entity_id=...)`. Skip unavailable
   or unknown players and report them. For “what's playing”, list playing
   speakers with name, volume percentage, title and artist when available.
3. Before changing volume, check `attributes.volume_level`. If missing,
   report that limitation and skip the adjustment. Convert percentages to
   0–1 and reject out-of-range values.
4. For each selected player, use `hass_service_call` with domain
   `media_player` and a top-level `entity_id`. Example for a discovered ID:

   ```text
   hass_service_call(domain="media_player", service="volume_set",
     entity_id="media_player.example_a", data={"volume_level": 0.25})
   ```

   Use `volume_up` or `volume_down` for a step, `volume_mute` with
   `is_volume_muted` in data for mute or unmute, and `media_pause`,
   `media_play`, `media_next_track` or `media_previous_track` for transport.
   For `play_media` supply a supported `media_content_id` and
   `media_content_type` in data. Ask if the source is unclear.
5. Recheck state and report the result per player, including old and new
   volume. Flag warnings and unsupported actions without claiming success.
