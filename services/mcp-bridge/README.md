# mcp-bridge

An OAuth-protected MCP server that offers a **curated, config-defined** set of OpenClaw capabilities to outside agents:
a ChatGPT Dot, Claude, or anything else that speaks remote MCP with OAuth.

It is not a mirror of OpenClaw's tools. You declare a handful of intent-level tools ("house status", "calendar",
"change something", "send a message"), each tied to a risk tier, and the bridge does the rest: sign-in, condensing
results so they don't flood the client's context, and talking to OpenClaw as its own paired device.

```mermaid
flowchart LR
    C["Outside agent<br/>(ChatGPT, Claude, …)"] -->|"OAuth bearer token"| B["mcp-bridge<br/>/mcp"]
    C -. sign-in .-> A["Your OAuth provider<br/>(WorkOS AuthKit, Auth0, Keycloak…)"]
    B -->|"paired device<br/>operator.read + write"| G["OpenClaw Gateway"]
    G --> T["tools, under a dedicated<br/>agent's policy"]
    G --> AG["a dedicated agent<br/>(for requests that need judgment)"]
    G --> S["send (iMessage, Discord)<br/>to named destinations"]
```

## What you can reuse

| Part | What it gives you |
|---|---|
| **OAuth resource server** (`auth.ts`) | RFC 9728 protected resource metadata, the `401` + `WWW-Authenticate` challenge that starts ChatGPT's sign-in, JWT checks (signature via JWKS, `iss`, `aud` = your MCP URL, `exp`) and a `sub` allowlist. Works with any authorization server that issues JWT access tokens and honors resource indicators |
| **Paired Gateway device** (`gateway.ts`, `pair.ts`) | Pairs once with OpenClaw as its own operator device (no admin), stores an Ed25519 identity and device token, then calls `chat.send` / `agent.wait`, `tools.invoke` and `send`. Uses the official `@openclaw/gateway-client` |
| **Config-defined tools** (`config.ts`, `tools.ts`) | Tools as data: name, description, `read` or `change`, a few validated parameters, and one action: `invoke`, `ask` or `send` |
| **Condensers** (`condense.ts`) | `home-assistant-status` (~90 KB of raw state → ~1 KB) and `calendar-events` (sorted one-line events across calendars) |
| **Hardening** (`server.ts`, `index.ts`) | Stateless Streamable HTTP, fails closed without auth config, auth before the body is read, Host allowlist, POST only, 1 MiB body limit |

## Tool definitions

`MCP_BRIDGE_TOOLS` points at a JSON file. See [`tools.example.json`](tools.example.json).

Set `clientTools` in that file to map verified OAuth `client_id` claims to tool names.
The bridge lists and accepts only granted tools, plus the built-in `ping`. Clients with
no entry or no client ID receive only `ping`, including when `clientTools` is omitted.
Grant entries can reference configured names and `ping`. Replace `example-oauth-client-id`
with the verified client ID shown in the bridge log.

Replace the JSON file atomically and signal the running process with `SIGHUP` to reload.
The bridge reloads only the grants and checks names against the running tool definitions.
It retains the previous grants if parsing or validation fails. Check the log for confirmation.
Tool definition changes take effect on restart.

An optional structured `control_house` form is enabled when a change tool with
that name and an `ask` action declares `entity_id` and `action` in its parameters.
Declare both as optional enums and make `request` optional. The bridge accepts
only `switch.christmas_tree_switch` paired with `turn_on` or `turn_off`, or a
plain-English `request` by itself. The structured form invokes Home Assistant
tools under the Gateway policy for `external` and verifies the reported state
within about 2.5 seconds after connecting. It sends at most one service call.

```json
{
  "name": "home",
  "instructions": "What this server is for, and what it can't do.",
  "agent": "external",
  "timezone": "America/Los_Angeles",
  "ignoreEntities": ["light.status_led_*"],
  "clientTools": { "example-oauth-client-id": ["ping", "house_status", "calendar"] },
  "tools": [
    { "name": "house_status", "kind": "read", "description": "…",
      "invoke": [{ "tool": "hass_state_list", "args": { "domain": "light" }, "label": "Lights" }],
      "condense": "home-assistant-status" },
    { "name": "calendar", "kind": "read", "dateRange": true, "description": "…",
      "invoke": [{ "tool": "ics_calendar_fetch", "args": { "calendar_id": "family" }, "label": "Family" }],
      "condense": "calendar-events" },
    { "name": "control_house", "kind": "change", "description": "…",
      "params": { "request": { "type": "string", "maxLength": 500 } },
      "ask": { "prompt": "…Request: {request}" } },
    { "name": "send_message", "kind": "change", "send": true, "description": "…" }
  ]
}
```

