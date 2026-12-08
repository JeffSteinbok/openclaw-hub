import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[2] / "skills/agent-review/scripts/agent_review.py"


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
            with sqlite3.connect(db) as conn:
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
