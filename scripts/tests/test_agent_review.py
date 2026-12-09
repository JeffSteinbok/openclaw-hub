import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[2] / "skills/agent-review/scripts/agent_review.py"


def load_review_module():
    spec = importlib.util.spec_from_file_location("agent_review", SCRIPT)
    review = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(review)
    return review


class AgentReviewPrivacyTest(unittest.TestCase):
    def test_private_agent_output_contains_only_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            agents = home / ".openclaw/agents"
            now = datetime.now(timezone.utc)
            records = [
                {"type": "message", "message": {"role": "user", "content": "[cron:id PRIVATE-JOB] PRIVATE-CHAT"}},
                {"type": "message", "message": {
                    "role": "toolResult", "toolName": "PRIVATE-TOOL", "isError": True,
                    "content": [{"text": "PRIVATE-MAIL"}],
                    "details": {"error": "PRIVATE-ERROR"},
                }},
                {"type": "run.timeout", "data": {"error": "PRIVATE-CALENDAR"}},
                {"type": "run.error", "timestamp": "PRIVATE-INVALID-DATE"},
            ]
            for record in records:
                record.setdefault("timestamp", now.isoformat())

            alias = agents / "a-public-alias"
            (alias / "sessions").mkdir(parents=True)
            (alias / "agent").mkdir()
            (alias / "memory").mkdir()
            workspace = home / "private-workspace"
            (workspace / "memory").mkdir(parents=True)

            for agent in ("partner", "partner-mail", "couple"):
                memory = agents / agent / "memory"
                memory.mkdir(parents=True)
                (memory / f"{now.date()}.md").write_text("failed because of PRIVATE-MEMORY and other information")
            for agent, error in (("partner", records), ("couple", records[2:])):
                sessions = agents / agent / "sessions"
                sessions.mkdir()
                (sessions / "PRIVATE-SESSION.jsonl.reset.1").write_text(
                    "\n".join(json.dumps(record) for record in error)
                )
            db = agents / "partner-mail" / "agent" / "openclaw-agent.sqlite"
            db.parent.mkdir()
            with closing(sqlite3.connect(db)) as conn, conn:
                conn.execute("CREATE TABLE session_windows (session_id, session_key)")
                conn.execute("CREATE TABLE transcript_events (session_id, seq, event_json, event_zstd, created_at)")
                conn.execute("INSERT INTO session_windows VALUES ('PRIVATE-ID', 'agent:partner-mail:cron:PRIVATE-KEY')")
                conn.executemany(
                    "INSERT INTO transcript_events VALUES ('PRIVATE-ID', ?, ?, NULL, ?)",
                    [(i, json.dumps(record), int(now.timestamp() * 1000)) for i, record in enumerate(records)],
                )

            (alias / "sessions/early.jsonl.deleted.1").symlink_to(
                agents / "partner/sessions/PRIVATE-SESSION.jsonl.reset.1"
            )
            (alias / "agent/openclaw-agent.sqlite").symlink_to(db)
            (agents / "partner/workspace").symlink_to(workspace, target_is_directory=True)
            private_note = workspace / "memory" / f"{now.date()}.md"
            private_note.write_text("another correction from PRIVATE-WORKSPACE")
            (alias / "memory" / f"{now.date()}.md").symlink_to(private_note)

            sessions = agents / "root" / "sessions"
            sessions.mkdir(parents=True)
            (sessions / "public.jsonl.reset.1").write_text(json.dumps({
                "type": "tool.error", "timestamp": now.isoformat(),
                "data": {"tool": "public_tool", "error": "ordinary error"},
            }))

            output = subprocess.check_output(
                [sys.executable, str(SCRIPT), "--output-dir", str(home / "reports"), "--days", "1",
                 "--metadata-only-agent", "partner", "--metadata-only-agent", "partner-mail",
                 "--metadata-only-agent", "couple"],
                env={**os.environ, "HOME": tmp}, text=True,
            )
            self.assertNotIn("PRIVATE-", output)
            report = json.loads(output)
            self.assertEqual(report, json.loads(next((home / "reports").glob("*.json")).read_text()))
            self.assertEqual(report["metadata_only_errors"], {
                "partner": {"tool.error": 1, "run.timeout": 1},
                "partner-mail": {"tool.error": 1, "run.timeout": 1},
                "couple": {"run.timeout": 1},
            })
            self.assertEqual(report["source_health"]["sqlite_session_scan"]["metadata_only_databases_read"], ["partner-mail"])
            self.assertEqual(report["source_health"]["trajectory_scan"]["metadata_only_files_read"], {"couple": 1, "partner": 1})
            self.assertEqual(report["tool_errors"]["public_tool"]["errors"], ["ordinary error"])
            self.assertEqual(report["memory_flags"], [])
            private_candidates = [
                candidate for candidate in report["issue_candidates"]
                if candidate["kind"] == "metadata_only_error"
            ]
            self.assertEqual(len(private_candidates), 5)
            self.assertEqual(
                next(candidate["body"] for candidate in private_candidates if candidate["name"] == "couple"),
                "- Agent: `couple`\n- Error type: `run.timeout`\n- Weekly occurrences: 1",
            )


