---
name: factory
description: Run or inspect the multi-provider Software Factory. Use for explicit requests to run factory jobs, drain its queue, probe providers, or resume a job after feedback.
---

# Software Factory

Run from the target project's Git root. Use `factory/bin/run` (the unified
multi-provider orchestrator) and report its outcome. The factory can push
branches, post comments, and open PRs.

- Run a requested issue: `factory/bin/run run <issue>` (optional `--profile fast|balanced|quality`).
- Drain the queue: `factory/bin/run run` (add `--watch --dashboard` for live browser interaction via `factory/bin/dashboard`).
- Launch the interactive dashboard standalone: `factory/bin/dashboard --open` (optional `--detach`, `--lan`).
- Probe runtime provider/model availability: `factory/bin/run probe`.
- Inspect local jobs, providers, and cost: `factory/bin/job summary [<issue>]`.
- Finish or skip a parked `grill` job: `factory/bin/job finish-grill <issue> [--skip]`.
- Pass user feedback on an escalated job: pipe verbatim to
  `factory/bin/run feedback <issue>`, then run that issue when requested.
- Reject a waiting job (`needs-info`, `grill`, or `needs-human`): pipe the user's reason verbatim to
  `factory/bin/run reject <issue>`.

The factory defaults to handing approved PRs to a human. Pass `--auto-merge` on
`run` only when the user explicitly requests automatic merges for that run. Use
`factory/bin/` scripts for all state changes and inspect `routing.jsonl` or job
reports for details.
