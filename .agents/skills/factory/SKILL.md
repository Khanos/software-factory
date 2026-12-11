---
name: factory
description: Run or inspect the on-demand multi-provider Software Factory (local or global, single- or multi-repo). Use to start a new Grill-First task from text, ticket, or file, watch dashboard events, probe providers, or manage jobs.
---

# Software Factory (On-Demand, Local or Global)

Works both inside a repo with `./factory/` and globally via `FACTORY_HOME`
(installed via `factory/bin/install-global` into `~/.agents/skills/factory` and
`~/.claude/skills/factory`).

Resolve the runner binary as:
- `./factory/bin/run` when inside a repo that contains `factory/bin/run`, or
- `"${FACTORY_HOME:-$HOME/workspace/software-factory}/factory/bin/run"` when invoked globally.

## Strict 3-Stage Flow

`Input (text/ticket/doc) -> 1. Grill -> design.md -> 2. Spec -> 3. Factory Loops -> PR(s)`

## Commands

- **Start a new on-demand task** (creates `task.md`, runs pre-flight + `intake` → `grill`, starts dashboard on port 5190, and opens `http://localhost:5190/?job=<id>&tab=deliberation`):
  - From inline text: `<run> start --title "<title>" --text "<task>" [--repo <path> ...]`
  - From a file/doc: `<run> start --title "<title>" --file <path> [--repo <path> ...]`
  - From stdin: `cat ticket.md | <run> start --title "<title>" --stdin [--repo <path> ...]`
- **Watch dashboard events & advance local jobs:** `<run> run --watch --dashboard`
- **Run active local jobs once:** `<run> run [<job-id>] [--profile fast|balanced|quality]`
- **Launch dashboard standalone:** `<FACTORY_HOME>/factory/bin/dashboard --open` (optional `--detach`, `--lan`)
- **Probe providers/models:** `<run> probe`
- **Inspect jobs, PRs, and cost:** `<FACTORY_HOME>/factory/bin/job summary [<job-id>]`
- **Finish or skip a parked grill (writes `design.md`):** `<FACTORY_HOME>/factory/bin/job finish-grill <job-id> [--skip]`
- **Pass feedback or reject a waiting job:** pipe verbatim to `<run> feedback <job-id>` or `<run> reject <job-id>`.

The factory ends by pushing `factory/<job-id>` and opening ready-for-review PR(s)
via `gh pr create` (with cross-links in multi-repo jobs). It never auto-merges
to `main`.
