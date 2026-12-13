# 🦞❤️🐙 OpenClaw Hub

[![CI Tests](https://github.com/JeffSteinbok/openclaw-hub/actions/workflows/ci-tests.yml/badge.svg)](https://github.com/JeffSteinbok/openclaw-hub/actions/workflows/ci-tests.yml)

Public plugins, CLIs, services, and shared libraries for [OpenClaw](https://jeffsteinbok.github.io/octo-docs/). This repo contains the public pieces I use in my own assistant.

> **Building a new plugin?** Use [carapace-plugin-template](https://github.com/JeffSteinbok/carapace-plugin-template) to scaffold it as a standalone repo with the [Carapace Plugin SDK](https://github.com/JeffSteinbok/carapace-plugin-sdk).

---

## Plugins

| | Plugin | Description |
|---|--------|-------------|
| 🛡️ | [Agent Filesystem Guard](plugins/agent-fs-guard/) | Guard native file paths and optionally grant owner-scoped folder access |
| ✉️ | [Fastmail](plugins/fastmail/) | Send/search/read mail, work with calendars |
| 📊 | [Glances](plugins/glances/) | Live CPU, memory, disk metrics from a Glances server |
| 📚 | [Goodreads](plugins/goodreads/) | Search books and read your shelves via a headless browser |
| 🏠 | [Home Assistant](plugins/homeassistant/) | Control devices, query state, inspect activity |
| 📄 | [HTML to PDF](plugins/html-to-pdf/) | Convert HTML files to PDF via Chromium headless |
| 📅 | [ICS Calendar](plugins/ics-calendar/) | Read events from ICS feeds |
| 🖍️ | [Image Annotation](plugins/image-annotation/) | Draw boxes, arrows, circles and labels on local JPEG and PNG images |
| 👁️ | [LLMVision](plugins/llmvision/) | Image analysis workflows |
| 📝 | [Markdown to HTML](plugins/md-to-html/) | Convert extended Markdown to styled HTML |
| 🗂️ | [Obsidian Vault](https://github.com/JeffSteinbok/carapace-obsidian) | Read-only access to an Obsidian vault — search, read, and explore notes *(standalone repo)* |
| 🛰️ | [Octo Satellite](plugins/octo-satellite/) | Remote agent for running plugins on secondary machines |
| ✉️ | [Outlook](plugins/outlook/) | Microsoft Graph mail and calendar tools |
| 🗓️ | [Outlook Work Calendar](plugins/outlook-work-calendar/) | Work-focused Outlook calendar |
| 📑 | [Reporting](plugins/reporting/) | Render Markdown reports to HTML and PDF |
| 📸 | [Screenshot Capture](plugins/screenshot-capture/) | Capture screenshots from paired nodes, write to media store |
| 🎵 | [Spotify](plugins/spotify/) | Playback control and search |
| 📮 | [USPS Mail](plugins/usps-mail/) | Operator-facing USPS Informed Delivery tools |
| ⚖️ | [WeightWatchers](plugins/weightwatchers/) | WeightWatchers points and meal tracking |
| ❤️ | [Withings](plugins/withings/) | Health metrics from Withings devices |

Plugins with generated CLIs use the [Carapace Plugin SDK](https://github.com/JeffSteinbok/carapace-plugin-sdk) for CLI generation.

---

## Skills

Reusable agent skills. Each skill has a `SKILL.md` the agent reads to know how to use it, plus supporting scripts and assets.

| | Skill | Description |
|---|-------|-------------|
| 📁 | [ha-smb](skills/ha-smb/) | List, read and replace Home Assistant configuration files over SMB |
| 🎵 | [home-music](skills/home-music/) | Discover and control Home Assistant speakers by room or group |
| 📝 | [openclaw-issue](skills/openclaw-issue/) | Preview and file an approved upstream OpenClaw issue |
| ⬆️ | [upgrade](skills/upgrade/) | Preview an OpenClaw update, verify a backup and check health after approval |
| 📊 | [usage-report](skills/usage-report/) | Generate a weekly LLM API usage and cost report, render to PDF, post to a channel, and commit |

---

## CLIs

Lightweight command-line tools the agent runs as subprocesses. See [`clis/`](clis/) for when to use a CLI vs. a plugin.

| CLI | Description |
|-----|-------------|
| ⏳ [`waitlistme`](clis/waitlistme/) | Add yourself to a [Waitlist.me](https://www.waitlist.me) queue |

---

## MCP Servers

Model Context Protocol servers the gateway runs as subprocesses, registered with `openclaw mcp add`.

| | Server | Description |
|---|--------|-------------|
| 🗺️ | [MapKit](mcp/mapkit/) | Apple Maps via native MapKit: place lookup, drive times, directions, map images (macOS). Also a CLI, `applemaps` |

---

## Services & Libraries

| Component | Purpose |
|-----------|---------|
| 📮 [USPS Mail Action](libs/ts/mail_action_usps/) | USPS Informed Delivery digest processing |
| ⚡ [FastMail SSE](services/fastmail-sse/) | Live FastMail listener that feeds the mail runtime |

---

## Documentation

| Doc | Contents |
|-----|----------|
| [`DEVELOPMENT.md`](DEVELOPMENT.md) | Build instructions and project structure |
| [`TOOLS.md`](TOOLS.md) | Registry of tools the agent can call |
| [`CHANGELOG.md`](CHANGELOG.md) | Notable changes over time |
| [`SECURITY.md`](SECURITY.md) | Security policy and reporting |
