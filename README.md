# Software Factory (On-Demand, Multi-Provider, Multi-Repo)

Based on [ZazenCodes’ Software Factory v2](https://github.com/zazencodes/zazencodes-season-3/tree/main/src/software-factory-claude-code-v2), refactored for **on-demand execution** (no GitHub Issues polling), **global or local** usage, **single- or multi-repo** workspaces, and an interactive **Grill-First** dashboard.

Software Factory turns any task (inline text, ticket, or Markdown doc) into one or more ready-for-review Pull Requests following a strict 3-stage pipeline:

```text
Input (text / ticket / doc)
  → 1. Grill (interactive deliberation) → design.md
  → 2. Spec (spec.md + plan.md, per-repo when multi-repo)
  → 3. Factory Loops (builder → gate → reviewers → approver) → PR(s)
```

## Install

### Option A: Global install (recommended — zero files added to target repos)

Clone this repo once and link the portable skill globally into `~/.agents/skills/factory` and `~/.claude/skills/factory`:

```bash
git clone https://github.com/Khanos/software-factory ~/workspace/software-factory
~/workspace/software-factory/factory/bin/install-global
```

You can now invoke `/factory` or run `~/workspace/software-factory/factory/bin/run start ...` from **any** single-repo directory or multi-repo parent workspace. Worktrees are created isolated under `$JOBS_DIR/<job-id>/worktrees/<repo-name>` so target repositories stay clean, and each repo can optionally provide its own `<repo>/.factory/checks.sh` or `<repo>/.factory/index.sh`.

### Option B: Local install inside a repository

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

4. Configure `factory/config.json`
   - Detect the repository's default branch (`git symbolic-ref refs/remotes/origin/HEAD` or current branch) and update `base_branch` in `factory/config.json`.

5. Final verification
   - Run `./factory/bin/run probe --no-cache` to verify available AI providers and models.
   - Give me a short summary of: files created/modified, commands configured in `factory/checks.sh`, detected providers, and any remaining manual steps. Do not commit yet.
```

**Requirements:** Git, **Node.js 20+** (zero npm dependencies, zero Python required), an authenticated GitHub CLI (`gh`) for opening PRs, and at least one supported provider CLI (`claude`, `codex`, or `gemini`).

## Run the factory

Start a new on-demand job from inline text, a file, or stdin — it runs pre-flight indexing + `intake` → `grill`, starts the local dashboard on port `5190` if needed, and automatically opens `http://localhost:5190/?job=<job-id>&tab=deliberation`:

```bash
# Single repo (uses current Git repo automatically)
factory/bin/run start --title "Add dark mode" --text "Add a persisted theme toggle to settings"

# Multi-repo (explicit --repo flags, or run from a parent workspace containing multiple Git repos)
factory/bin/run start --title "Sync auth" --file ticket.md --repo ./api --repo ./web

# From stdin
cat spec-draft.md | factory/bin/run start --title "Billing refactor" --stdin

# Watch dashboard events and execute Stages 2 & 3 through ready-for-review PR(s)
factory/bin/run run --watch --dashboard
```

Other useful commands:

```bash
factory/bin/run probe                          # Check available AI providers and models
factory/bin/job summary                        # Inspect local jobs, PRs, providers, and cost
factory/bin/job finish-grill <job-id> [--skip] # Finalize grill → design.md → spec
factory/bin/dashboard --open                   # Open the 2-tab dashboard standalone
```

## The 3-stage loop

1. **Stage 1 — Grill → `design.md`:** `intake` and `grill` explore the target repo(s) (assisted by hash-gated `factory/index.sh` → `.repo-context.md`), write `investigation.md`, and surface structured decision cards in the **Deliberación** tab. Finishing the grill consolidates everything into `design.md`.
2. **Stage 2 — Spec → `spec.md` + `plan.md`:** `spec-writer` consumes `design.md` and produces `spec.md` + an ordered checklist in `plan.md` (plus `repos/<repo-name>/spec.md` and `plan.md` for multi-repo jobs).
3. **Stage 3 — Factory Loops → PR(s):** For each target repo in `target_repos`, `builder` → `gate` (`checks.sh`) → routed `reviewer-*` → `approver` runs inside isolated worktrees under `$JOBS_DIR/<job-id>/worktrees/<repo-name>`. On approval, the factory pushes `factory/<job-id>` and opens ready-for-review PR(s) via `gh pr create` — **never auto-merging to `main`** — with cross-links between sibling PRs in multi-repo runs, followed by a post-merge `retro` pass for ADRs and `docs/lessons-learned.md`.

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
  lib/                        shared Node.js ESM orchestration, routing, probing, context, decisions, events, paths, and retro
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

After running `factory/bin/install-global`, run `factory` from any directory
with `~/.local/bin` on your PATH. Open http://127.0.0.1:5190 and choose
**New analysis** in Deliberation. The launcher starts the dashboard and
background listener using the shared jobs directory at `$FACTORY_HOME/jobs`.
Override it with `FACTORY_JOBS_DIR` if needed.

Enter the absolute path of a Git repository or a workspace containing
repositories. Combine a question, pasted text or links, UTF-8 uploads, a
workspace file or folder path, and a Jira key or browse URL. Text context
is limited to 200 KiB and saved in the job queue and job artifacts. Avoid
secrets. Jira uses the signed-in Atlassian CLI first, then asks the intake
agent to use its Jira connection or request the ticket text. Other links
are passed as references. Accepted analysis requests pause for decisions
even for small tweaks. **Stop server** closes the dashboard only.


Start the interactive local dashboard (Node.js stdlib, loopback-only by default; pass `--lan` for tokenized LAN access):

```bash
factory/bin/dashboard --open
```

Or run the factory in live watch mode with the dashboard attached:

```bash
factory/bin/run run --watch --dashboard
```

The UI opens in a 2-tab **Grill-First** layout:
- **Deliberación (default):** inbox for `grill`, `needs-info`, and `needs-human` jobs, `+ New analysis` (`POST /api/jobs/start`), direct decision cards with keyboard shortcuts (`j`/`k`, `Enter`, `e`, `d`), sticky Send/Finish bar, and a collapsible right panel for **Visual** (`visual.html` in a sandboxed `srcdoc` iframe) and **Docs** (`investigation.md`, `intake.md`, `grill-decisions.md`, `spec.md`, `plan.md`, `adr.md`).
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
