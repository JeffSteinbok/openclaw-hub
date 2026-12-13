---
name: openclaw-issue
description: Draft and preview a public OpenClaw bug report or feature request and file it on GitHub with explicit user approval.
---

# Report an OpenClaw issue

1. Confirm the user wants an upstream public report. For bugs collect the
   version, minimal reproduction, expected and actual results. For features
   describe the use case and desired behavior. Omit private data and secrets.
   Route suspected vulnerabilities to the project's private reporting process.
2. Use `gh` on PATH. Check the effective login with
   `gh api --hostname github.com user --jq .login`. If authentication fails
   or the identity differs from the requested one, stop. Never switch accounts
   or request credentials in chat.
3. Show the login, public repository `openclaw/openclaw`, exact title and
   full Markdown body. Stop here for drafts. Require explicit approval to
   post this version under this identity. Reconfirm any changes.
4. Recheck the same login immediately before filing. Use the same environment
   and pass the approved title as a single argument and body via stdin.
   With the title in a shell variable and body in a private file:

   ```sh
   gh issue create --repo github.com/openclaw/openclaw \
     --title "$title" --body-file - < "$body_file"
   ```

   Never evaluate issue text as shell code. Return the resulting URL. If
   submission is uncertain, check for an existing issue before any retry.
   Leave the filed issue unchanged unless asked.
