# 📮 USPS Mail Action

A mail action for the 📬 [Carapace Mail Runtime](https://github.com/JeffSteinbok/carapace-mail-runtime) that processes USPS Informed Delivery digest emails. It parses the digest HTML, runs vision analysis on each scan image, applies user-defined classification rules, routes notifications, and writes long-term mail memory.

> **Package:** `@openclaw/mail-action-usps`

---

## Quick Start

### 1. Install

```sh
cd libs/ts/mail_action_usps
npm install
npm run build
```

### 2. Register with the mail runtime

This action registers itself as `process_usps_digest` on the 📬 [Carapace Mail Runtime](https://github.com/JeffSteinbok/carapace-mail-runtime) action registry. Add it as an action plugin in your mail runtime config:

```json
{
  "action_plugins": [
    "/path/to/openclaw-hub/libs/ts/mail_action_usps/dist/register.js"
  ]
}
```

### 3. Create a mail rule to trigger it

In your `fastmail-sse-config.json` (or equivalent mail source config), add a rule that matches USPS Informed Delivery emails and dispatches them to this action:

```json
{
  "mail_rules": [
    {
      "id": "usps-informed-delivery",
      "accounts": ["<your-account-id>"],
      "match": {
        "sender_domain": "usps.com",
        "subject_contains": ["Informed Delivery"]
      },
      "actions": [
        {
          "name": "process_usps_digest",
          "params": {
            "workspace_agent": "mail",
            "memory_agent": "main",
            "vision_agent": "vision",
            "agent": "main"
          }
        }
      ],
      "continue": false
    }
  ]
}
```

### 4. Configure classification rules (optional)

The agent workspace follows the OpenClaw configuration. During migration, an existing rules, config, or state file under `~/.openclaw/agents/<workspace_agent>/workspace/` is used with a warning when the corresponding file is absent from the resolved workspace.

Create `usps-mail/rules.json` in the resolved workspace for `workspace_agent` to customize classification after vision analysis:

```json
{
  "version": "1.2",
  "rules": [
    { "sender_contains": "county assessor", "importance": "high" },
    { "addressee_contains": "former resident", "importance": "low" }
  ]
}
```

Rules are **first match wins**. See [`docs/custom-rules.md`](docs/custom-rules.md) for the full guide.

### 5. Configure notification routing (optional)

Create `usps-mail/config.json` in the resolved workspace for `workspace_agent` to route notifications to different recipients:

```json
{
  "routing": {
    "alice": { "channel": "discord", "target": "<channel-id>", "addressee_patterns": ["alice"], "summary": true },
    "bob": { "channel": "discord", "target": "<channel-id>", "addressee_patterns": ["bob", "acme studio"] },
    "default": { "channel": "discord", "target": "<channel-id>", "summary": true }
  }
}
```

| Field | Purpose |
|------|---------|
| `channel`, `target` | Where this route's notifications are sent |
| `addressee_patterns` | Case-insensitive substrings of the addressee that select this route |
| `summary` | Append a count of the day's routine and junk pieces |

Routes are checked in order and the first match wins, so put the route that should receive joint mail ("Alice & Bob") first. Addressees that match no route go to `default`.

---

## What it does

When a USPS Informed Delivery email arrives and matches your mail rule, the action:

1. **Parses** the digest HTML and detects the delivery date
2. **Analyzes** each scan image via a vision agent (sender, addressee, description, mail class)
3. **Classifies** each mailpiece using your rules (importance: urgent → junk)
4. **Persists** structured history in `usps_analysis.json`
5. **Notifies** recipients based on routing config (higher-priority items only)
6. **Writes** monthly mail memory for long-term recall
7. **Hands off** a structured summary to a downstream agent for any follow-up

### Rule operators

| Operator | Meaning |
|----------|---------|
| `<field>_contains` | Substring must be present (case-insensitive) |
| `<field>_not_contains` | Substring must be absent |
| `<field>_equals` | Exact normalized match |
| `<field>_not_equals` | Exact normalized mismatch |

Fields: `addressee`, `sender`, `description`, `mail_class`, `address_method`

### Importance levels

`urgent` · `high` · `medium` · `low` · `junk` · `ad` · `unknown`

---

## Interactive use

The [`usps-mail` plugin](../../../plugins/usps-mail/README.md) wraps this package as OpenClaw tools (`usps_process_digest`, `usps_lookup`, `usps_rules`) for manual/interactive use. It does not implement a separate USPS system — it calls directly into this library.

---

## Architecture

For internals — module layout, agent boundaries, the two-phase rule system, vision/memory agent design, and the full processing pipeline — see [**ARCHITECTURE.md**](ARCHITECTURE.md).

---

## 🔗 Related

| | Component | Description |
|---|-----------|-------------|
| 📬 | [Carapace Mail Runtime](https://github.com/JeffSteinbok/carapace-mail-runtime) | Rule engine and action registry that dispatches to this action |
| ⚡ | [FastMail SSE](../../../services/fastmail-sse/README.md) | Email source that feeds digests into the mail runtime |
| 📧 | [`usps-mail` plugin](../../../plugins/usps-mail/README.md) | Interactive tool surface for manual USPS processing |
| 📖 | [Custom rules guide](docs/custom-rules.md) | Full guide to writing USPS classification rules |


## Optional pre-delivery policy

Set `decision_policy_module` in the action parameters to an absolute path to a trusted local module exporting an async `decideMailpieces(pieces, context)` function. It receives copies of successfully analyzed pieces after legacy rules, plus the digest date and routing config path. Return one entry per piece with optional `importance` and `recipient` fields. Importance can only increase. A recipient must be a configured route key with a nonblank target. Use an undefined entry or omit a field to keep the legacy value. An unavailable module or rejected evaluation leaves legacy routing in effect. Policies should bound external calls so a slow provider cannot indefinitely hold delivery.

## Optional model-first policy

Set `priority_mode` to `facts-v1` and supply an absolute `decision_policy_module` exporting `decideFacts`. The action validates scan observations, measures image dimensions, skips local priority rules and expects one verdict per piece with a five-level importance, confidence and optional recipient. The module returns the SHA-256 rubricVersion and ordered verdicts. Failed judgments stay unresolved except for protected notices. Only the pipeline sends alerts. Facts mode writes memory directly and returns a status log without launching an agent. Both rules share a SQLite ledger under the OpenClaw state directory at `state/usps-delivery.sqlite`. A transaction claims the SHA-256 of the scan bytes together with the resolved channel and target before a send. Forwarding the same bytes with a new filename or CID keeps the same claim. Only hashes for successful sends persist. On failure, retry the digest to send the remaining alerts. Remove the mode to use legacy priority rules.