| Field | Meaning |
|---|---|
| `kind` | `read` tools are annotated read-only, so clients like ChatGPT run them without asking. `change` tools aren't, so clients ask the user first |
| `invoke` | Call these OpenClaw tools directly (`tools.invoke`) under `agent`'s tool policy. No model involved |
| `condense` | Built-in condenser for the `invoke` results; without one, the raw outputs are returned |
| `dateRange` | Adds `range` (`today`, `tomorrow`, `this_week`, `next_7_days`) or `start`/`end` dates, mapped onto every call's `after`/`before` |
| `ask` | Send `prompt` to an agent (`agent`, or the tool's own) and return its reply. `{param}` placeholders are filled with validated values; strings are JSON-quoted so they read as data |
| `send` | Send to a named destination from the private destinations file; no model involved |
| `reminder` | Schedule a one-shot message. Configure `defaultChannel` and a `destinations` map from each allowed channel (`imessage` or `discord`) to a private named destination |
| `availability` | Required source calls for the read-only `find_free_time` tool. Use `ics_calendar_fetch` with only `args.calendar_id`, or `outlook_work_calendar_fetch` without arguments |
| `manageReminder` | Set to true for `list_reminders` (read), `cancel_reminder` or `reschedule_reminder` (change) |
| `params` | `enum`, `date` (YYYY-MM-DD) or `string` (with `maxLength`). A `read` tool that asks an agent can't take free text |

A reminder action exposes `text`, a future ISO 8601 `time` with a UTC offset, and
an optional `channel`. The bridge persists pending reminders in its private device
directory and resumes them on restart. Use a dedicated device directory for each
bridge process. At delivery time the bridge uses the same paired
Gateway `send` method as messaging. The configured recipient must still match the
one selected at scheduling. An interrupted or failed send leaves a private
`.sending` record for inspection. The bridge does not automatically resend an
unconfirmed delivery.

Grant each tool separately in `clientTools`. The authenticated subject and client
registration jointly own new reminders. All chats using that registration share them.
Legacy jobs still deliver but cannot be managed. Listing returns at most 20 pending IDs,
times, channels and 120-character untrusted previews. Confirm ambiguous requests
before supplying an exact ID for cancellation or an ID and offset-aware future
`time` for rescheduling. Neither action changes a route or a message.

For `find_free_time`, send offset-aware future `start` and `end` within seven days of
each other and `minutes` (5–480). Up to three gaps are returned in the configured
timezone. Use updated calendar plugins on Node 24. ICS uses the host timezone,
which must match the bridge, and published work calendars use Pacific time.
Each source must return fresh coverage for the requested dates. Missing coverage
or unsupported calendar data prevents a suggestion.

## Setup

1. **Build:** `npm ci && npm run build && npm test`.
2. **Agent:** create a dedicated OpenClaw agent for outside assistants with only the tools you want reachable, and point
   `agent` at it. `invoke` calls run under its tool policy, so plugin guards scoped to that agent still apply.
3. **Pair once** (the shared Gateway token is used for this command only, never stored):
   ```bash
   OPENCLAW_GATEWAY_TOKEN=… node dist/pair.js
   openclaw devices list   # mcp-bridge: role operator, scopes operator.read + operator.write
   ```
4. **Destinations** (optional), in `MCP_BRIDGE_DEVICE_DIR/destinations.json` (mode 600, never in a repo):
   `{ "owner": { "channel": "imessage", "to": "+1…" }, "family": { "channel": "discord", "to": "channel:<id>" } }`
5. **OAuth provider:** register the MCP URL as a resource (WorkOS calls it a resource indicator; set it as the default),
   enable client registration (Client ID Metadata Documents and/or Dynamic Client Registration), and restrict sign-up.
6. **Publish** the MCP URL over HTTPS on **port 443** (ChatGPT won't connect to other ports). With Tailscale Funnel,
   mount `/mcp`, `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server` onto the bridge.
7. **Run** with an env file holding the settings below, then add the server in your client with OAuth. The first
   sign-in gets `403` until you add the user ID from your OAuth provider to `MCP_BRIDGE_ALLOWED_SUBJECTS`.

| Env | Required | Description |
|---|---|---|
| `MCP_BRIDGE_TOOLS` | yes | Tool definitions JSON |
| `MCP_BRIDGE_RESOURCE` | yes | Public MCP URL, e.g. `https://<host>/mcp`; must match the provider's resource indicator |
| `MCP_BRIDGE_ISSUER` | yes | OAuth issuer, exactly as in tokens' `iss` |
| `MCP_BRIDGE_JWKS_URL` | no | Signing keys; default is `jwks_uri` from the issuer's metadata |
| `MCP_BRIDGE_ALLOWED_SUBJECTS` | no | Comma-separated `sub` values allowed in; empty means nobody |
| `MCP_BRIDGE_DEVICE_DIR` | no | Device identity, token and destinations (default `~/.openclaw/secrets/mcp-bridge`) |
| `MCP_BRIDGE_GATEWAY_URL` | no | Default `ws://127.0.0.1:18789` |
| `MCP_BRIDGE_ALLOWED_HOSTS` | no | Host allowlist; default loopback plus the resource's host |
| `MCP_BRIDGE_PORT` | no | Default 18793 |

Keep hostnames, issuer subdomains and user IDs in the env file, not in a repo.

## Security model

- **The front door is the OAuth check.** Every `/mcp` request needs a valid token for this resource from an allowed
  user, checked before the request body is read.
- **Reads can't be talked into changes.** `read` tools only take enums and dates, never free text into an agent.
- **Changes are confirmed by the client and checked by OpenClaw.** `change` tools are annotated as such; what an agent
  may actually do is decided by its tool policy and any guard plugins.
- **Sending bypasses models.** Only named destinations exist; the handles live in a private file.
- **The bridge is trusted local software.** Its device has `operator.write`, which OpenClaw also uses for `chat.send` to
  any agent, `tools.invoke`, and `send`. The bridge's code keeps itself to the configured tools; if the bridge process
  itself were compromised, those would be reachable. OpenClaw has no per-device agent restriction today (named roles
  do this for verified user profiles, not devices), and the session-only scopes need a verified user profile. Treat
  the bridge like any other paired operator client.
- **Commands are defused.** Agent prompts starting with `/` or `!` are prefixed so they aren't read as OpenClaw
  commands (the flag that would suppress them needs admin scope).

## Logs

Requests are logged with the path and verified token’s `client_id` (`client=-` when unavailable).
Successful OAuth authentication on a private Unix listener adds the validated client IP from Tailscale Serve and labels the route as Funnel or tailnet. TCP requests and malformed or absent forwarding metadata are logged with an unknown origin. The log omits Tailscale user identities and raw user-agent strings. Signed-in requests and rejections record a bounded user-agent family for diagnostic counts.
An intentional missing-token probe over direct TCP loopback can carry a health-check marker in its rejection log.

Set `MCP_BRIDGE_PROXY_SOCKET_DIR` to an absolute owner-only directory to enable the private proxy listeners.
Configure Serve or Funnel to forward `/mcp` to `unix:<directory>/mcp.sock`, `/.well-known/oauth-protected-resource`
to `unix:<directory>/resource.sock`, and `/.well-known/oauth-authorization-server` to `unix:<directory>/auth.sock`.
Each listener restores its own mount prefix because Tailscale strips it. The bridge checks Serve’s forwarded
original host against the host allowlist. The private socket directory limits trust to the bridge user and
privileged local processes such as the Tailscale daemon. The bridge rejects macOS ACLs on the socket directory.
The direct TCP listener remains available for local probes and is bound before socket setup. On macOS,
a directory lock also serializes proxy startup across different TCP ports. Socket cleanup requires a
failed connection and an unchanged socket entry.
Refusals include the reason, and sends include only the destination name.

Completed tool handlers emit one `tool outcome` audit line with the verified OAuth client ID, validated origin, configured tool name, outcome, and a server-generated UUID. Audit records contain only these fields.