class WeeklyFindingsTest(unittest.TestCase):
    def test_full_review_cites_routines_and_memory_without_modifying_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            claw = home / ".openclaw"
            agent = claw / "agents/partner"
            sessions = agent / "sessions"
            sessions.mkdir(parents=True)
            workspace = home / "workspace"
            (workspace / "memory").mkdir(parents=True)
            config = claw / "openclaw.json"
            config.write_text(json.dumps({
                "agents": {"entries": {"partner": {"workspace": str(workspace)}}},
                "gateway": {"mode": "local", "secret": "NEVER-EXPORT-ME"},
            }))
            memory = workspace / "MEMORY.md"
            memory.write_text(
                "## 2025-01-01\n- Preferred format is CSV\n- gateway.mode = remote\n"
                "- Unchanged setting: enabled\n- Ambiguous setting: red\n"
            )
            promoted = workspace / "memory/promoted.md"
            promoted.write_text("## 2025-01-02\n- Active release: alpha\n")
            daily = workspace / "memory/2025-01-04.md"
            daily.write_text(
                "- Active release changed from alpha to beta\n- Unchanged setting: enabled\n"
                "- Ambiguous setting: yellow\n- Ambiguous setting: green\n"
            )
            decisions = workspace / "DECISIONS.md"
            decisions.write_text("## 2025-01-03\n- Preferred format is now JSON (was CSV)\n")
            source_files = (memory, promoted, daily, decisions, config)
            original = {path: path.read_bytes() for path in source_files}

            now = datetime.now(timezone.utc)
            times = [now - timedelta(days=3), now - timedelta(days=2)]

            def turn(timestamp, names, prompt="Run routine", failed=False):
                messages = [{"role": "user", "content": prompt}] + [
                    {"role": "toolResult", "toolName": name, "isError": failed,
                     "content": [{"text": "NEVER-EXPORT-ME"}]} for name in names
                ]
                return [
                    {"type": "message", "timestamp": timestamp.isoformat(), "message": message}
                    for message in messages
                ]

            archive = sessions / "archive-session.jsonl.reset.1"
            archive.write_text("\n".join(map(json.dumps,
                turn(times[0], ("lookup", "format")) +
                turn(times[0], ("read", "write")) * 2 +
                turn(times[0], ("fetch", "summarize"), "[system] background work") +
                turn(times[0], ("list", "filter"), failed=True)
            )))
            db = agent / "agent/openclaw-agent.sqlite"
            db.parent.mkdir()
            records = (
                turn(times[1], ("lookup", "format")) +
                turn(times[1], ("fetch", "summarize")) +
                turn(times[1], ("list", "filter")) +
                turn(now - timedelta(days=9), ("read", "write"))
            )
            with closing(sqlite3.connect(db)) as conn, conn:
                conn.execute("CREATE TABLE session_windows (session_id, session_key)")
                conn.execute("CREATE TABLE transcript_events (session_id, seq, event_json, event_zstd, created_at)")
                conn.execute("INSERT INTO session_windows VALUES ('live-session', 'agent:partner:main')")
                conn.executemany(
                    "INSERT INTO transcript_events VALUES ('live-session', ?, ?, NULL, ?)",
                    [(i, json.dumps(record), int(times[1].timestamp() * 1000))
                     for i, record in enumerate(records)],
                )

            raw = subprocess.check_output(
                [sys.executable, str(SCRIPT), "--output-dir", str(home / "reports"),
                 "--state-file", str(home / "fingerprints.json")],
                env={**os.environ, "HOME": tmp}, text=True,
            )
            # Error diagnostics may include failing tool output. The successful
            # routine and stale-memory candidates carry only their own evidence.
            report = json.loads(raw)
            self.assertFalse(report["issue_filing"]["enabled"])
            [proposal] = report["skill_proposals"]
            self.assertEqual(proposal["title"], "Proposed skill: lookup → format")
            for citation in ("archive-session", "live-session", "Draft SKILL.md"):
                self.assertIn(citation, proposal["body"])
            self.assertNotIn("NEVER-EXPORT-ME", proposal["body"])
            stale = {item["memory"]["key"]: item for item in report["stale_memory"]}
            self.assertEqual(set(stale), {"preferred format", "gateway.mode", "active release"})
            self.assertIn("DECISIONS.md:2", stale["preferred format"]["evidence"]["source"])
            self.assertIn("openclaw.json#gateway.mode", stale["gateway.mode"]["evidence"]["source"])
            self.assertEqual(stale["active release"]["evidence"]["date"], "2025-01-04")
            [summary] = [item for item in report["issue_candidates"] if item["kind"] == "stale_memory"]
            self.assertNotIn("Preferred format", summary["body"])
            self.assertNotIn("Active release changed", summary["body"])
            self.assertIn("DECISIONS.md:2", summary["body"])
            self.assertIn("2025-01-03", summary["body"])
            self.assertIn("Preferred format", stale["preferred format"]["memory"]["text"])
            issue_text = "\n".join(item["body"] for item in report["issue_candidates"])
            self.assertIn("NEVER-EXPORT-ME", report["tool_errors"]["list"]["errors"])
            self.assertNotIn("never-export-me", issue_text.casefold())
            self.assertEqual({path: path.read_bytes() for path in source_files}, original)

    def test_fact_dates_ignore_values_and_citations(self):
        review = load_review_module()
        with tempfile.TemporaryDirectory() as tmp:
            note = Path(tmp) / "2025-01-01-decisions.md"
            note.write_text(
                "- Format is now JSON (was CSV) [source: 2025-04-01.md]\n"
                "## Decisions from 2025-01-02\n"
                "- Review date is now 2025-05-01\n"
                "- 2025-01-03: Review date is now 2025-06-01\n"
            )
            issues = []
            facts = review.dated_facts(note, issues)
        self.assertEqual(issues, [])
        self.assertEqual([fact["date"] for fact in facts],
                         ["2025-01-01", "2025-01-02", "2025-01-03"])

    def test_older_decision_heading_link_does_not_create_stale_finding(self):
        review = load_review_module()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            workspace = root / "workspace"
            workspace.mkdir()
            (workspace / "MEMORY.md").write_text("## 2025-01-02\n- Preferred format is CSV\n")
            (workspace / "DECISIONS.md").write_text(
                "## [notes](archive/2025-04-01.md) 2025-01-01\n"
                "- Preferred format is now JSON (was CSV)\n"
            )
            with patch.object(review, "AGENTS_DIR", root / "agents"):
                findings, _, issues = review.compare_memory(
                    root / "openclaw.json", {}, "", {"root": workspace}, frozenset(), frozenset(),
                )
        self.assertEqual(issues, [])
        self.assertEqual(findings, [])

    def test_routine_dates_follow_pacific_midnight(self):
        review = load_review_module()
        timestamps = ["2026-12-02T07:50:00+00:00", "2026-12-02T08:05:00+00:00"]
        events = []
        for i, timestamp in enumerate(timestamps):
            session = f"session-{i}"
            records = [
                (f"{session}:{line}", {"timestamp": timestamp, "type": "message", "message": message})
                for line, message in enumerate([
                    {"role": "user", "content": "Review the result"},
                    {"role": "toolResult", "toolName": "lookup"},
                    {"role": "toolResult", "toolName": "format"},
                ], 1)
            ]
            events.extend(review._parse_session_records(
                records, "root", session, datetime(2026, 12, 1, tzinfo=timezone.utc), {}, [],
            ))
        [proposal] = review.find_skill_proposals(events)
        self.assertIn("2026-12-01 PT · `root` · session `session-0`", proposal["body"])
        self.assertIn("2026-12-02 PT · `root` · session `session-1`", proposal["body"])

    def test_issue_queue_honors_caps_and_duplicate_status(self):
        review = load_review_module()
        now = datetime.now(timezone.utc)
        state = {"fingerprints": {}}
        candidates = [
            review.finding_candidate("skill_proposal", str(n), f"skill:{n}", 2, f"Proposed skill: {n}", "")
            for n in range(6)
        ]
        review.sync_fingerprint_state(state, candidates, now)
        existing = [
            {"title": "Proposed skill: 0", "state": "OPEN", "stateReason": None, "labels": []},
            {"title": "Proposed skill: 1", "state": "CLOSED", "stateReason": "NOT_PLANNED", "labels": []},
            {"title": "Proposed skill: 2", "state": "CLOSED", "stateReason": "COMPLETED", "labels": []},
        ]
        with patch.object(review.subprocess, "run", return_value=subprocess.CompletedProcess(
            [], 0, stdout=json.dumps(existing),
        )), patch.object(review, "create_github_issue", return_value=(True, "https://example.test/issue")):
            report = review.maybe_file_issues(
                state=state, candidates=candidates, now=now, repo="example/test",
                min_count=3, min_runs=2, max_open_per_run=5, enabled=True,
            )
        self.assertEqual([item["title"] for item in report["opened"]],
                         ["Proposed skill: 2", "Proposed skill: 3", "Proposed skill: 4"])
        self.assertEqual([item["reason"] for item in report["skipped"]],
                         ["existing_proposal", "existing_proposal", "skill_limit_reached"])
