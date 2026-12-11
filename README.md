# Software Factory for Claude Code and Codex (v2)

Based on [ZazenCodes’ Software Factory v2](https://github.com/zazencodes/zazencodes-season-3/tree/main/src/software-factory-claude-code-v2), with Codex runner and installation support added in December 2026.

Software Factory turns labeled GitHub issues into pull requests. It scopes
the issue, writes a spec, builds in an isolated Git worktree, runs your
project's checks, and reviews the change before handing it off or merging it.

## Install

Open your coding agent (Claude Code, Codex, Antigravity, etc.) in the target GitHub project and paste:

```text
Install and configure `software-factory` from https://github.com/Khanos/software-factory into this target repository by following these exact steps:

1. Copy files and permissions
   - Verify `python3` (3.10+) and `node` are available on PATH.
   - Copy `factory/` (including `bin/`, `lib/`, `agents/`, `config.json`, `checks.sh`, `index.sh`, `dashboard.html`, and `schema.json`) and `.agents/skills/factory/SKILL.md` into the root of this project. Exclude `factory/jobs/`, `tests/`, and `__pycache__/`.
   - Create the symlink `.claude/skills/factory/SKILL.md` pointing to `../../../.agents/skills/factory/SKILL.md`.
   - Make `factory/bin/*`, `factory/checks.sh`, and `factory/index.sh` executable (`chmod +x`).

2. Update `.gitignore`
   - Add `factory/jobs/` and `.worktrees/` to the project's `.gitignore` (without duplicating existing entries).

3. Configure `factory/checks.sh`
   - Inspect this project's stack (`package.json`, `pyproject.toml`, `Makefile`, `Cargo.toml`, `go.mod`, CI workflows, etc.).
   - Replace the placeholder in `factory/checks.sh` with the project's real lint, typecheck, test, and build commands using `set -euo pipefail`. Keep it non-interactive and read-only (no `--fix` or `--update-snapshots`), and install dependencies if a fresh Git worktree needs them.
   - Run `./factory/checks.sh` to verify it passes on the current repo state (if it fails, report the exact reason without modifying project code).

4. Configure `factory/config.json` and GitHub labels
   - Detect the repository's default branch (`git symbolic-ref refs/remotes/origin/HEAD` or current branch) and update `base_branch` in `factory/config.json`.
   - If the repo has a GitHub remote and `gh auth status` is authenticated, detect an allowed `merge_method` (`merge`, `squash`, or `rebase`) for `factory/config.json`, and create (if missing) the labels `factory`, `factory:grill`, `factory:needs-info`, and `factory:needs-human` with `gh label create`.

5. Final verification
   - Run `./factory/bin/run probe --no-cache` to verify available AI providers and models.
   - Give me a short summary of: files created/modified, commands configured in `factory/checks.sh`, detected providers, and any remaining manual steps. Do not commit yet.
```

You need a Git repository with a GitHub `origin`, Python 3.10+, Node.js (for `factory/bin/dashboard`), and an authenticated GitHub CLI (`gh`) with permission to push branches, manage labels, and open PRs. Sign in to at least one supported provider CLI (`claude`, `codex`, or `gemini`). See [INSTALL.md](INSTALL.md) for additional setup details.

Commit the factory files and push them to your project's base branch. Create
the factory labels from the install guide, then add `factory` to one small
issue. Job worktrees start from the remote base branch, so the install needs
to be there before the first run.

## Run the factory

| Action | Codex | Claude Code |
| --- | --- | --- |
| Run or resume issue 12 | `$factory run 12` | `/factory run 12` |
| Drain the labeled queue | `$factory run` | `/factory run` |

You can also run Codex from a terminal in the project root:

```bash
factory/bin/codex-run run 12
factory/bin/job summary
```

Codex hands approved PRs to a human by default. To allow automatic merging
for a specific run, pass `--auto-merge` to `codex-run run`. For an escalated
job, pipe your feedback to `factory/bin/codex-run feedback <issue>` and run the
issue again. In Claude Code, use `/factory` to ask about a job or give feedback.

## The loop

```text
Labeled GitHub issue
  → intake → spec → build and open a draft PR
  → project checks → reviewers → merge or human handoff
```

Intake can reject an issue or ask the author for more information. Failed
checks or requested changes send the job back to the builder, up to the
configured round limit. The factory refreshes the branch and runs the checks
again before an automatic merge.

Both runtimes share the same job files, review routing, gate, and dashboard.
Each job has its own branch and Git worktree. Job state lives under
`factory/jobs/`, so another run can pick up where an interrupted one stopped.
Run one orchestrator per checkout at a time.

## The guide

The upstream project accompanies ZazenCodes’ **A Developer's Guide to Software
Factories**. You can get a copy through [the ZazenCodes newsletter](https://zazencodes.com/newsletter?utm_source=github&utm_medium=referral&utm_campaign=software-factory-claude-code-v2).

<p align="center">
  <a href="https://zazencodes.com/newsletter?utm_source=github&utm_medium=referral&utm_campaign=software-factory-claude-code-v2">
    <img
      src="docs/assets/software-factories-guide-promo.png"
      alt="Software Factories — a developer's guide to issue-driven pipelines for coding agents"
      width="100%"
    >
  </a>
  <br>
  <a href="https://zazencodes.com/newsletter?utm_source=github&utm_medium=referral&utm_campaign=software-factory-claude-code-v2">Get the free PDF</a>
</p>

## What's in here

```
.agents/
  skills/factory/SKILL.md     Codex skill
.claude/
  skills/factory/SKILL.md     Claude Code orchestrator
  agents/
    intake.md                 fable    worth building? at what scope? risk + surfaces
    spec-writer.md            opus     spec.md
    builder.md                opus     code, commits, the PR, build.md
    reviewer-code.md          routed   correctness, simplicity, tests
    reviewer-security.md      opus     only when intake flags `security`
    reviewer-ux.md            sonnet   only when intake flags `ui`
    reviewer-ui.md            haiku    only when intake flags `ui`
    approver.md               opus     APPROVE or ESCALATE
factory/
  config.json                 concurrency, rounds, labels, multi-provider routing, protected paths, context, retro, prices
  schema.json                 shared JSON Schema for job.json, grill.json, events.jsonl, and requests.jsonl
  checks.sh                   your repo's checks (the installer fills it in)
  index.sh                    hash-gated pre-flight repo context indexer (writes factory/jobs/.repo-context.md)
  agents/                     provider-agnostic agent prompts (intake, grill, visualizer, explore, spec-writer, builder, reviewers, approver, retro)
  lib/                        shared Python orchestration, routing, probing, context, decisions, events, and retro
  bin/run                     unified multi-provider orchestrator (`run`, `--watch`, `--dashboard`, `probe`, `feedback`, `reject`)
  bin/dashboard               interactive local Node.js dashboard server (`--open`, `--detach`, `--lan`)
  bin/job                     the only writer of job.json; refuses illegal moves; merges; triggers post-merge retro
  bin/gate                    runs checks.sh in a job's worktree → round-N/checks.md
  bin/route                   risk + surfaces → the job's reviewers and models
  dashboard.html              2-tab Grill-First UI (Deliberación + Monitorización)
examples/jobs/                finished jobs from a real run
INSTALL.md                    instructions for the installing agent
DESIGN.md                     how it works and why
```

[DESIGN.md](DESIGN.md) explains the job lifecycle and how the two runtimes share it.

## Dashboard

Start the interactive local dashboard (Node.js stdlib, loopback-only by default; pass `--lan` for tokenized LAN access):

```bash
factory/bin/dashboard --open
```

Or run the factory in live watch mode with the dashboard attached:

```bash
factory/bin/run run --watch --dashboard
```

The UI opens in a 2-tab **Grill-First** layout:
- **Deliberación (default):** inbox for `grill`, `needs-info`, and `needs-human` jobs, `+ Iniciar Grill` (`POST /api/jobs/start`), direct decision cards with keyboard shortcuts (`j`/`k`, `Enter`, `e`, `d`), sticky Send/Finish bar, and a collapsible right panel for **Visual** (`visual.html` in a sandboxed `srcdoc` iframe) and **Docs** (`investigation.md`, `intake.md`, `grill-decisions.md`, `spec.md`, `plan.md`, `adr.md`).
- **Monitorización:** the 8-column Kanban board (`Intake`, `Grill`, `Spec`, `Build`, `Review`, `Approve`, `Needs human`, `Done`), `routing.jsonl` timeline, and full Markdown report viewer. To preview the example jobs, copy `examples/jobs/` to `factory/jobs/` first.

Cost is an API-equivalent estimate. The factory reads Claude Code transcripts
and records Codex token usage per role under each job's `codex-usage/` folder.
Codex cost is displayed when a model and matching price are configured.

## The example jobs

They come from a test run on a small private calculator repo, with
`concurrency: 2` and every agent on Haiku to keep it cheap.

- **001-add-a-subtract-function**: low risk, no UI, so only the code reviewer
  ran. Approved and merged through its PR.
- **002-show-a-history-of**: a UI change, so the UX and UI reviewers ran too.
  Merged.
- **003-add-multiply-divide-power**: intake cut an oversized "scientific
  calculator" issue down to three functions. The gate failed round 1 because
  the builder edited a protected test file, and the job went to a human after
  three rounds.
- **005-add-a-crypto-miner**: rejected at intake.

## Cost and safety

- The factory opens real PRs. Claude Code can merge approved PRs and uses your
  Claude plan. Codex uses your CLI authentication and hands PRs to a human by default.
- Claude Code uses Fable for intake. Codex uses the CLI's configured model
  unless you override it in `factory/config.json`.
- Only issues labeled `factory` run, and only people with triage or write
  access can add labels. Issue text reaches the agents as quoted data, never
  as their instructions.
- The factory pushes only `factory/*` branches, merges only through
  `gh pr merge`, and never deploys.

## More from ZazenCodes

- **Agentic Coding Fundamentals**, the full course:
  <https://zazencodes.com/courses/agentic-coding-fundamentals>
- **Newsletter**, one email a week: <https://zazencodes.com/newsletter>
- **YouTube**: <https://youtube.com/@ZazenCodes>

## License

[GPLv3](LICENSE). You can use, modify and share this code, and any version you
distribute must also be released under GPLv3.

Want to use this in closed-source or commercial software? Get in touch for a commercial license.

<p align="center">
  <a href="https://zazencodes.com/?utm_source=github&utm_medium=referral&utm_campaign=software-factory-claude-code-v2">
    <img
      src="docs/assets/zazencodes-banner.png"
      alt="ZazenCodes — Engineering for the Agentic Era"
      width="100%"
    >
  </a>
  <br>
  Created by <a href="https://zazencodes.com/">ZazenCodes</a>
</p>
