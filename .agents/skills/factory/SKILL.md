---
name: factory
description: Fully automatic, on-demand multi-provider Software Factory (local or global, single- or multi-repo). Use when the user invokes /factory <task>, $factory <task>, or asks to build a feature, ticket, or doc with the software factory. The agent handles every command automatically so the user never needs to touch a terminal.
---

# Software Factory (Zero-Terminal Autonomous Playbook)

**The user never runs terminal commands.** Whenever the user invokes `/factory <task>`
(or `$factory <task>`, or describes a feature/ticket/doc to run through the factory),
**you** execute every step below automatically and hand them the live browser URL.

## 1. Locate `FACTORY_HOME`

Resolve `FACTORY_HOME` in this order:
1. `./factory/bin/run` if the current repo has a local install (`FACTORY_HOME=$PWD`).
2. `$FACTORY_HOME` if set in the environment.
3. The repository root behind this skill file (`dirname` of `readlink -f` on this `SKILL.md`, 3 levels up, e.g. `~/workspace/software-factory`).

## 2. Start the task automatically (`/factory <task>`)

1. Derive a short `--title` (3–7 words) from the user's request. If they passed a file
   path (ticket/doc), use `--file <path>`; otherwise pass their request via `--text "..."`
   (or `--stdin`). Pass `--repo <path>` if they named specific target repositories
   (otherwise omit it: `start` auto-detects the current Git repo or child Git repos
   in a multi-repo workspace).
2. Run:
   ```bash
   "$FACTORY_HOME/factory/bin/run" start --title "<title>" --text "<request>" [--repo <path> ...]
   ```
   This automatically creates `task.md`, runs pre-flight context indexing + `probe`,
   runs `intake` → `grill` (round 1), launches the detached `factory/bin/dashboard`
   on port `5190` AND the detached watcher (`run --watch --detach`) if not already
   running, and opens `http://localhost:5190/?job=<job-id>&tab=deliberation`.
3. **Verify the detached watcher is running** (so every browser click — **Send to Agent**,
   **Explore deeper**, **Visual**, **Finish Grill → Spec** — survives agent/session restarts):
   - `start` launches the detached watcher automatically, and you can safely re-run:
     ```bash
     "$FACTORY_HOME/factory/bin/run" --watch --detach
     ```
     It is idempotent (checks `$JOBS_DIR/.watch.pid` and `$JOBS_DIR/.watch-heartbeat`,
     won't spawn duplicates, and logs to `$JOBS_DIR/watcher.log`). Do **not** rely on
     a session-bound foreground/background shell task for the watcher.
4. Reply to the user with **one short message** containing:
   - The live browser URL (`http://localhost:5190/?job=<job-id>&tab=deliberation`)
   - Confirmation that the background watcher is active and will automatically run
     **Grill → `design.md` → Spec → Factory → PR(s)** as they answer in the UI.

## 3. Other user intents

- **Status / summary:** run `"$FACTORY_HOME/factory/bin/job" summary` and report jobs, stages, PR URLs, and cost.
- **Probe providers:** run `"$FACTORY_HOME/factory/bin/run" probe` and summarize available models.
- **Feedback / reject from chat:** pipe the user's words to `"$FACTORY_HOME/factory/bin/run" feedback <job-id>` or `reject <job-id>`.
- **Never auto-merge to `main`:** Stage 3 always ends by opening ready-for-review PR(s) via `gh pr create` (with cross-links in multi-repo jobs).
