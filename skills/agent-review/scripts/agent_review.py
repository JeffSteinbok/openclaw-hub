#!/usr/bin/env python3
"""
Agent Review — weekly self-improvement extraction script.

Purpose:
  Scans Octo's trajectory JSONL files (session logs) and daily memory markdown
  files to surface tool failures, cron errors, and repeated friction patterns
  that the agent-review cron skill uses to generate weekly improvement suggestions.

Data sources:
  ~/.openclaw/agents/*/agent/openclaw-agent.sqlite  — live session transcripts
                                                     (transcript_events, OpenClaw 2026.9.x+)
  ~/.openclaw/agents/*/sessions/*.jsonl.{deleted,reset}.*  — legacy JSONL archives
  ~/.openclaw/agents/*/memory/YYYY-MM-DD.md         — daily memory notes

Output:
  JSON summary printed to stdout, containing:
    - tool_errors:  {tool_name: {count, errors: [str]}}
    - cron_errors:  {job_name/session_key: {count, errors: [str]}}
    - cron_stats:   {total_cron_sessions, errored_sessions, ok_sessions}
    - memory_flags: [str]  — lines from memory files containing correction/issue signals
    - source_health: diagnostics to avoid silent partial scans
    - window_days:  int

Usage:
  python3 agent_review.py              # last 7 days (default)
  python3 agent_review.py --days 14   # last 14 days
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

# ── Config ───────────────────────────────────────────────────────────────────
OPENCLAW_DIR = Path.home() / ".openclaw"
AGENTS_DIR = OPENCLAW_DIR / "agents"
DEFAULT_REPORT_DIR = Path(
    os.environ.get("AGENT_REVIEW_OUT_DIR", str(OPENCLAW_DIR / "reports" / "agent-review"))
)

# Substring that indicates a cron/automated run in the `source` field
# source format: agent:<name>:cron:<job_id>:run:<session_id>
CRON_SOURCE_MARKER = ":cron:"

# Keywords in memory files that signal a correction, failure, or friction event
CORRECTION_KEYWORDS = [
    r"\bcorrect(ed|ion)\b",
    r"\bwrong\b",
    r"\bactually[,\s]",
    r"\bno,\s",
    r"\bfailed\b",
    r"\bfailure\b",
    r"\bbroken\b",
    r"\bbug\b",
    r"\berror\b",
    r"\btimeout\b",
    r"\bUnknown Channel\b",
    r"\bcouldn't\b",
    r"\bcould not\b",
    r"\bdidn't work\b",
    r"\bdid not work\b",
    r"\bfriction\b",
    r"\bretry\b",
    r"\breask\b",
    r"\bre-ask\b",
]
CORRECTION_PATTERN = re.compile("|".join(CORRECTION_KEYWORDS), re.IGNORECASE)

# Max error message characters stored per unique error
MAX_ERROR_LEN = 200
# Max unique error messages stored per tool
MAX_ERRORS_PER_TOOL = 5
# Max memory flag lines to return
MAX_MEMORY_FLAGS = 30
# Max diagnostics captured per scan surface
MAX_DIAGNOSTIC_ISSUES = 20
FINGERPRINT_STATE_FILE = OPENCLAW_DIR / "state" / "agent-review" / "fingerprints.json"
FINGERPRINT_BACKUP_DIR = OPENCLAW_DIR / "state" / "agent-review" / "backups"
FINGERPRINT_BACKUP_RETENTION_DAYS = 21
DEFAULT_ISSUE_REPO = os.environ.get("AGENT_REVIEW_ISSUE_REPO", "")
DEFAULT_ISSUE_LABELS = ["agent-review", "auto-filed"]
PACIFIC = ZoneInfo("America/Los_Angeles")
MAX_SKILL_PROPOSALS = 3
MAX_STALE_FINDINGS = 30


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Extract weekly agent review diagnostics.")
    parser.add_argument(
        "--metadata-only-agent", action="append", default=[],
        help="Count failures by agent and error type without excerpts or memory. Repeat for multiple agents.",
    )
    parser.add_argument("--exclude-agent", action="append", default=[], help="Skip this agent before reading session or memory content. Repeat for multiple agents.")
    parser.add_argument(
        "--days",
        type=int,
        default=7,
        help="Rolling window in days (1-30, default: 7).",
    )
    parser.add_argument(
        "--file-issues",
        action="store_true",
        help="File GitHub issues for recurring high-confidence findings.",
    )
    parser.add_argument(
        "--issue-repo",
        default=DEFAULT_ISSUE_REPO,
        help=f"GitHub repository for issue filing (default: {DEFAULT_ISSUE_REPO}).",
    )
    parser.add_argument(
        "--issue-min-count",
        type=int,
        default=3,
        help="Minimum finding count in this run to consider issue filing (default: 3).",
    )
    parser.add_argument(
        "--issue-min-runs",
        type=int,
        default=2,
        help="Minimum runs where this finding recurred before filing (default: 2).",
    )
    parser.add_argument(
        "--issue-max-open-per-run",
        type=int,
        default=3,
        help="Maximum new issues to open in a single run (default: 3).",
    )
    parser.add_argument(
        "--state-file",
        default=str(FINGERPRINT_STATE_FILE),
        help=f"Fingerprint state file (default: {FINGERPRINT_STATE_FILE}).",
    )
    parser.add_argument(
        "--output-dir",
        default=str(DEFAULT_REPORT_DIR),
        help=f"Directory to write JSON report files (default: {DEFAULT_REPORT_DIR}).",
    )
    parser.add_argument(
        "--backup-retention-days",
        type=int,
        default=FINGERPRINT_BACKUP_RETENTION_DAYS,
        help=f"Fingerprint backup retention in days (default: {FINGERPRINT_BACKUP_RETENTION_DAYS}).",
    )
    parsed = parser.parse_args()
    if parsed.days < 1 or parsed.days > 30:
        parser.error("--days must be between 1 and 30")
    if parsed.issue_min_count < 1:
        parser.error("--issue-min-count must be >= 1")
    if parsed.issue_min_runs < 1:
        parser.error("--issue-min-runs must be >= 1")
    if parsed.issue_max_open_per_run < 1:
        parser.error("--issue-max-open-per-run must be >= 1")
    if parsed.backup_retention_days < 1:
        parser.error("--backup-retention-days must be >= 1")
    if parsed.file_issues and not parsed.issue_repo:
        parser.error("--file-issues requires --issue-repo (or the AGENT_REVIEW_ISSUE_REPO env var)")
    return parsed


def add_issue(bucket: list[str], message: str) -> None:
    if len(bucket) < MAX_DIAGNOSTIC_ISSUES:
        bucket.append(message)


def normalize_error(text: str) -> str:
    lowered = text.lower()
    lowered = re.sub(r"[0-9a-f]{8}-[0-9a-f-]{27,36}", "<uuid>", lowered)
    lowered = re.sub(r"\b\d+\b", "<n>", lowered)
    lowered = re.sub(r"\s+", " ", lowered).strip()
    if not lowered:
        return "unknown-error"
    return lowered[:140]


def make_fingerprint(material: str) -> str:
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


def load_fingerprint_state(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {"version": 1, "fingerprints": {}}
    with path.open(encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise RuntimeError(f"Invalid fingerprint state format: {path}")
    if "fingerprints" not in data or not isinstance(data["fingerprints"], dict):
        raise RuntimeError(f"Invalid fingerprint state schema: {path}")
    data.setdefault("version", 1)
    return data


def backup_fingerprint_state(state_file: Path, now: datetime, retention_days: int) -> str | None:
    if not state_file.exists():
        return None

    FINGERPRINT_BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    backup_path = FINGERPRINT_BACKUP_DIR / f"fingerprints-{now.strftime('%Y-%m-%dT%H-%M-%SZ')}.json"
    shutil.copy2(state_file, backup_path)

    cutoff = now - timedelta(days=retention_days)
    for old_backup in FINGERPRINT_BACKUP_DIR.glob("fingerprints-*.json"):
        mtime = datetime.fromtimestamp(old_backup.stat().st_mtime, tz=timezone.utc)
        if mtime < cutoff:
            old_backup.unlink()
    return str(backup_path)


def save_fingerprint_state(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = path.with_suffix(".tmp")
    with temp_path.open("w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, sort_keys=True)
        f.write("\n")
    temp_path.replace(path)


def safe_reference(value: str, limit: int = 220) -> str:
    """Keep identifiers and paths literal when publishing citations."""
    return re.sub(r"[^a-zA-Z0-9_.:/#@+ -]", "_", value)[:limit]


def error_citations(payload: dict) -> str:
    return "".join(f"\n- Evidence ({item['date']} PT) · `{safe_reference(item['agent'])}` · `{safe_reference(item['source'])}`"
                   for item in payload.get("evidence", []))


def build_issue_candidates(
    tool_errors: dict[str, dict[str, Any]],
    cron_errors: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    candidates: list[dict[str, Any]] = []

    for tool_name, payload in tool_errors.items():
        errors = payload.get("errors") or []
        exemplar = normalize_error(errors[0] if errors else "unknown-error")
        key = f"tool:{tool_name}:{exemplar}"
        fp = make_fingerprint(key)
        count = int(payload.get("count", 0))
        candidates.append(
            {
                "fingerprint": fp,
                "fingerprint_material": key,
                "kind": "tool_error",
                "name": tool_name,
                "count": count,
                "exemplar_error": exemplar,
                "title": f"Recurring tool failure: {safe_reference(tool_name, 80)}",
                "body": (
                    "Automated finding from weekly agent review.\n\n"
                    f"- Category: tool error\n"
                    f"- Tool: `{safe_reference(tool_name, 80)}`\n"
                    f"- Weekly occurrences: {count}\n"
                    "\n"
                    "This was auto-filed because the issue recurred above the configured threshold."
                    + error_citations(payload)
                ),
            }
        )

    for session_key, payload in cron_errors.items():
        errors = payload.get("errors") or []
        exemplar = normalize_error(errors[0] if errors else "cron-session-error")
        key = f"cron:{session_key}:{exemplar}"
        fp = make_fingerprint(key)
        count = int(payload.get("count", 0))
        candidates.append(
            {
                "fingerprint": fp,
                "fingerprint_material": key,
                "kind": "cron_error",
                "name": session_key,
                "count": count,
                "exemplar_error": exemplar,
                "title": f"Recurring cron failure: {safe_reference(session_key, 160)}",
                "body": (
                    "Automated finding from weekly agent review.\n\n"
                    f"- Category: cron error\n"
                    f"- Session key: `{safe_reference(session_key)}`\n"
                    f"- Weekly occurrences: {count}\n"
                    "\n"
                    "This was auto-filed because the issue recurred above the configured threshold."
                    + error_citations(payload)
                ),
            }
        )

    return sorted(candidates, key=lambda item: item["count"], reverse=True)


def sync_fingerprint_state(
    state: dict[str, Any],
    candidates: list[dict[str, Any]],
    now: datetime,
) -> None:
    fp_store = state["fingerprints"]
    now_iso = now.isoformat()

    for item in candidates:
        fp = item["fingerprint"]
        entry = fp_store.get(fp)
        if entry is None:
            entry = {
                "kind": item["kind"],
                "name": item["name"],
                "fingerprint_material": item["fingerprint_material"],
                "first_seen": now_iso,
                "times_seen": 0,
                "status": "open",
            }
            fp_store[fp] = entry

        entry["last_seen"] = now_iso
        entry["times_seen"] = int(entry.get("times_seen", 0)) + 1
        entry["last_weekly_count"] = item["count"]
        entry["last_error"] = item["exemplar_error"]


def create_github_issue(repo: str, title: str, body: str, labels: list[str]) -> tuple[bool, str]:
    cmd = ["gh", "issue", "create", "--repo", repo, "--title", title, "--body", body]
    for label in labels:
        cmd.extend(["--label", label])

    completed = subprocess.run(cmd, capture_output=True, text=True, check=False)
    stdout = completed.stdout.strip()
    stderr = completed.stderr.strip()
    if completed.returncode != 0:
        return False, stderr or stdout or "gh issue create failed"
    if not stdout:
        return False, "gh issue create succeeded without URL output"
    return True, stdout.splitlines()[-1].strip()


def find_existing_proposal(repo: str, title: str) -> bool:
    # GraphQL search may return similar titles. Require an exact match and
    # treat GitHub's NOT_PLANNED reason (or an explicit declined label) as declined.
    completed = subprocess.run(
        ["gh", "issue", "list", "--repo", repo, "--state", "all",
         "--search", f'"{title}" in:title', "--limit", "100",
         "--json", "title,state,stateReason,labels"],
        capture_output=True, text=True, check=True, timeout=30,
    )
    return any(
        issue["title"].casefold() == title.casefold()
        and (issue["state"] == "OPEN" or issue["stateReason"] == "NOT_PLANNED"
             or any(label["name"].casefold() == "declined" for label in issue["labels"]))
        for issue in json.loads(completed.stdout)
    )


def maybe_file_issues(
    *,
    state: dict[str, Any],
    candidates: list[dict[str, Any]],
    now: datetime,
    repo: str,
    min_count: int,
    min_runs: int,
    max_open_per_run: int,
    enabled: bool,
) -> dict[str, Any]:
    result: dict[str, Any] = {
        "enabled": enabled,
        "repo": repo,
        "min_count": min_count,
        "min_runs": min_runs,
        "max_open_per_run": max_open_per_run,
        "opened": [],
        "skipped": [],
        "errors": [],
    }

    if not enabled:
        return result

    opened = 0
    proposals_opened = 0
    fp_store = state["fingerprints"]
    now_iso = now.isoformat()

    for item in candidates:
        fp = item["fingerprint"]
        entry = fp_store[fp]
        existing_issue = entry.get("issue", {})
        has_opened_issue = bool(existing_issue.get("url"))

        is_proposal = item["kind"] == "skill_proposal"
        needs_recurrence = item["kind"] not in ("skill_proposal", "stale_memory")
        if needs_recurrence and item["count"] < min_count:
            result["skipped"].append({"fingerprint": fp, "reason": "below_min_count", "count": item["count"]})
            continue
        if needs_recurrence and int(entry.get("times_seen", 0)) < min_runs:
            result["skipped"].append(
                {
                    "fingerprint": fp,
                    "reason": "below_min_runs",
                    "times_seen": int(entry.get("times_seen", 0)),
                }
            )
            continue
        if has_opened_issue:
            result["skipped"].append({"fingerprint": fp, "reason": "already_linked", "issue": existing_issue})
            continue
        if opened >= max_open_per_run:
            result["skipped"].append({"fingerprint": fp, "reason": "run_limit_reached"})
            continue

        if is_proposal:
            if proposals_opened >= MAX_SKILL_PROPOSALS:
                result["skipped"].append({"fingerprint": fp, "reason": "skill_limit_reached"})
                continue
            try:
                if find_existing_proposal(repo, item["title"]):
                    result["skipped"].append({"fingerprint": fp, "reason": "existing_proposal"})
                    continue
            except (OSError, subprocess.SubprocessError, ValueError):
                result["errors"].append({"fingerprint": fp, "error": "proposal_duplicate_check_failed"})
                continue

        body = f"{item['body']}\n\n- Fingerprint: `{fp}`"
        ok, payload = create_github_issue(
            repo=repo,
            title=item["title"],
            body=body,
            labels=DEFAULT_ISSUE_LABELS,
        )
        if not ok:
            if item["kind"] == "metadata_only_error":
                payload = "issue_create_failed"
            result["errors"].append({"fingerprint": fp, "error": payload})
            entry["last_issue_attempt_at"] = now_iso
            entry["last_issue_attempt_error"] = payload
            continue

        entry["issue"] = {"url": payload}
        entry["last_issue_attempt_at"] = now_iso
        entry["last_issue_attempt_error"] = None
        opened += 1
        proposals_opened += is_proposal
        result["opened"].append({"fingerprint": fp, "issue_url": payload, "title": item["title"]})

    return result


def _extract_error_from_message(msg: dict) -> str:
    """Extract the best error string from a toolResult message dict."""
    details = msg.get("details")
    if not isinstance(details, dict):
        details = {}
    # Prefer the explicit error field, then aggregated output, then content text
    error_msg = details.get("error") or ""
    if not error_msg:
        error_msg = details.get("aggregated") or ""
    if not error_msg:
        content = msg.get("content") or []
        if isinstance(content, list) and content:
            first = content[0]
            if isinstance(first, dict):
                error_msg = first.get("text") or ""
    return str(error_msg)


def _is_tool_error(msg: dict) -> bool:
    """Return True if this toolResult message represents an error/failure."""
    if msg.get("isError"):
        return True
    details = msg.get("details")
    return isinstance(details, dict) and details.get("status") in ("error", "failed")


def _parse_legacy_session_file(
    path: Path,
    agent: str,
    since_ts: datetime,
    stats: dict,
    issues: list[str],
    metadata_only: bool = False,
) -> list[dict]:
    """
    Parse a legacy per-session JSONL file (*.jsonl.deleted.* or *.jsonl.reset.*).

    Schema: each line is a JSON object with top-level ``type`` and ``timestamp``
    (ISO-8601 string).  Tool results appear as::

        {"type": "message", "timestamp": "...", "message": {
            "role": "toolResult", "toolName": "...",
            "isError": true/false,
            "details": {"status": "error"|"failed"|..., "error": "..."},
            "content": [{"type": "text", "text": "..."}]
        }}

    Cron sessions are identified by the first user message whose ``content``
    starts with ``[cron:``.
    """
    events: list[dict] = []

    # Derive session_id from the file stem before the first dot
    session_id = path.name.split(".")[0]

    # Option B: detect and decompress .zst files; plain open() on a zstd binary
    # produces garbled text that can parse as non-dict JSON and cause crashes.
    if path.name.endswith(".zst"):
        try:
            result = subprocess.run(
                ["zstd", "-d", "-c", str(path)],
                capture_output=True,
                check=True,
            )
        except (subprocess.CalledProcessError, FileNotFoundError) as exc:
            stats["files_unreadable"] += 1
            if not metadata_only:
                add_issue(issues, f"unreadable trajectory file {path}: {exc}")
            return events
        raw_lines: list[str] = result.stdout.decode("utf-8", errors="replace").splitlines()
    else:
        try:
            handle = path.open(encoding="utf-8", errors="replace")
        except OSError as exc:
            stats["files_unreadable"] += 1
            if not metadata_only:
                add_issue(issues, f"unreadable trajectory file {path}: {exc}")
            return events
        with handle:
            raw_lines = handle.readlines()

    stats["files_read"] += 1
    records: list[tuple[str, dict]] = []
    for line_no, raw_line in enumerate(raw_lines, start=1):
        try:
            d = json.loads(raw_line)
        except (json.JSONDecodeError, UnicodeDecodeError):
            stats["malformed_json_lines"] += 1
            continue

        # Option A: guard against non-dict JSON values (e.g. integers parsed
        # from garbled binary content — belt-and-suspenders with Option B)
        if isinstance(d, dict):
            records.append((f"{path}:{line_no}", d))

    return _parse_session_records(
        records=records,
        agent=agent,
        session_id=session_id,
        since_ts=since_ts,
        stats=stats,
        issues=issues,
        metadata_only=metadata_only,
    )


def _parse_session_records(
    records: list[tuple[str, dict]],
    agent: str,
    session_id: str,
    since_ts: datetime,
    stats: dict,
    issues: list[str],
    session_key_hint: str = "",
    metadata_only: bool = False,
) -> list[dict]:
    """
    Extract error events from one session's transcript records, in order.

    ``records`` are ``(location, record)`` pairs in the transcript event schema
    shared by legacy JSONL files and the SQLite ``transcript_events`` table.
    ``session_key_hint`` is the stored session key when known (SQLite); cron
    runs are then recognised from it even if the ``[cron:`` user message has
    been archived out of the window.
    """
    events: list[dict] = []
    default_key = session_key_hint or f"agent:{agent}:{session_id}"
    session_key: str = session_key_hint  # synthesised from session id + cron job name
    is_cron: bool = CRON_SOURCE_MARKER in session_key_hint
    cron_resolved: bool = False  # stop scanning for cron marker once found
    last_in_window: datetime | None = None
    manual_turn = False
    turn_tools: list[tuple[str, datetime, str]] = []
    failed_turn = False

    def record_turn() -> None:
        names = tuple(tool for tool, _, _ in turn_tools)
        if is_cron or failed_turn or not (2 <= len(names) <= 8 and len(set(names)) >= 2):
            return
        _, timestamp, location = turn_tools[0]
        events.append({
            "event_type": "manual_routine", "agent": agent, "session_id": session_id,
            "date": timestamp.astimezone(PACIFIC).date().isoformat(),
            "source": location, "tools": names,
        })

    for location, d in records:
        # Timestamp: top-level ISO string field (NOT "ts")
        ts_str = d.get("timestamp", "")
        if not ts_str:
            # Some older lines use numeric epoch ms — skip gracefully
            continue
        try:
            ts = datetime.fromisoformat(str(ts_str).replace("Z", "+00:00"))
            if ts.tzinfo is None:
                ts = ts.replace(tzinfo=timezone.utc)
        except (TypeError, ValueError):
            stats["invalid_timestamps"] += 1
            if not metadata_only and stats["invalid_timestamps"] <= MAX_DIAGNOSTIC_ISSUES:
                add_issue(issues, f"invalid timestamp in {location}: {ts_str!r}")
            continue

        record_type = d.get("type", "")
        if metadata_only:
            if ts < since_ts:
                continue
            if record_type == "message":
                msg = d.get("message")
                if not isinstance(msg, dict) or msg.get("role") != "toolResult" or not _is_tool_error(msg):
                    continue
                record_type = "tool.error"
            if record_type in ("tool.error", "tool.failed", "session.error", "session.timeout", "run.error", "run.timeout"):
                events.append({"agent": agent, "event_type": record_type})
            continue

        if ts >= since_ts:
            last_in_window = ts

        # ── Detect cron session from first user message ──────────────────
        if not cron_resolved and record_type == "message":
            msg = d.get("message") or {}
            if msg.get("role") == "user":
                content = msg.get("content", "")
                cron_text = ""
                if isinstance(content, str):
                    cron_text = content
                elif isinstance(content, list) and content:
                    first_block = content[0]
                    if isinstance(first_block, dict):
                        cron_text = first_block.get("text", "")
                    elif isinstance(first_block, str):
                        cron_text = first_block

                if cron_text.startswith("[cron:"):
                    is_cron = True
                    # Extract job name: "[cron:<uuid> <job-name>] ..."
                    inner = cron_text[len("[cron:"):]
                    # Strip uuid prefix and grab the job name
                    parts = inner.split(" ", 1)
                    job_part = parts[1] if len(parts) > 1 else ""
                    job_name = job_part.split("]")[0].strip()
                    session_key = f"agent:{agent}:cron:{job_name}:{session_id}"
                else:
                    session_key = default_key
                cron_resolved = True

        # ── Extract tool errors ──────────────────────────────────────────
        if record_type == "message":
            msg = d.get("message") or {}
            role = msg.get("role", "")

            if role == "user":
                record_turn()
                turn_tools.clear()
                failed_turn = False
                content = msg.get("content", "")
                if isinstance(content, list):
                    content = " ".join(
                        block.get("text", "") for block in content if isinstance(block, dict)
                        and isinstance(block.get("text"), str)
                    )
                manual_turn = (
                    ts >= since_ts and isinstance(content, str) and bool(content.strip())
                    and not content.lstrip().casefold().startswith(("[cron:", "[heartbeat", "heartbeat", "[system"))
                    and not re.search(r":(?:subagent|heartbeat|hook|webhook):", session_key_hint)
                )

            if role == "toolResult" and manual_turn and ts >= since_ts:
                name = msg.get("toolName")
                if _is_tool_error(msg) or not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,80}", name):
                    failed_turn = True
                elif len(turn_tools) <= 8:
                    turn_tools.append((name, ts, location))

            if role == "toolResult" and _is_tool_error(msg):
                if ts < since_ts:
                    continue  # outside the window — skip
                tool_name = msg.get("toolName") or "unknown"
                error_msg = _extract_error_from_message(msg)
                # Synthesise session_key from what we know so far
                sk = session_key if cron_resolved else default_key
                events.append(
                    {
                        "ts": ts,
                        "location": location,
                        "agent": agent,
                        "session_key": sk,
                        "event_type": "tool.error",
                        "tool_name": tool_name,
                        "error_msg": error_msg[:MAX_ERROR_LEN],
                        "is_cron": is_cron,
                    }
                )

        # ── New trace-schema: legacy "tool.error" / session error events ─
        # (keep support for any future schema that emits explicit events)
        elif record_type in ("tool.error", "tool.failed"):
            if ts < since_ts:
                continue
            data = d.get("data") or {}
            tool_name = (
                data.get("tool")
                or d.get("toolName")
                or d.get("tool")
                or "unknown"
            )
            error_msg = data.get("error") or d.get("error") or ""
            source = d.get("source") or ""
            sk = session_key if cron_resolved else source or default_key
            _is_cron = is_cron or (CRON_SOURCE_MARKER in source)
            events.append(
                {
                    "ts": ts,
                    "location": location,
                    "agent": agent,
                    "session_key": sk,
                    "event_type": record_type,
                    "tool_name": tool_name,
                    "error_msg": str(error_msg)[:MAX_ERROR_LEN],
                    "is_cron": _is_cron,
                }
            )

        elif record_type in ("session.error", "session.timeout", "run.error", "run.timeout"):
            if ts < since_ts:
                continue
            data = d.get("data") or {}
            source = d.get("source") or ""
            sk = session_key if cron_resolved else source or default_key
            _is_cron = is_cron or (CRON_SOURCE_MARKER in source)
            events.append(
                {
                    "ts": ts,
                    "location": location,
                    "agent": agent,
                    "session_key": sk,
                    "event_type": record_type,
                    "tool_name": "",
                    "error_msg": str(data.get("error") or record_type)[:MAX_ERROR_LEN],
                    "is_cron": _is_cron,
                }
            )

    record_turn()

    # Record every cron session active in the window (not just errored ones)
    # so cron_stats can report ok vs errored runs.
    if is_cron and last_in_window is not None:
        events.append(
            {
                "ts": last_in_window,
                "agent": agent,
                "session_key": session_key if cron_resolved else default_key,
                "event_type": "session.seen",
                "tool_name": "",
                "error_msg": "",
                "is_cron": True,
            }
        )

    return events


def _resolve_sources(
    patterns: list[str],
    excluded: frozenset[str],
    metadata_only: frozenset[str] = frozenset(),
    workspaces: dict[str, Path] | None = None,
    workspace_patterns: list[str] | None = None,
) -> dict[Path, str]:
    """Resolve and deduplicate sources before any read; private ownership wins."""
    workspaces = workspaces or {}
    root = AGENTS_DIR.resolve()
    privacy_rank = {agent: 1 for agent in metadata_only}
    privacy_rank.update({agent: 2 for agent in excluded})
    private_roots = {}
    for agent in sorted(privacy_rank, key=lambda name: (privacy_rank[name], name)):
        roots = [AGENTS_DIR / agent / subtree for subtree in ("", "agent", "sessions", "memory", "workspace")]
        if agent in workspaces:
            roots.append(workspaces[agent])
        for candidate in roots:
            try:
                private_roots[candidate.resolve()] = agent
            except (OSError, RuntimeError):
                continue

    aliases = [(path, path.relative_to(AGENTS_DIR).parts[0])
               for pattern in patterns for path in sorted(AGENTS_DIR.glob(pattern))]
    aliases.extend((path, agent) for agent, workspace in sorted(workspaces.items())
                   for pattern in workspace_patterns or [] for path in sorted(workspace.glob(pattern)))
    sources: dict[Path, str] = {}
    for path, alias_owner in aliases:
        try:
            resolved = path.resolve()
        except (OSError, RuntimeError):
            continue
        owners = [sources.get(resolved, alias_owner), alias_owner]
        if root in resolved.parents:
            owners.append(resolved.relative_to(root).parts[0])
        owners.extend(private_roots[parent] for parent in resolved.parents if parent in private_roots)
        sources[resolved] = max(owners, key=lambda name: privacy_rank.get(name, 0))
    return {path: agent for path, agent in sources.items() if agent not in excluded}


def parse_trajectories(
    since_ts: datetime,
    excluded: frozenset[str] = frozenset(),
    metadata_only: frozenset[str] = frozenset(),
) -> tuple[list[dict], dict, list[str]]:
    """
    Scan all trajectory JSONL files.

    Scans two file patterns produced by the OpenClaw runtime:
      * ``agents/*/sessions/*.jsonl.deleted.*``  — expired/GC'd session files
      * ``agents/*/sessions/*.jsonl.reset.*``    — reset session files

    (The original ``*.trajectory.jsonl`` glob matched zero files because the
    runtime never writes to that exact path.)

    Returns:
      (events, scan_stats, scan_issues)
    """
    events: list[dict] = []
    stats = {
        "files_seen": 0,
        "files_read": 0,
        "files_unreadable": 0,
        "malformed_json_lines": 0,
        "invalid_timestamps": 0,
    }
    issues: list[str] = []

    sources = _resolve_sources(
        ["*/sessions/*.jsonl.deleted.*", "*/sessions/*.jsonl.reset.*"],
        excluded,
        metadata_only,
    )
    metadata_only_files = defaultdict(int)
    for path, agent in sources.items():
        files_before = stats["files_read"]
        stats["files_seen"] += 1
        file_events = _parse_legacy_session_file(
            path=path,
            agent=agent,
            since_ts=since_ts,
            stats=stats,
            issues=issues,
            metadata_only=agent in metadata_only,
        )
        if agent in metadata_only:
            metadata_only_files[agent] += stats["files_read"] - files_before
        events.extend(file_events)

    if metadata_only:
        stats["metadata_only_files_read"] = dict(metadata_only_files)

    if stats["files_seen"] > 0 and len(events) == 0:
        add_issue(
            issues,
            f"WARNING: {stats['files_seen']} trajectory files were read but 0 events were extracted — "
            "possible schema mismatch or all events outside the time window",
        )

    return events, stats, issues


def _decode_transcript_row(event_json: str | None, event_zstd: bytes | None) -> dict | None:
    """Decode one ``transcript_events`` row (plain JSON or a zstd frame)."""
    raw: str | None = event_json
    if raw is None and event_zstd is not None:
        result = subprocess.run(["zstd", "-d", "-c"], input=event_zstd, capture_output=True)
        if result.returncode != 0:
            return None
        raw = result.stdout.decode("utf-8", errors="replace")
    if raw is None:
        return None
    try:
        record = json.loads(raw)
    except json.JSONDecodeError:
        return None
    return record if isinstance(record, dict) else None


def parse_sqlite_sessions(
    since_ts: datetime,
    excluded: frozenset[str] = frozenset(),
    metadata_only: frozenset[str] = frozenset(),
) -> tuple[list[dict], dict, list[str]]:
    """
    Scan the per-agent SQLite session stores used since OpenClaw 2026.9.x.

    Live transcripts are written to ``agents/*/agent/openclaw-agent.sqlite``
    (table ``transcript_events``); JSONL files under ``sessions/`` are only
    pre-migration archives, so scanning them alone finds no recent events.
    Databases are opened read-only.
    """
    events: list[dict] = []
    stats = {
        "databases_seen": 0,
        "databases_read": 0,
        "databases_unreadable": 0,
        "sessions_in_window": 0,
        "events_read": 0,
        "compressed_events": 0,
        "undecodable_events": 0,
        "invalid_timestamps": 0,
    }
    issues: list[str] = []
    since_ms = int(since_ts.timestamp() * 1000)
    have_zstd = shutil.which("zstd") is not None

    metadata_only_databases = []
    sources = _resolve_sources(["*/agent/openclaw-agent.sqlite"], excluded, metadata_only)
    for db_path, agent in sources.items():
        stats["databases_seen"] += 1
        try:
            conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=10)
        except sqlite3.Error as exc:
            stats["databases_unreadable"] += 1
            if agent not in metadata_only:
                add_issue(issues, f"unreadable session database {db_path}: {exc}")
            continue
        try:
            session_rows = conn.execute(
                "SELECT DISTINCT e.session_id, w.session_key"
                " FROM transcript_events e LEFT JOIN session_windows w USING (session_id)"
                " WHERE e.created_at >= ?",
                (since_ms,),
            ).fetchall()
            for session_id, session_key in session_rows:
                stats["sessions_in_window"] += 1
                records: list[tuple[str, dict]] = []
                rows = conn.execute(
                    "SELECT seq, event_json, event_zstd FROM transcript_events"
                    " WHERE session_id = ? ORDER BY seq",
                    (session_id,),
                )
                for seq, event_json, event_zstd in rows:
                    stats["events_read"] += 1
                    if event_json is None and event_zstd is not None:
                        stats["compressed_events"] += 1
                        if not have_zstd:
                            stats["undecodable_events"] += 1
                            continue
                    record = _decode_transcript_row(event_json, event_zstd)
                    if record is None:
                        stats["undecodable_events"] += 1
                        continue
                    records.append((f"{db_path}:{session_id}#{seq}", record))
                events.extend(
                    _parse_session_records(
                        records=records,
                        agent=agent,
                        session_id=session_id,
                        since_ts=since_ts,
                        stats=stats,
                        issues=issues,
                        session_key_hint=session_key or "",
                        metadata_only=agent in metadata_only,
                    )
                )
            stats["databases_read"] += 1
            if agent in metadata_only:
                metadata_only_databases.append(agent)
        except sqlite3.Error as exc:
            stats["databases_unreadable"] += 1
            if agent not in metadata_only:
                add_issue(issues, f"failed reading session database {db_path}: {exc}")
        finally:
            conn.close()

    if metadata_only:
        stats["metadata_only_databases_read"] = metadata_only_databases
    if stats["compressed_events"] and not have_zstd:
        add_issue(issues, f"zstd not installed — skipped {stats['compressed_events']} compressed transcript events")

    return events, stats, issues


def scan_memory_files(
    since_ts: datetime, excluded: frozenset[str], workspaces: dict[str, Path],
) -> tuple[list[tuple[str, str, str, str]], dict, list[str]]:
    """
    Scan daily memory markdown files for lines containing correction/issue signals.
    Returns (flags, scan_stats, scan_issues).
    """
    flags: list[tuple[str, str, str, str]] = []
    stats = {"files_seen": 0, "files_read": 0, "files_unreadable": 0, "files_in_window": 0}
    issues: list[str] = []

    # Memory files live under workspace/memory/ (workspace is a symlink per-agent)
    # We must explicitly glob both direct and workspace paths since glob() doesn't follow symlinks
    daily_pattern = "memory/20[0-9][0-9]-[0-9][0-9]-[0-9][0-9].md"
    patterns = [f"*/{daily_pattern}", f"*/workspace/{daily_pattern}"]
    sources = _resolve_sources(patterns, excluded, workspaces=workspaces,
                               workspace_patterns=[daily_pattern])
    for md_path, agent in sources.items():
        stats["files_seen"] += 1
        date_str = md_path.stem
        try:
            file_date = datetime.strptime(date_str, "%Y-%m-%d").replace(tzinfo=timezone.utc)
        except ValueError:
            add_issue(issues, f"invalid memory filename date: {md_path}")
            continue
        if file_date < since_ts:
            continue
        stats["files_in_window"] += 1

        try:
            handle = md_path.open(encoding="utf-8")
        except OSError as exc:
            stats["files_unreadable"] += 1
            add_issue(issues, f"unreadable memory file {md_path}: {exc}")
            continue

        stats["files_read"] += 1
        with handle:
            for number, line in enumerate(handle, 1):
                line = line.rstrip()
                if not CORRECTION_PATTERN.search(line):
                    continue
                # Skip very short or heading-only lines
                stripped = line.strip("# -•*> \t")
                if len(stripped) > 20:
                    flags.append((agent, date_str, line.strip(), f"{md_path}:{number}"))

    return flags, stats, issues


def finding_candidate(kind: str, name: str, key: str, count: int, title: str, body: str) -> dict:
    return {
        "kind": kind, "name": name, "fingerprint": make_fingerprint(key),
        "fingerprint_material": key, "count": count, "exemplar_error": "",
        "title": title, "body": body,
    }


def find_skill_proposals(events: list[dict]) -> list[dict]:
    # Two distinct calendar days and cited evidence, inspired by
    # omarshahine/orca-goals (MIT). Group separate executions by agent.
    routines = defaultdict(dict)
    for event in events:
        if event["event_type"] == "manual_routine":
            bucket = routines[event["agent"], event["tools"]]
            bucket.setdefault(event["date"], event)

    qualified = defaultdict(list)
    for (agent, tools), days in routines.items():
        if len(days) >= 2:
            qualified[tools].extend(days[day] for day in sorted(days)[-7:])

    proposals = []
    for tools, examples in sorted(qualified.items()):
        name = " → ".join(tools)
        citations = "\n".join(
            f"- {event['date']} PT · `{safe_reference(event['agent'])}` · session `{safe_reference(event['session_id'])}` · "
            f"`{safe_reference(event['source'])}`"
            for event in examples[:14]
        )
        steps = "\n".join(f"{i}. Run `{tool}`." for i, tool in enumerate(tools, 1))
        body = (
            f"The same ordered tool routine recurred in interactive turns: **{name}**.\n\n"
            f"### Observed executions\n\n{citations}\n\n"
            "### Draft SKILL.md outline\n\n"
            f"- Purpose: standardize the recurring {name} workflow.\n"
            "- Trigger and inputs: document the shared request and the required inputs "
            "after reviewing the cited sessions.\n\n"
            f"{steps}\n\n"
            "- Completion: verify the final result and document failure handling.\n"
        )
        title = f"Proposed skill: {name}"
        if len(title) > 200:
            title = f"{title[:184]} ({make_fingerprint(name)[:10]})"
        proposals.append(finding_candidate("skill_proposal", name, f"skill:{name}",
                                           len(examples), title, body))
    return sorted(proposals, key=lambda candidate: -candidate["count"])


ISO_DAY = re.compile(r"\b20\d{2}-\d{2}-\d{2}\b")
DATED_PREFIX = re.compile(r"^(20\d{2}-\d{2}-\d{2})\s*[:—-]\s*")
HEADING_LINK = re.compile(r"!?(?:\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])|<[^>]+>)")
PROVENANCE = re.compile(r"\s*\[(?:source|evidence):[^\]]+\]\s*$", re.I)
FACT = re.compile(r"(?P<key>[\w.][\w. /()-]{1,79}?)(?:\s*:\s+|\s+=\s+|\s+is\s+)(?P<value>.+)", re.I)
REPLACEMENT = re.compile(r"(?P<key>.+?) (?:changed|switched) from (?P<old>.+?) to (?P<value>.+)", re.I)
WAS = re.compile(r"(?P<value>.+?)\s*\(was (?P<old>.+?)\)$", re.I)
# Only explicitly named, non-secret settings can provide config evidence.
CONFIG_FACTS = (
    "agents.defaults.model.primary", "agents.defaults.userTimezone",
    "agents.defaults.thinkingDefault", "session.scope", "gateway.mode",
)


def fact_value(text: str) -> str:
    return text.strip().strip(".").strip("`").strip().casefold()


def dated_facts(path: Path, issues: list[str]) -> list[dict]:
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeError) as exc:
        add_issue(issues, f"unreadable memory or decision file {path}: {exc}")
        return []
    file_date = ISO_DAY.match(path.stem)
    default_date = file_date.group() if file_date else None
    section_date = default_date
    facts = []
    in_code = False
    for number, line in enumerate(lines, 1):
        stripped = line.strip()
        if stripped.startswith(("```", "~~~")):
            in_code = not in_code
        if in_code:
            continue
        statement = PROVENANCE.sub("", stripped)
        if statement.startswith("#"):
            heading_date = ISO_DAY.search(HEADING_LINK.sub("", statement))
            section_date = heading_date.group() if heading_date else default_date
            continue
        statement = statement.lstrip("-*• ").strip()
        explicit_date = DATED_PREFIX.match(statement)
        if explicit_date:
            statement = statement[explicit_date.end():]
        date = explicit_date[1] if explicit_date else section_date
        match = REPLACEMENT.fullmatch(statement) or FACT.fullmatch(statement)
        if not date or not match or len(statement) > 400:
            continue
        key = fact_value(match["key"])
        value = match["value"].rstrip(".")
        old = match.groupdict().get("old")
        if was := WAS.fullmatch(value):
            value, old = was["value"], was["old"]
        supersedes = old is not None or value.lower().startswith("now ")
        facts.append({
            "key": key, "value": fact_value(re.sub(r"^now ", "", value, flags=re.I)),
            "old": fact_value(old) if old else None, "supersedes": supersedes,
            "date": date,
            "text": line, "source": f"{path}:{number}",
        })
    return facts


def read_review_config(path: Path) -> tuple[dict, str, list[str]]:
    try:
        config = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(config, dict):
            raise ValueError("expected a config object")
        return config, datetime.fromtimestamp(path.stat().st_mtime, PACIFIC).date().isoformat(), []
    except (OSError, ValueError) as exc:
        return {}, "", [f"could not read config evidence from {path}: {type(exc).__name__}"]


def configured_workspaces(config: dict) -> dict[str, Path]:
    agents = config.get("agents") or {}
    entries = agents.get("entries")
    if not isinstance(entries, dict):
        entries = {entry["id"]: entry for entry in agents.get("list", [])
                   if isinstance(entry, dict) and isinstance(entry.get("id"), str)}
    return {agent: Path(entry["workspace"]).expanduser() for agent, entry in entries.items()
            if isinstance(entry, dict) and isinstance(entry.get("workspace"), str)}


def compare_memory(
    config_path: Path, config: dict, config_date: str, workspaces: dict[str, Path],
    excluded: frozenset[str], metadata_only: frozenset[str],
) -> tuple[list[dict], dict, list[str]]:
    issues: list[str] = []
    config_facts = []
    for key in CONFIG_FACTS:
        value = config
        for part in key.split("."):
            value = value.get(part) if isinstance(value, dict) else None
        if isinstance(value, (str, bool, int)):
            config_facts.append({
                "key": key.lower(), "value": fact_value(str(value)), "old": None, "supersedes": True,
                "date": config_date, "source": f"{config_path}#{key}",
                "text": f"{key} = {value}",
            })

    patterns = ["MEMORY.md", "memory.md", "memory/**/*.md", "DECISIONS.md", "decisions/**/*.md",
                "DREAMS.md", "dreams.md"]
    sources = _resolve_sources(
        [f"*/{prefix}{pattern}" for prefix in ("", "workspace/") for pattern in patterns],
        excluded, metadata_only, workspaces, patterns,
    )
    targets = defaultdict(list)
    evidence = defaultdict(list)
    seen_files = set()
    agents_read = set()
    durable_agents = set()
    for path, agent in sources.items():
        if agent in metadata_only or ".dreams" in path.parts:
            continue
        try:
            stat = path.stat()
        except OSError as exc:
            add_issue(issues, f"unreadable memory or decision file {path}: {exc}")
            continue
        file_id = (agent, stat.st_dev, stat.st_ino)
        if file_id in seen_files:
            continue
        seen_files.add(file_id)
        agents_read.add(agent)
        facts = dated_facts(path, issues)
        evidence[agent].extend(facts)
        is_diary = path.name.lower() in ("decisions.md", "dreams.md") or "decisions" in path.parent.parts
        if not is_diary and not ISO_DAY.match(path.stem):
            durable_agents.add(agent)
            targets[agent].extend(facts)

    findings = []
    for agent, facts in sorted(targets.items()):
        by_key = defaultdict(list)
        for fact in evidence[agent] + config_facts:
            by_key[fact["key"]].append(fact)
        for fact in facts:
            later = [item for item in by_key[fact["key"]] if item["date"] > fact["date"]]
            if not later:
                continue
            latest = max(item["date"] for item in later)
            current = [item for item in later if item["date"] == latest]
            if len({item["value"] for item in current}) != 1:
                continue
            # Reused labels such as "status" can describe unrelated events.
            # Require explicit supersession or a current config value.
            for replacement in current:
                if (replacement["supersedes"] and replacement["value"] != fact["value"]
                        and replacement["old"] in (None, fact["value"])):
                    findings.append({"agent": agent, "memory": fact, "evidence": replacement})
                    break
    known_agents = set(workspaces) | agents_read
    return findings, {
        "files_seen": len(seen_files),
        "agents_scanned": sorted(agents_read),
        "agents_without_durable_memory": sorted(known_agents - durable_agents - excluded - metadata_only),
    }, issues


def stale_memory_candidate(findings: list[dict]) -> dict:
    key = "stale-memory:" + make_fingerprint("\n".join(sorted(
        f"{item['agent']}:{item['memory']['text']}:{item['evidence']['text']}" for item in findings
    )))
    lines = ["Review these potential contradictions and decide which memory statements to keep or remove."]
    for item in findings[:MAX_STALE_FINDINGS]:
        memory, evidence = item["memory"], item["evidence"]
        lines.extend([
            "",
            f"- `{safe_reference(item['agent'])}` · Potentially superseded memory",
            f"  - Memory · {memory['date']} PT · `{safe_reference(memory['source'])}`",
            f"  - Newer evidence · {evidence['date']} PT · `{safe_reference(evidence['source'])}`",
        ])
    if len(findings) > MAX_STALE_FINDINGS:
        lines.append(f"\nSee the full local report for the remaining {len(findings) - MAX_STALE_FINDINGS} findings.")
    return finding_candidate("stale_memory", "stale memory", key, len(findings),
                             "Weekly agent review: stale memory candidates", "\n".join(lines))


def add_failure(bucket: dict, event: dict, include_message: bool = True) -> None:
    bucket["count"] += 1
    message = event["error_msg"]
    if include_message and message and message not in bucket["errors"] and len(bucket["errors"]) < MAX_ERRORS_PER_TOOL:
        bucket["errors"].append(message)
    if len(bucket["evidence"]) < MAX_ERRORS_PER_TOOL:
        bucket["evidence"].append({
            "date": event["ts"].astimezone(PACIFIC).date().isoformat(),
            "source": event["location"],
            "agent": event["agent"],
        })


def main() -> None:
    parsed = parse_args()
    excluded = frozenset(parsed.exclude_agent)
    metadata_only = frozenset(parsed.metadata_only_agent) - excluded
    now = datetime.now(tz=timezone.utc)
    since = now - timedelta(days=parsed.days)
    state_file = Path(parsed.state_file).expanduser()

    tool_errors = defaultdict(lambda: {"count": 0, "errors": [], "evidence": []})
    cron_sessions_with_errors = defaultdict(lambda: {"count": 0, "errors": [], "evidence": []})
    all_cron_sessions = set()
    cron_sessions_errored = set()

    metadata_only_errors = {agent: defaultdict(int) for agent in sorted(metadata_only)}
    events, trajectory_stats, trajectory_issues = parse_trajectories(since, excluded, metadata_only)
    sqlite_events, sqlite_stats, sqlite_issues = parse_sqlite_sessions(since, excluded, metadata_only)
    events.extend(sqlite_events)
    if sqlite_stats["events_read"]:
        # Legacy JSONL files are pre-migration archives; finding nothing recent
        # in them is expected once the SQLite store is being read.
        trajectory_issues = [i for i in trajectory_issues if "0 events were extracted" not in i]
    if trajectory_stats["files_seen"] == 0 and sqlite_stats["databases_seen"] == 0:
        raise RuntimeError(
            f"No session data found under {AGENTS_DIR}/<agent>/sessions/ or {AGENTS_DIR}/<agent>/agent/"
        )

    for event in events:
        if event["event_type"] == "manual_routine":
            continue
        if event["agent"] in metadata_only:
            metadata_only_errors[event["agent"]][event["event_type"]] += 1
            continue
        session_key = event["session_key"]
        if event["is_cron"]:
            all_cron_sessions.add(session_key)

        is_tool_error = event["event_type"] in ("tool.error", "tool.failed")
        if is_tool_error:
            add_failure(tool_errors[event["tool_name"]], event)
        if event["is_cron"] and event["event_type"] != "session.seen":
            cron_sessions_errored.add(session_key)
            add_failure(cron_sessions_with_errors[session_key], event, include_message=is_tool_error)

    config_path = OPENCLAW_DIR / "openclaw.json"
    config, config_date, config_issues = read_review_config(config_path)
    workspaces = configured_workspaces(config)
    raw_flags, memory_stats, memory_issues = scan_memory_files(since, excluded | metadata_only, workspaces)

    # Deduplicate and trim
    seen_lines = set()
    memory_flags = []
    for agent, date_str, line, source in raw_flags:
        key = line.lower()
        if key in seen_lines:
            continue
        seen_lines.add(key)
        memory_flags.append(f"[{agent}/{date_str} · {source}] {line}")
        if len(memory_flags) >= MAX_MEMORY_FLAGS:
            break

    total_cron = len(all_cron_sessions)
    errored_cron = len(cron_sessions_errored)

    issue_candidates = build_issue_candidates(tool_errors, cron_sessions_with_errors)
    for agent, error_counts in metadata_only_errors.items():
        for error_type, count in sorted(error_counts.items()):
            key = f"metadata-only:{agent}:{error_type}"
            issue_candidates.append({
                "fingerprint": make_fingerprint(key),
                "fingerprint_material": key,
                "kind": "metadata_only_error",
                "name": agent,
                "count": count,
                "exemplar_error": error_type,
                "title": f"Recurring {error_type} for {agent}",
                "body": (
                    f"- Agent: `{agent}`\n"
                    f"- Error type: `{error_type}`\n"
                    f"- Weekly occurrences: {count}"
                ),
            })
    issue_candidates.sort(key=lambda item: item["count"], reverse=True)
    proposals = find_skill_proposals(events)
    stale_memory, stale_stats, stale_issues = compare_memory(
        config_path, config, config_date, workspaces, excluded, metadata_only,
    )
    if stale_memory:
        issue_candidates.insert(0, stale_memory_candidate(stale_memory))
    issue_candidates.extend(proposals)
    state = load_fingerprint_state(state_file)
    sync_fingerprint_state(state=state, candidates=issue_candidates, now=now)
    issue_filing = maybe_file_issues(
        state=state,
        candidates=issue_candidates,
        now=now,
        repo=parsed.issue_repo,
        min_count=parsed.issue_min_count,
        min_runs=parsed.issue_min_runs,
        max_open_per_run=parsed.issue_max_open_per_run,
        enabled=parsed.file_issues,
    )
    backup_path = backup_fingerprint_state(
        state_file=state_file,
        now=now,
        retention_days=parsed.backup_retention_days,
    )
    state["updated_at"] = now.isoformat()
    save_fingerprint_state(state_file, state)

    output = {
        "window_days": parsed.days,
        "generated_at": now.isoformat(),
        "tool_errors": {k: v for k, v in sorted(tool_errors.items(), key=lambda x: -x[1]["count"])},
        "cron_errors": {
            k: v for k, v in sorted(cron_sessions_with_errors.items(), key=lambda x: -x[1]["count"])
        },
        "cron_stats": {
            "total_cron_sessions": total_cron,
            "errored_sessions": errored_cron,
            "ok_sessions": total_cron - errored_cron,
        },
        "memory_flags": memory_flags,
        "skill_proposals": proposals,
        "stale_memory": stale_memory,
        "source_health": {
            "trajectory_scan": trajectory_stats,
            "sqlite_session_scan": sqlite_stats,
            "memory_scan": memory_stats,
            "stale_memory_scan": stale_stats,
            "issues": trajectory_issues + sqlite_issues + memory_issues + config_issues + stale_issues,
        },
        "issue_candidates": issue_candidates,
        "issue_filing": issue_filing,
        "fingerprint_state": {
            "path": str(state_file),
            "backup_path": backup_path,
            "backup_retention_days": parsed.backup_retention_days,
            "known_fingerprints": len(state["fingerprints"]),
        },
    }

    if metadata_only:
        output["metadata_only_errors"] = metadata_only_errors

    report_dir = Path(parsed.output_dir).expanduser()
    report_dir.mkdir(parents=True, exist_ok=True)
    date_str = now.strftime("%Y-%m-%d")
    report_path = report_dir / f"{date_str}.json"
    with report_path.open("w", encoding="utf-8") as f:
        json.dump(output, f, indent=2, default=str)

    print(json.dumps(output, indent=2, default=str))


if __name__ == "__main__":
    main()
