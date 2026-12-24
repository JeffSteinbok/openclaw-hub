# Changelog

## 2026-12-19

- Add guidance to the Upgrade skill on verifying recovery copies and retiring old rollbacks after health checks pass.

## 2026-12-18

- Keep Chromium PDF rendering in Reporting and HTML to PDF out of the macOS login keychain.

## 2026-12-13

- Include Image Annotation 1.0.0 in the release bundle.

## 2026-12-08

- Add weekly skill proposals for repeated interactive tool routines and dated stale-memory findings for human review.

## 2026-12-07

- Pin Fastmail SSE to package-tracking 1.0.6 so it shares the Gateway’s SQLite write lock.

## 2026-12-06

- Refresh the release bundle inventory and run webhook-proxy tests in CI.
- Build Outlook, Reporting, and Screenshot Capture from the root workspace.

- Add an optional pre-delivery decision policy to the USPS mail action, with legacy importance and routing as fallback.

- MCP bridge records completed tool outcomes for connection auditing.

## 2026-11-30

- Check camera media directory identities during Home Assistant captures and LLM Vision keyframe writes. Collage rendering uses verified file descriptors.

## 2026-11-26

### Added

- **mcp-bridge 0.3.1** logs the OAuth client ID from verified access tokens. Auth refusals omit the subject claim.

## 2026-11-25

### Changed

- **USPS Mail 1.1.1** bundles the JSON5 parser so managed installs can load the workspace resolver.
- **USPS Mail 1.1.0 and mail-action-usps 1.0.1** resolve workspaces from OpenClaw configuration. Existing rules, config and state remain readable during migration. Digest responses keep the absolute memory path, and agent handoffs use the workspace-relative path.
- **Home Assistant 1.2.1** saves camera snapshots and collages under the OpenClaw managed media directory. Camera requests prune generated JPEGs older than seven days. The `captureDir` option can retain the previous temporary location and its keyframe access.

### Fixed

- **Outlook Work Calendar** caps future coverage at 28 days including today, reports out-of-window dates, and returns distinct errors for HTTP failures and empty or malformed responses.

## 2026-11-04

### Fixed
- **reporting 1.1.0: `html_to_pdf` on macOS** — it only looked for `chromium-browser`, `chromium` or `google-chrome` on PATH, which a Mac doesn't have, so every PDF failed with "Chromium not found". It now tries `CHROMIUM_PATH` first, then PATH, then Chrome or Chromium in `/Applications` and the newest Chromium in Playwright's cache (`~/Library/Caches/ms-playwright`), where OpenClaw's browser tool installs one.

## 2026-10-26

