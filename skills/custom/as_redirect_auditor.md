# Skill: as_redirect_auditor

## Description
Audits `averagestoner.com` outbound affiliate links and server-side 301 redirect compliance paths.

## Execution Steps
1. Call `web_fetch` on the target `averagestoner.com` page URL.
2. Inspect extracted outbound links for raw uncloaked affiliate URLs, broken targets, or missing server-side 301 redirect slugs.
3. Write findings to `averagestoner/redirect_audit.md` and report prioritized fixes directly in chat.
