---
name: factory
description: Run or inspect the multi-provider Software Factory. Use for /factory run, /factory run <n>, /factory probe, or /factory followed by feedback, rejection, or a status question.
---

# Software Factory

Run from the target project's Git root. The unified Python orchestrator
(`factory/bin/run`) probes available providers/models at runtime, routes each
stage to the best `(provider, model, effort)` execution target, handles
fallbacks, and logs every routing choice to `factory/jobs/<id>/routing.jsonl`.

- Drain the queue: `factory/bin/run run` (add `--profile fast|balanced|quality`
  to adjust cost/speed vs thoroughness, or `--auto-merge` only when the user
  explicitly requests automatic merges).
- Run one issue: `factory/bin/run run <issue>`.
- Check available providers and models: `factory/bin/run probe`.
- Inspect jobs, providers, and cost: `factory/bin/job summary [<issue>]`.
- Pass user feedback on an escalated job: pipe verbatim to
  `factory/bin/run feedback <issue>`, then run that issue when requested.
- Reject a waiting job: pipe the user's reason verbatim to
  `factory/bin/run reject <issue>`.
- File a new feature: `gh issue create --label factory --title "<title>" --body "<body>"`,
  then run `factory/bin/run run <issue>` if requested.

Never edit `job.json` directly—use `factory/bin/` commands for all state
changes and read job reports or `routing.jsonl` for details.
