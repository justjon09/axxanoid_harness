# Skill: spec_architect

## Description
Generates an architectural implementation specification (`PLAN.md`) and stages `ceo`-assigned `[PROMPT]` Workboard cards for local IDE coding (Continue.dev) instead of autonomous multi-file code generation.

## Execution Steps
1. Call `rag_search` (`knowledge`) and inspect relevant project files via `list_files` / `read_file` to ground the architecture in actual repository structure.
2. Write a concise, phased `PLAN.md` to `specs/<project_slug>_PLAN.md` using `write_file`, specifying target files, data models, API contracts, and verification commands.
3. For each discrete IDE implementation phase, call `workboard_create` with `assignee: "ceo"`, `title: "[PROMPT] <Phase Name>"`, and a copy-pasteable Continue.dev prompt in `description`.
4. Reply to the CEO with the `PLAN.md` path and the staged `[PROMPT]` card IDs.