### Added
- **homeassistant: `hass_notify`** — sends a phone notification through a Home Assistant `notify.*` service, but only to targets listed in the new `notifyTargets` config. Supports `title`, a tap-to-open `url` (`hassonic://` by default; set `notifyUrlSchemes` to change), and `interruptionLevel` (`passive`, `active`, `time-sensitive`; `critical` is refused). Lets a restricted agent notify people without being given `hass_service_call`. (#113)

## 2026-05-09

### Added
- **Built-in carrier status providers** — USPS, FedEx, and UPS status lookups now ship with `package_tracking_core` and auto-register when the plugin loads. No configuration needed.
- **Camoufox web scraper** — Python-based scraper using a stealth Firefox fork to extract tracking data from carrier websites. Handles bot detection, SPA hydration timing, and carrier-specific DOM/regex extraction.
- **Provider registry with fallback chain** — providers are tried in reverse registration order; external/API providers override built-ins. If a provider returns `null`, the next one is tried.
- **`addPackage()` extra param** — core `addPackage()` now accepts an optional `extra` record for carrier-specific metadata (e.g., `order_id` for Amazon).
- **`order_id` on `package_add` tool** — the plugin tool now accepts an `order_id` parameter for Amazon package tracking.
- **Satellite tracking endpoints** — FedEx and Amazon tracking endpoints added to octo-satellite plugin.

### Changed
- Providers moved from standalone `camoufox_status_provider` package into `package_tracking_core/src/providers/`.
- Plugin auto-registers built-in providers on startup (previously required manual `status_providers` config).
- README updated with Mermaid architecture diagram, provider extension guide, and prerequisites.

## 2026-05-07

### Added
- **CLI generation system** — all plugins can now run as standalone CLIs via `@openclaw/cli-shared`. The library introspects `createEntry()` metadata and generates CLI entry points at build time.
- Added `libs/ts/cli_shared` with runtime + build-time generator.
- Extracted `handlers.ts` (pure business logic) from all plugins.
- Added CLI Usage sections to all plugin READMEs and `PLUGIN_README_SHAPE.md`.
- Created READMEs for fastmail and usps-mail plugins.
- Comprehensive documentation overhaul: plugins/README.md, cli-shared README, main README update.

### Migrated
- Open-sourced the [Octo Satellite](plugins/octo-satellite/) and [WeightWatchers](plugins/weightwatchers/) plugins here.
- Renamed satellite directory to `octo-satellite`.

### Changed
- All plugin `package.json` files now include `bin` field and `generate-cli` build step.
- All plugin `tsup.config.ts` entries include `src/handlers.ts` and `src/adapter.ts`.
- Root `package.json` workspaces and build ordering fixed for CI.

## 2026-05-06

### Added
- **md-to-html** plugin — styled Markdown-to-HTML renderer with callouts, phase headers, total rows, and syntax highlighting tool.
- **html-to-pdf** plugin added to release manifest with CI support.
- **package-tracking** README with pluggable carrier status provider docs.
- DKIM/SPF/DMARC authentication checks on incoming mail in mail runtime.
- USPS custom rules guide with patterns, ordering, and testing tips.
- Dynamic action plugin loading and pluggable carrier status providers in mail pipeline.
- Node mock API for extracting tool metadata from TypeScript plugins in the docs bundle pipeline.

### Fixed
- `createEntry` pattern and fallback entry points in tool extraction for docs.

## 2026-05-05

### Added
- Dynamic action plugins and pluggable carrier status providers for the mail pipeline.

### Fixed
- **llmvision**: use binary-safe buffer collection for image fetch.

## 2026-05-04

### Fixed
- **withings**: use `action=requesttoken` for token refresh.

## 2026-05-03

### Added
- Extracted shared `@openclaw/plugin-utils` library from duplicated plugin boilerplate.

### Fixed
- **fastmail-sse**: deduplicate emails on JMAP state regression.

### Changed
- Plugin tests refactored to mock `@openclaw/plugin-utils` instead of `node:http/https`.

## 2026-05-02

### Added
- Complete Python-to-TypeScript migration: all libs, plugins, and fastmail-sse service ported to TypeScript.
- TypeScript-native versions of all remaining bridge plugins.

### Fixed
- Workspace lib exports pointed to source for resolution.
- Test spy registration for vitest v4 compatibility.

## 2026-04-19

### Added
- Turned `openclaw-hub` into a source-and-release repo instead of a GitHub Pages site.
- Root build/export scripts and Python plugin framework for mirrored plugins.
- `release-manifest.json` and GitHub Actions workflow for single downloadable bundle releases.
- MIT license.

### Changed
- Normalized mirrored plugin metadata and patch-bumped initial public artifact versions.
- Removed `config-backup` and `github` plugins from the public hub surface.
- Rewrote root README around shared mail runtime; switched releases away from per-plugin downloads.

## 2026-04-12

### Added
- Mirror public source from openclaw.

## 2026-03-04 – 2026-03-07

### Added
- Initial repository with skills/ and services/ structure.
- **fastmail-sse** service with JMAP push, mail triage, and notification pipeline.
- **fastmail** skill with JMAP Calendar integration, CalDAV scheduling, inbox search, RSVP tracking.
- **hass-camera-snapshot** skill.
- **opentable** availability skill.
- Jekyll docs site and GitHub Pages workflow.
- Secret scanning workflow with issue alerting.

### Changed
- Reorganized from flat to skills/ and services/ subdirectories.
- Removed migrated skills and services (moved to octo).
