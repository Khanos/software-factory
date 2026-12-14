# Software Factory — Architecture & Technical Specification

> Ground-truth architectural specification derived directly from the current `software-factory` implementation (`factory/bin/*`, `factory/lib/*`, `factory/agents/*`, `factory/config.json`, `factory/dashboard.html`, `.agents/skills/factory/SKILL.md`, and `tests/*`).

---

## Table of Contents

1. [What It Is](#1-what-it-is)
2. [What It Is For](#2-what-it-is-for)
3. [How It Works (System Architecture)](#3-how-it-works-system-architecture)
4. [Diagrams & Complete Interaction Flows](#4-diagrams--complete-interaction-flows)
5. [How to Install It](#5-how-to-install-it)
6. [How to Use It](#6-how-to-use-it)
7. [Configuration & Reference Appendix](#7-configuration--reference-appendix)

---

## 1. What It Is

### Executive Summary & Identity

**Software Factory** is an on-demand, portable, spec-driven multi-agent orchestration engine paired with an interactive browser decision and monitoring dashboard. Given a plain-text request, ticket file, or Markdown document, it drives work through a structured pipeline—from initial intake triage and interactive human-in-the-loop design deliberation (**Grill**) through formal specification, isolated branch implementation, deterministic verification, multi-lens AI review, and final approval—ending with one or more ready-for-review GitHub Pull Requests.

Unlike issue-polling bots or ad-hoc chat loops, Software Factory separates **state authority**, **agent execution**, **deterministic validation**, and **human deliberation** into distinct, file-backed components. Every stage produces validated Markdown or JSON artifacts on disk, every code change happens inside an isolated Git worktree, and the system never auto-merges to the base branch.

### Core Design Principles

1. **Zero-Dependency Runtime:** The entire orchestrator, state manager, provider router, HTTP dashboard server, and test suite run exclusively on **Node.js 20+ standard library ESM modules** (`node:fs`, `node:http`, `node:child_process`, `node:crypto`, `node:net`, `node:test`) plus standard POSIX Bash hooks. There are no npm runtime dependencies and no Python runtime requirement.
2. **Local & Global Portability via Skills:** A single clone of `software-factory` can be installed globally via `factory/bin/install-global`, exposing a portable `SKILL.md` to Antigravity, Claude Code, and Codex. Target repositories need zero committed factory files, while still supporting optional per-repo `.factory/checks.sh` and `.factory/index.sh` hooks.
3. **Human-in-the-Loop Deliberation Before Autonomous Execution:** Ambiguous or non-trivial tasks enter an interactive **Grill** stage in the browser UI before any code is written. Operators settle structured decision cards, chat live with a code-grounded read-only assistant (`explore`), and inspect sandboxed HTML prototypes (`visualizer`) to produce a binding `design.md`.
4. **Isolated Git Worktrees & Non-Destructive WIP Preservation:** Every job executes on its own `factory/<job-id>` branch inside isolated worktrees under `$JOBS_DIR/<job-id>/worktrees/<repo-name>`. Target checkouts stay untouched. If a provider crashes, hits a quota limit, or is stopped by the operator mid-build, the orchestrator preserves 100% of modified and untracked files (never invoking `git reset` or `git clean`) and snapshots the diff to `round-N/wip-<timestamp>.patch`.
5. **Ceremony Matched to Stakes:** Pipeline rigor adapts automatically to risk, complexity, and touched surfaces across four ceremony levels (`small_tweak`, `small_feature`, `big_or_fuzzy`, `high_stakes`), avoiding heavy spec bureaucracy for one-line tweaks while enforcing phased verification or doubt-driven security hardening when stakes are high.
6. **Single-Writer State Discipline:** `factory/bin/job` is the authoritative writer of `job.json` and enforces legal state transitions (`TRANSITIONS`). The browser dashboard never mutates pipeline transitions directly; it appends immutable action events to `events.jsonl` (or global requests to `requests.jsonl`), which the background watcher drains sequentially. (The sole intentional immediate override is `POST /api/jobs/:id/stop`, which terminates active child process trees immediately and marks the job `on-hold`.)

### Technology Stack

| Layer | Implementation | Runtime / Dependencies |
|---|---|---|
| **Orchestrator & CLIs** | `factory/bin/run`, `factory/bin/job`, `factory/bin/gate`, `factory/bin/route`, `factory/bin/codex-run` (deprecated shim) | Node.js `>=20` (ESM, zero npm dependencies) |
| **Core Libraries** | `factory/lib/{activity,adapters,ceremony,context,decisions,events,logging,orchestrator,paths,probe,retro,router}.mjs` | Node.js `>=20` standard library |
| **Dashboard Backend** | `factory/bin/dashboard` | Node.js `node:http` server, loopback-only by default (`127.0.0.1:5190`), optional `--lan` tokenized access |
| **Dashboard Frontend** | `factory/dashboard.html` | Single self-contained HTML/CSS/vanilla JS SPA (light/dark system theme, 5 terminal color themes, built-in Markdown renderer, sandboxed `srcdoc` iframe for visuals) |
| **Agent Role Prompts** | `factory/agents/*.md` (12 provider-agnostic role specs with YAML frontmatter) | Consumed by any configured provider CLI |
| **Target Repo Hooks** | `factory/checks.sh`, `factory/index.sh` (overridable via `<repo>/.factory/` or `<repo>/factory/`) | Bash (`set -euo pipefail`), Git |
| **Installer & Skill** | `factory/bin/install-global`, `.agents/skills/factory/SKILL.md` (symlinked at `.claude/skills/factory/SKILL.md`) | Bash, Antigravity / Claude Code / Codex skill loaders |
| **External CLIs** | `git`, `gh` (GitHub CLI), `pgrep` (for process-tree termination), and one or more AI CLIs (`claude`, `codex`, `agy`, `gemini`) | Installed on `PATH` |
| **Test Suite** | `tests/*.test.mjs` (4 test files covering adapters, router, probe, decisions, orchestrator, context, retro, job transitions, events, dashboard HTTP API, ceremony, and watcher lifecycle) | `node --test tests/*.test.mjs` |

---

## 2. What It Is For

### Problem Statement & Value Proposition

AI-assisted software development commonly breaks down in four predictable ways:

1. **Premature coding on ambiguous requirements:** Coding agents guess at architectural trade-offs and product preferences, generating large diffs that miss the operator's intent.
2. **One-size-fits-all process overhead:** Either every tiny fix gets bogged down in multi-document specs, or high-risk security/auth changes get shipped with zero review rigor.
3. **Provider lock-in and fragile CLI runs:** A single provider hitting rate limits, quota caps, or unsupported models stalls an entire session and often risks losing uncommitted work-in-progress.
4. **Terminal babysitting and opaque execution:** Operators lose visibility into what agents are doing, cannot easily inspect changed files/tests/diffs before review, and struggle to coordinate changes across multiple repositories.

Software Factory solves these by combining **structured upfront deliberation** (`Grill`), **risk-calibrated pipelines** (`Ceremonies`), **automatic multi-provider routing with circuit breakers and WIP preservation**, and a **unified browser workspace** for decisions, live terminal streaming, diff inspection, and PR preparation.

### Primary Use Cases

- **Single-repo surgical tweaks & bug fixes (`small_tweak`):** Fast-track low-risk, low-complexity changes directly from `intake` → `build` → `gate` → ready-for-review PR without Grill or Spec overhead.
- **Single-repo focused features (`small_feature`):** Short interactive Grill (1–3 targeted decisions) followed directly by strict Red-Green-Refactor **TDD** implementation, gate verification, code/surface review, and approval.
- **Interactive architectural scoping & multi-phase builds (`big_or_fuzzy`):** Deep Grill with live code-grounded Q&A and interactive HTML/SVG prototypes, consolidated into `design.md` → `spec.md` + phased `plan.md`, built and human-verified phase by phase (`phase-check`) before final review.
- **Multi-repo coordinated changes:** Automatically discovers child Git repositories in a workspace (or accepts repeated `--repo <path>` flags), indexes each repo, produces per-repo `repos/<name>/{spec,plan}.md` blocks, creates isolated worktrees per repo, and opens **cross-linked GitHub PRs** across all target repositories.
- **Security-sensitive or high-risk work (`high_stakes`):** Automatically enforces deep Grill, full Spec + Plan, frontier-tier `reviewer-code`, mandatory frontier-tier `reviewer-security` (always re-run on every round), doubt-driven review checks, and frontier-tier `approver` with an explicit rollback plan.

### Execution Boundaries

| Responsibility | Human Operator | Autonomous Factory Pipeline |
|---|---|---|
| **Task Initiation & Scope** | Provides task prompt/file/doc; optionally selects target `--repo`s, `--ceremony`, or `--profile`. | Runs pre-flight indexing (`index.sh`) and provider health probing (`probe`); triages scope/risk/complexity/surfaces in `intake`. |
| **Design Deliberation (`grill`)** | Answers/defers/reopens decision cards, asks follow-up questions in Discussion chat, requests/reviews Visual prototypes, overrides ceremony level, clicks **Finish Grill**. | Generates dependency-ordered decision cards with trade-off ratings (`grill`), answers code-grounded questions (`explore`), generates sandboxed prototypes/diagrams (`visualizer`), and compiles `design.md`. |
| **Specification & Implementation** | Optional verification between phases (`phase-check`: **Verify & Continue** vs. **Request changes**); optional **Stop / Hold / Switch Provider / Resume** control. | Writes `spec.md` + `plan.md` (`spec-writer`), edits code strictly inside isolated worktrees (`builder`), runs deterministic `checks.sh` + protected-path checks (`gate`), runs routed `reviewer-*` lenses and `approver`. |
| **Escalations (`needs-info`, `needs-human`, `on-hold`)** | Answers blocking questions, inspects branch diffs / read-only branch chat, provides rebuild feedback, switches provider/model/effort, continues to gate, approves PR creation, or rejects. | Halts cleanly on `STATUS: BLOCKED`, `ESCALATE`, round limit exhaustion, or provider quota/rate-limit exhaustion (preserving WIP patches). |
| **Publishing & Final Merge** | Reviews opened GitHub PR(s) and performs the final merge into the base branch. | Pushes `factory/<job-id>`, opens ready-for-review PR(s) via `gh pr create` (with cross-links for multi-repo jobs), and runs `retro` (ADRs & lessons learned). **Never auto-merges to `main`.** |

---

## 3. How It Works (System Architecture)

### Directory & Runtime Layout

Software Factory resolves its home and runtime state directories via `factory/lib/paths.mjs`:

- **`FACTORY_HOME`:** Resolved from `$FACTORY_HOME` if set; otherwise two directories above `factory/lib/paths.mjs` (the `software-factory` repository root). Holds the immutable engine: `factory/bin/*`, `factory/lib/*`, `factory/agents/*`, `factory/config.json`, `factory/dashboard.html`, `factory/checks.sh`, `factory/index.sh`, and `factory/schema.json`.
- **`JOBS_DIR` (`FACTORY_JOBS_DIR`):**
  1. `$FACTORY_JOBS_DIR` if explicitly set.
  2. `<caller-cwd>/factory/jobs` if running inside a repository with a local `factory/config.json` (local install mode).
  3. `<FACTORY_HOME>/jobs` otherwise (global mode—keeps target repositories completely clean).
- **Per-Job Isolation (`$JOBS_DIR/<job-id>/`):**
  - Job IDs are sequentially numbered slugs: `NNN-<up-to-4-words>` (e.g., `001-add-dark-mode`), branching as `factory/<job-id>`.
  - Git worktrees live inside `$JOBS_DIR/<job-id>/worktrees/<repo-name>` (created via `git worktree add -b factory/<job-id> <wtPath> origin/<baseBranch>`).
  - Global runtime files in `$JOBS_DIR/`: `.probe-cache.json`, `.repo-context.md`, `.repo-context-<repo>.md`, `.context-hash` / `.context-hashes.json`, `requests.jsonl`, `.requests-handled`, `.watch.pid`, `.watch-heartbeat`, `watcher.log`, and `dashboard.log`.
- **Target Repo Discovery (`discoverTargetRepos`):**
  - Explicit `--repo <path>` flags take precedence.
  - Otherwise, if the caller's `cwd` contains `.git`, that single repo is targeted.
  - Otherwise, all non-hidden immediate child directories of `cwd` containing `.git` are discovered as a multi-repo target set.
- **Per-Repo Script Precedence (`resolveRepoScript`):** When running `checks.sh` or `index.sh` for a target repo, the engine resolves in order:
  1. `<repo>/.factory/<script>`
  2. `<repo>/factory/<script>`
  3. `<FACTORY_HOME>/factory/<script>` (built-in generic fallback)

### End-to-End Execution Lifecycle

1. **Task Creation (`run start` or Dashboard `+ Start Grill`):**
   - `factory/bin/job create-task` allocates the next `NNN-slug` job ID, discovers `target_repos` and each repo's `base_branch`, writes `task.md` and `issue.md`, and initializes `job.json` in stage `intake` (locking `ceremony` if `--ceremony` was passed).
2. **Pre-Flight Context Indexing & Provider Probing:**
   - `ensureReposContext` / `ensureRepoContext` checks `git rev-parse origin/<base_branch>` (fallback `HEAD`) against `.context-hashes.json` / `.context-hash`. If changed, it executes `index.sh` to regenerate `.repo-context.md` (injected into prompts for `intake`, `grill`, `spec-writer`, `explore`, and `visualizer`).
   - `probeProviders` inspects configured providers (cached in `$JOBS_DIR/.probe-cache.json` for `cache_ttl_seconds`, default 300s) to determine live available providers and models.
3. **Stage 1a — `intake` & `route`:**
   - The `intake` agent (`read-only`) evaluates `task.md`/`issue.md` and codebase context, outputting `intake.md` with headers `DECISION` (`ACCEPT` | `NEEDS-INFO` | `REJECT`), `COMPLEXITY`, `RISK`, `SURFACES`, `RESCOPED`, and optional `CEREMONY`, plus a `## Summary` and an extracted `markdown investigation` block written to `investigation.md`.
   - On `NEEDS-INFO` or `REJECT`, the job moves to `needs-info` or `rejected` (any `json decisions` block in `intake.md` is merged into `grill.json`).
   - On `ACCEPT`, `factory/bin/route <job-id>` computes `job.agents.reviewers` (base `code` reviewer from `risk` + surface reviewers for `ui` and `security`) and derives the `ceremony` level (unless locked by CLI/dashboard).
   - Routing branches next stage by ceremony policy:
     - `small_tweak` (`grill: false`, `skip_spec: true`) → directly to `build`.
     - `small_feature`, `big_or_fuzzy`, `high_stakes` (`grill: true`) → transitions to `grill` and runs round 1 of the `grill` agent to populate `grill.md` and `grill.json` (plus updates `investigation.md` if present).
     - Legacy jobs without ceremony and without `factory:grill` / high risk → directly to `spec`.
4. **Stage 1b — Interactive `grill` → `design.md`:**
   - `run start` ensures both the detached dashboard (`factory/bin/dashboard --detach`, port `5190`) and detached watcher (`factory/bin/run run --watch --detach`) are running, then opens `http://localhost:5190/?job=<job-id>&tab=deliberation`.
   - As the operator interacts in the browser:
     - **Live Discussion chat (`POST /api/jobs/:id/ask`)** invokes `explore` (`mode: "thread"`) synchronously in a child Node worker and appends code-grounded replies directly to `grill.json`.
     - **Staged answers, `explore` pros/cons, `defer`, `reopen`, `visualize`, `ceremony` overrides, and `finish`/`skip`** are appended to `events.jsonl` and drained every 2 seconds by the watcher via `drainJobEvents`.
     - Answering Grill cards re-invokes `grill` to advance the decision tree frontier until all branches are settled (`"done": true`).
     - Visual requests run `visualizer` (optionally asynchronously in watch mode, queuing follow-up visual feedback so redraws coalesce cleanly) and write `visual.html`.
   - Clicking **Finish Grill** (`job finish-grill`) freezes `grill.json`, renders `grill-decisions.md`, copies `visual.html` → `design-visual.html` (if present), compiles `design.md` (combining target repos, `investigation.md`, and `grill-decisions.md`), creates worktrees, and advances to `build` (for `small_feature`, where `skip_spec: true`) or `spec` (for `big_or_fuzzy` and `high_stakes`).
5. **Stage 2 — `spec-writer` → `spec.md` + `plan.md`:**
   - Runs `spec-writer` (`read-only`) using `design.md` (binding), `task.md`, `intake.md`, `grill-decisions.md`, and `.repo-context.md`.
   - Writes `spec.md`, extracts fenced `markdown plan` → `plan.md`, and for multi-repo jobs extracts `markdown spec:<repo>` and `markdown plan:<repo>` into `repos/<repo>/spec.md` and `repos/<repo>/plan.md`.
   - In `big_or_fuzzy` ceremony, `job set-phases` parses `## Phase N: <title>` headings from `plan.md` into `job.phases` and sets `job.current_phase = 1`.
   - Advances to `build`.
6. **Stage 3a — `builder` (Isolated Worktree Implementation):**
   - Runs `builder` (`workspace-write`) inside the job worktree with ceremony-specific instructions (Direct mode, Strict TDD, Active Phase scope, or Hardening mode), assigned dev-server port (`ports.base + ports.step * jobNum + 0`), protected-path guardrails, and prior round findings (`round-(N-1)/checks.md`, `review-*.md`, `feedback-*.md`).
   - Outputs `round-N/build-report.md` and `build.md`.
   - `STATUS: READY` advances to `gate`; `STATUS: BLOCKED` escalates to `needs-human`.
7. **Stage 3b — Deterministic `gate` (`factory/bin/gate`):**
   - Runs outside AI judgment: verifies `git diff --name-status origin/<base>...HEAD` against `config.protected_paths` (non-added modifications/deletions fail the gate) and executes the resolved `checks.sh` inside the worktree while streaming live lines to `activity.jsonl`.
   - Writes `round-N/checks.log` and `round-N/checks.md` (`GATE: PASS | FAIL`, `COMMIT: <sha>`, summary, protected paths, last 80 lines of output).
   - On `FAIL` (exit 1): loops back to `build` (incrementing `round`) if `round < round_limit`, else escalates to `needs-human`.
   - On `PASS` (exit 0):
     - If `big_or_fuzzy` with remaining phases (`current_phase < phases.length`): transitions to `phase-check` (pausing for human verification when `pause_between_phases !== false`, or advancing directly to `build` for the next phase otherwise).
     - Else if `small_tweak` (`skip_review: true`): skips review & approver, calls `job open-prs`, and transitions to `pr-ready`.
     - Otherwise: transitions to `review`.
8. **Stage 3c — Multi-Lens `reviewer-*`:**
   - Iterates through all routed reviewer lenses in `job.agents.reviewers` (`code`, and conditionally `ux`, `ui`, `security`), writing `round-N/review-<lens>.md` (`VERDICT: PASS | CHANGES`).
   - **Token-saving carry-forward:** On round `N > 1`, any lens that returned `VERDICT: PASS` in `round-(N-1)` is carried forward automatically without re-running—**except `reviewer-security` in `high_stakes` ceremony**, which always re-runs.
   - `reviewer-ux` and `reviewer-ui` receive deterministic non-colliding dev server ports (`+1` and `+2` offsets).
   - If all lenses return `PASS`, advances to `approve`. If any lens returns `CHANGES`, loops back to `build` (or `needs-human` if `round >= round_limit`).
9. **Stage 3d — `approver` & Multi-Repo PR Creation:**
   - Runs `approver` (`read-only`) across all job artifacts and branch diffs, outputting `round-N/decision-report.md` and `decision.md` (`APPROVE` or `ESCALATE`).
   - On `ESCALATE`: transitions to `needs-human` (syncing any embedded `json decisions` cards to the dashboard).
   - On `APPROVE`: invokes `factory/bin/job open-prs <job-id>`, which pushes `factory/<job-id>` for each target repo, calls `gh pr create` (or `gh pr ready` if a draft PR already exists), cross-links sibling PR URLs via `gh pr edit` when multiple repos are involved, records `job.prs`/`job.pr_url`, and transitions to `pr-ready`.
10. **Post-PR Retrospective (`retro`):**
    - Immediately after `open-prs` transitions a job to `pr-ready`, `runRetroIfNeeded` checks `shouldRunRetro(job, jobDir)` (triggers if `grill-decisions.md` exists, `round >= 2`, or any `feedback-*.md` exists).
    - Runs `retro` on the `fast` tier to produce `retro.md`, extracts `markdown adr` into sequential `docs/adr/ADR-NNNN-<slug>.md`, and extracts `markdown lessons` into `docs/lessons-learned.md` with case/whitespace-normalized deduplication (respecting `config.retro.write_to_repo`, falling back to `<jobDir>/adr.md` and `<jobDir>/lessons-learned.md`).

### Ceremony Levels ("Ceremony Should Match Stakes")

Ceremony rules live in `factory/lib/ceremony.mjs` and `factory/config.json` (`ceremonies`).

#### Classification Matrix & Automatic Safety Guardrails (`deriveCeremonyLevel`)

| Condition / Signals from `intake.md` & Job | Derived Level | Notes |
|---|---|---|
| `RISK: high` **OR** `SURFACES` includes `security` | **`high_stakes`** | **Hard safety guardrail:** overrides any lower `CEREMONY:` proposal from `intake`. |
| Valid `CEREMONY:` proposed by `intake` (when guardrail not triggered) | Proposed level | Accepts canonical names or aliases (`tweak`, `feature`, `big`, `fuzzy`, `high`, `security`). |
| `COMPLEXITY: high` | **`big_or_fuzzy`** | High architectural/algorithmic complexity. |
| `COMPLEXITY: medium` + `RISK: medium` + (`RESCOPED: yes` **OR** `target_repos.length > 1`) | **`big_or_fuzzy`** | Multi-repo or rescoped medium work gets full spec & phases. |
| `COMPLEXITY: low` + `RISK: low` | **`small_tweak`** | Contained, low-risk edit. |
| All other combinations (e.g., `medium`/`medium` single-repo, `low`/`medium`) | **`small_feature`** | Default focused feature path. |

#### Manual Overrides

- **CLI override:** `factory/bin/run start --ceremony <level>` sets `job.ceremony = { level, source: "cli", locked: true }`, bypassing automatic derivation in `route`.
- **Dashboard override:** During early stages (`intake`, `grill`, `needs-info`), the operator can switch ceremony via the Deliberation header dropdown (`{ type: "ceremony", level }`), setting `source: "dashboard", locked: true`. Switching to `high_stakes` immediately upgrades `job.agents.reviewers.code` and `job.agents.reviewers.security` to `frontier`. Late ceremony changes (after `spec`/`build` starts) are rejected and logged in `grill.json.superseded`.
- **CLI subcommand:** `factory/bin/job ceremony <job-id> <level>` applies a manual override directly.

#### Exact Pipeline Behavior by Ceremony Level

| Setting / Stage | `small_tweak` (*Small Tweak*) | `small_feature` (*Small Feature*) | `big_or_fuzzy` (*Big or Fuzzy*) | `high_stakes` (*High Stakes*) |
|---|---|---|---|---|
| **Tagline** | Just Do It · Check It Yourself | Grill · TDD | Spec + Plan · Phases, Verified In Between | Full Review · Doubt-Driven · Security Hardening |
| **Grill (`grill`)** | Skipped (`false`) | Short & focused (1–3 key decisions) | Full Grill | Deep Grill (failure modes, migrations, rollback, security) |
| **Spec + Plan (`spec-writer`)** | Skipped (`skip_spec: true`) | Skipped (`skip_spec: true`) | Required; `plan.md` split into `## Phase N: <title>` | Required (`spec.md` + `plan.md`) |
| **Builder Mode** | Direct surgical edit from `task.md` + `intake.md` | **Strict TDD** (failing tests RED → minimal code GREEN → refactor; evidence in `## Validation`) | **Phased execution** (`Active phase: Phase N — <title>` only; branch stays green per phase) | **Hardening mode** (explicit input/auth validation, no irreversible migrations without rollback, negative/security tests) |
| **Between Phases (`phase-check`)** | No | No | Yes (`pause_between_phases: true`); human verifies & continues or requests phase changes | No |
| **Reviewers (`review`)** | Skipped (`skip_review: true` → `gate PASS` opens PR directly) | Routed reviewers; verify real TDD tests | Routed reviewers across full diff | **Forced `reviewer-code` (`frontier`) + `reviewer-security` (`frontier`, never carried forward)**; doubt-driven prompt |
| **Approver (`approve`)** | Skipped | Standard routed tier | Standard routed tier | **Forced `frontier` tier** (`minTier: "frontier"`); requires `## Doubt-driven & Rollback check` section |

### State Machine & Persistent Artifacts

#### `job.json` Stages & Categories (`factory/bin/job`)

- **Active stages (auto-processed by `run`):** `intake`, `spec`, `build`, `gate`, `review`, `approve` (plus `merging` in `TRANSITIONS`).
- **Waiting stages (`WAITING`):** `needs-info`, `grill`, `phase-check`, `needs-human`, `on-hold`.
- **Terminal stages (`TERMINAL`):** `pr-ready`, `merged`, `rejected`.

*(Note: `factory/schema.json` documents the base contract for `job.json`, `grill.json`, `events.jsonl`, and `requests.jsonl`; runtime extensions in `factory/bin/job` also populate `target_repos`, `prs`, `ceremony`, `phases`, `current_phase`, `hold`, `provider_override`, `model_override`, and `effort_override`, and recognize stages `phase-check`, `on-hold`, and `pr-ready`.)*

#### Per-Job Artifacts (`$JOBS_DIR/<job-id>/`)

| Artifact | Producer | Purpose |
|---|---|---|
| `job.json` | `factory/bin/job` (authoritative writer) | Master job state: stage, round, `round_limit`, `target_repos`, `ceremony`, `phases`, `current_phase`, `intake`, `agents`, `routing` summary, `gate`, `reviews`, `prs`, `hold`, overrides, `cost_usd`, timestamps. |
| `task.md`, `issue.md` | `job create-task` | Original task prompt and candidate repository list (treated as untrusted data by agents). |
| `intake.md` | `intake` agent | Triage headers (`DECISION`, `COMPLEXITY`, `RISK`, `SURFACES`, `RESCOPED`, `CEREMONY`), scope, rationale, and optional `NEEDS-INFO` decision cards. |
| `investigation.md` | Extracted from `intake.md` / `grill.md` | Impacted files, dependencies, constraints, and technical risks discovered during codebase exploration. |
| `grill.json` | `decisions.mjs` / `events.mjs` / `dashboard` | Live interactive state: `agent` status/cursor, `terms` glossary, `questions` cards (options, ratings, `rec`, `answer`, `explore`, `thread`), `visual` metadata, `superseded` log, `done`/`skipped`. |
| `grill.md` | `grill` agent | Raw Markdown + `json decisions` block from latest Grill round. |
| `grill-decisions.md` | `job finish-grill` | Rendered summary of locked decisions (with axis rating tables), routine choices, deferred items, terms, and discussion notes. |
| `visual.html` / `design-visual.html` | `visualizer` / `job finish-grill` | Self-contained inline HTML/CSS/JS prototype or SVG diagram; copied to `design-visual.html` on Grill completion. |
| `design.md` | `job finish-grill` | Consolidated Stage 1 handoff combining target repos, `investigation.md`, and `grill-decisions.md`. |
| `spec.md`, `plan.md` (+ `repos/<name>/{spec,plan}.md`) | `spec-writer` | Requirements, observable acceptance criteria, out-of-scope boundaries, assumptions, and ordered/phased verification checklist. |
| `build.md`, `round-N/build-report.md` | `builder` | `STATUS: READY | BLOCKED`, changed files, checked acceptance criteria with evidence, validation commands, and round log. |
| `round-N/checks.md`, `round-N/checks.log` | `factory/bin/gate` | Deterministic `GATE: PASS | FAIL`, `COMMIT` SHA, protected-path audit, exit code, duration, and log tail/full output. |
| `round-N/review-<lens>.md` | `reviewer-{code,ux,ui,security}` | `VERDICT: PASS | CHANGES`, summary, numbered findings, and non-blocking notes. |
| `round-N/wip-<timestamp>.patch` | `orchestrator.mjs` (`preserveWorktreeWip`) | Diagnostic diff + untracked file snapshot written on mid-build crash, quota limit, or user stop while preserving the dirty worktree intact. |
| `decision.md`, `round-N/decision-report.md` | `approver` | `APPROVE` or `ESCALATE`, acceptance criteria audit, human escalation cards, and `high_stakes` rollback check. |
| `feedback-K.md`, `rejection.md` | `job feedback` / `job resume` / `job reject` | Operator steering/rebuild instructions or rejection rationale. |
| `retro.md` (+ repo `docs/adr/ADR-NNNN-*.md`, `docs/lessons-learned.md`) | `retro` + `retro.mjs` | Persistent ADR drafts and deduplicated lessons learned from multi-round or grilled jobs. |
| `events.jsonl` | `factory/bin/dashboard` | Append-only browser action stream (`seq`, `actions`) drained by the watcher. |
| `drafts.json` | `factory/bin/dashboard` (`PUT /drafts`) | Unsent browser draft state (staged selections, custom text, thread drafts, visual feedback). |
| `review-chat.json` | `factory/bin/dashboard` (`POST /chat`) | Read-only branch investigation Q&A history from the Details drawer. |
| `routing.jsonl` | `orchestrator.mjs` (`logging.mjs`) | Append-only per-attempt routing telemetry (role, round, provider, model, effort, tier, profile, action, duration, token usage, cost, error class, circuit state). |
| `activity.jsonl` | `orchestrator.mjs` / `gate` / `dashboard` | Live terminal event stream (`start`, `line`, `end` with PID/PGID) rotated at 2 MB (retaining last 1 MB). |
| `.job.lock`, `.stop-requested` | `run` / `dashboard` | PID-based single-job execution lock and user stop signal file. |

### Multi-Provider Routing & Resilience

Provider discovery, routing, invocation, and fault tolerance are implemented across `probe.mjs`, `router.mjs`, `adapters.mjs`, and `orchestrator.mjs`:

1. **Provider Probing (`factory/lib/probe.mjs`):**
   - Evaluates each provider in `config.json`: `claude` (`claude-cli`), `codex` (`codex-cli`), `antigravity` (`agy-cli`), and optionally `gemini` (`gemini-cli`, disabled by default) and `openai-compat` (local/custom OpenAI-compatible server via `codex` binary, disabled by default).
   - Checks `enabled !== false`, binary presence on `PATH`, required API key env vars (`require_api_key`), auth presence (`auth_env_any` or `auth_paths`), optional `auth_check`, live model listing (`model_list_cmd` or `GET <base_url>/models`), or `health_check` commands (including per-model `{model}` expansion for Codex so unsupported models on ChatGPT-auth accounts are automatically filtered out).
   - Results are cached in `$JOBS_DIR/.probe-cache.json` for `probe.cache_ttl_seconds` (default `300s`); bypass with `run probe --no-cache` or `GET /api/providers?refresh=1`.

2. **Signal-Based Routing & Profiles (`factory/lib/router.mjs`):**
   - Each role maps to a `(tier, effort)` pair in `config.stage_routing`:
     - **Fixed-tier roles:** `intake` (`standard/low`), `visualizer` (`standard/low`), `explore` (`fast/low`), `retro` (`fast/low`), `reviewer-security` (`frontier/medium`).
     - **Complexity-driven roles (`COMPLEXITY_ROLES`):** `spec-writer` and `builder` route on `intake.complexity` (falling back to `risk`).
     - **Risk-driven roles:** `grill`, `reviewer-code`, `reviewer-ux`, `reviewer-ui`, and `approver` route on `intake.risk`.
   - **Profiles (`--profile`):** `balanced` (default, no shift), `fast` (steps down effort, then tier by 1), `quality` (steps up effort, then tier by 1).
   - **Automatic Builder Retry Escalation:** On `builder` rounds `> 1`, the router automatically steps up `(effort → tier)` by `min(2, roundNum - 1)` steps.
   - **Floor & Operator Overrides:** `high_stakes` passes `minTier: "frontier"` for `reviewer-code`, `reviewer-security`, and `approver`. Per-job `provider_override`, `model_override`, and `effort_override` (set via UI or `job provider`/`job resume`) place the preferred target first in the candidate list.
   - **Tier Fallback Order:** `fast` → `["fast", "standard", "frontier"]`; `standard` → `["standard", "frontier", "fast"]`; `frontier` → `["frontier", "standard", "fast"]`.

3. **Provider Adapters (`factory/lib/adapters.mjs`):**
   - Translates `(access: "read-only" | "workspace-write", worktree, model, effort)` into provider-specific CLI invocations:
     - `claude-cli`: `claude -p --output-format json --permission-mode <acceptEdits|plan> [--model ...] [--effort ...]`
     - `codex-cli` / `openai-compat`: `codex -a never -c approval_policy="never" exec --ephemeral --json --sandbox <workspace-write|read-only> --cd <wt> --output-schema <schema> -o <result> ... -` (enforcing `{ report: string }` JSON schema)
     - `agy-cli`: `agy --output-format stream-json --mode <auto --dangerously-skip-permissions|plan> --model <model> -p <prompt>` — automatically adapts suffixed model IDs (e.g., `gemini-4-neon-high` → `gemini-4-neon-low`) and omits `--effort` when the model ID already encodes an effort suffix to avoid CLI conflicts.
     - `gemini-cli`: `gemini --output-format json [--model ...] --approval-mode <yolo|plan> [--thinking-level ...]`
   - Streams and summarizes live stdout/stderr lines (`summarizeStreamLine`) into `activity.jsonl` for the dashboard terminal.

4. **Error Classification, Circuit Breakers & Auto-Hold:**
   - `classifyError` separates **provider failures** (`provider_rate_limit`, `provider_quota`, `provider_auth_deprecated`, `provider_model_unsupported`, `provider_auth`, `provider_timeout`, `provider_outage`, `provider_cli_crash`) from **task failures** (`task_invalid_report`, `task_error`).
   - Provider errors open a per-run **circuit breaker** (`unhealthy.add("<provider>::<model>")`), preserve any worktree WIP patch, log `action: "fallback"` in `routing.jsonl`, and immediately try the next candidate in `plan.candidates`.
   - Invalid reports (`task_invalid_report`) fail fast without wasting fallback provider quota.
   - If all candidates exhaust with `provider_quota` or `provider_rate_limit`, `factory/bin/run` automatically calls `job hold` (recording `provider`, `retry_hint` parsed by `extractRetryHint`, and `resume_stage`) so the operator can switch providers or wait and resume from the UI.

### Interactive Dashboard Architecture

The dashboard consists of `factory/bin/dashboard` (zero-dependency Node HTTP server) and `factory/dashboard.html` (single-file SPA polling `/api/jobs`, `/api/listener`, and `/api/jobs/:id/grill` every `2000ms`, and `/api/jobs/:id/terminal` every `800ms` when a terminal pane is open):

- **Top Header Bar:** Global tab switcher (**Deliberation** with active count badge, **Monitoring** with total count badge), **Listener status pill** (`Listener: live` vs. `Listener: paused` with one-click **Start listener** and **Copy cmd**), **Theme** toggle (`system` / `light` / `dark`), **Sync** button, and live connection status.
- **Deliberation View (3-Pane Grill-First Layout):**
  - **Left Pane (Inbox & Question Rail):** Filterable job inbox (`Active` showing `grill`/`needs-info`/`phase-check`/`needs-human`, or `All`), inline **+ Start Grill** form (title, context, ceremony selector), and a round-grouped question rail (`Q1`, `Q2`, …) with progress counts, attention indicators, and status markers (`○`, `● staged`, `✓`, `⏸`).
  - **Center Pane (Focused Decision Card / Phase-Check Stepper):**
    - Displays one focused card at a time with attention level badge (`Decide carefully`, `Your call`, `Check`, `Skim`), option buttons with multi-axis rating chips (`ux`, `correct`, `risk`, `cost`), optional scope/impact tags, inline recommendation rationale, custom free-text option editor, inline **Explore deeper** pros/cons summary, **Preview A vs B** button (for UI questions), **Defer** / **Reopen**, and **Next unanswered** jump.
    - Header ceremony override selector (enabled during `intake`/`grill`/`needs-info`).
    - When a job is in `phase-check`, renders the **Phase Stepper** (phase status, commit SHA, gate verdict), quick links to `plan.md`, `checks.md`, and `Terminal`, and rendered `build.md`.
  - **Collapsible Right Side Pane (4 Tabs):**
    - **Discussion:** Real-time per-card chat backed by `POST /api/jobs/:id/ask` (`explore` agent), starter quick-prompt chips, clickable file/line code spans, animated thinking phases, error retry without duplicating user messages, and **Use as custom option** synthesis button.
    - **Visual:** Renders `visual.html` inside a sandboxed `<iframe sandbox="allow-scripts" srcdoc="...">` served under strict CSP (`default-src 'none'`), showing version, `drawing…` / `out of date` badges, **Visualize / Regenerate**, and visual feedback input.
    - **Docs:** One-click pills for `design.md`, `investigation.md`, `intake.md`, `grill-decisions.md`, `spec.md`, `plan.md`, and `adr.md`.
    - **Terminal:** Live streaming view of `activity.jsonl` with 5 color themes (`Tokyo Night`, `Catppuccin Mocha`, `Gruvbox`, `Dracula`, `Nord`), provider/model/effort/cwd metadata bar, **■ Stop** button (`POST /api/jobs/:id/stop`), **Verbose** / **Errors** filters, **Copy**, **Clear**, and **↓ Jump to live**.
  - **Sticky Footer Bar:** Stage-aware action controls (e.g., `Skip to Spec`, `Reject` with modal, staged action counter, `Send N to Agent (⌘↩)`, `Finish Grill → Spec` / `Finish Grill → Build (TDD)` with confirmation summary modal; or `Verify & Continue to Phase N+1` / `Request changes` in `phase-check`).
- **Monitoring View (8-Column Kanban Board + Slide-Over Drawer):**
  - **8 Columns:** `Intake` (`intake`, `needs-info`), `Grill` (`grill`), `Spec` (`spec`), `Build` (`build`, `gate`), `Review` (`review`), `Approve` (`approve`, `merging`), `Needs human` (`needs-human`, `phase-check`, `on-hold`), `Done` (`pr-ready`, `merged`, `rejected`).
  - **Kanban Cards:** Ceremony badge, inline **Ceremony Stage Progress Track** (e.g., `Intake → Grill → Spec → Phases (1/3) → Review → Approve → PR`), PR links, latest provider/model/effort + fallback badge, live running spinner with current command preview, per-round gate & reviewer chips, cost/elapsed metadata, and contextual `on-hold` / `needs-human` reason boxes.
  - **Slide-Over Job Drawer (5 Tabs):**
    - **Terminal:** Full live activity log, `on-hold` banner, and **■ Stop** control.
    - **Decisions:** Inline interactive view of `grill.json` cards and stage controls.
    - **Visual:** Sandboxed `visual.html` preview & feedback.
    - **Reports:** Sidebar file browser for all `.md` artifacts per job/round plus visual `routing.jsonl` timeline viewer.
    - **Details:** Operational review console featuring: `on-hold` resume/steering/provider-switch card, `needs-human` action card (`Continue to Gate → Review`, `Open PR now`, `Send feedback & rebuild`, `Reject`), **Ask about this branch** read-only chat (`POST /api/jobs/:id/chat`), **Provider, Model & Hold** live override card (with **Refresh providers**), **Repository & Branch** metadata with copy-path buttons, **What was done** summary bullets + review pills, **Gate & Tests** summary + extracted test lines, and **Changed Files** (`A`/`M`/`D` + `+/-` numstat) with click-to-expand inline syntax-highlighted diffs (`GET /api/jobs/:id/diff`).

---

## 4. Diagrams & Complete Interaction Flows

### 4.1 High-Level Component & Architecture Diagram

```mermaid
flowchart TB
    subgraph Entry["Entry Points"]
        User["Human Operator"]
        HostAgent["Host Coding Agent (Antigravity / Claude Code / Codex via /factory SKILL.md)"]
        CLI["Terminal CLI (factory/bin/run)"]
    end

    subgraph Engine["Software Factory Engine (FACTORY_HOME)"]
        Run["Orchestrator & Watcher (factory/bin/run)"]
        JobCLI["State Machine Authority (factory/bin/job)"]
        RouteCLI["Reviewer & Ceremony Router (factory/bin/route)"]
        GateCLI["Deterministic Gate (factory/bin/gate)"]
        Libs["Core Libraries (factory/lib/*: probe, router, adapters, ceremony, orchestrator, decisions, events, retro)"]
        Prompts["Agent Prompts & Config (factory/agents/*.md, config.json)"]
    end

    subgraph State["Runtime State & Artifacts (JOBS_DIR)"]
        JobStore["Per-Job Store (job.json, grill.json, drafts.json, events.jsonl, routing.jsonl, activity.jsonl, reports, visual.html)"]
        GlobalStore["Global Runtime Store (requests.jsonl, .probe-cache.json, .repo-context.md, .watch.pid, .watch-heartbeat)"]
        Worktrees["Isolated Git Worktrees (worktrees/repo-name)"]
    end

    subgraph UI["Interactive Web Dashboard"]
        DashSrv["Dashboard HTTP Server (factory/bin/dashboard :5190)"]
        Browser["Browser SPA (factory/dashboard.html: Deliberation + Monitoring)"]
    end

    subgraph External["External Providers & Repositories"]
        Providers["AI Provider CLIs (claude, codex, agy, gemini, openai-compat)"]
        TargetRepos["Target Git Repositories (+ optional .factory/checks.sh & index.sh)"]
        GitHub["GitHub via gh CLI (Branches & Cross-Linked PRs)"]
    end

    User --> HostAgent
    User --> CLI
    User <--> Browser
    HostAgent --> Run
    CLI --> Run

    Run --> JobCLI
    Run --> RouteCLI
    Run --> GateCLI
    Run --> Libs
    Libs --> Prompts

    JobCLI --> JobStore
    Run <--> GlobalStore
    Run <--> JobStore
    GateCLI --> Worktrees
    GateCLI --> JobStore

    Browser <-->|"HTTP Polling & Actions (/api/jobs, /events, /ask, /chat, /stop)"| DashSrv
    DashSrv <--> JobStore
    DashSrv <--> GlobalStore
    DashSrv -->|"Live read-only explore worker"| Libs
    DashSrv -->|"git diff / numstat"| Worktrees

    Libs -->|"Spawn CLI (read-only / workspace-write)"| Providers
    Providers -->|"Builder edits only"| Worktrees
    JobCLI -->|"git worktree add"| TargetRepos
    JobCLI -->|"git push + gh pr create/edit"| GitHub
    Libs -->|"index.sh"| TargetRepos
    Libs -->|"retro: docs/adr + lessons-learned.md"| TargetRepos
```

### 4.2 Pipeline & Ceremony State Machine

```mermaid
stateDiagram-v2
    state "needs-info" as needs_info
    state "phase-check" as phase_check
    state "needs-human" as needs_human
    state "on-hold" as on_hold
    state "pr-ready" as pr_ready

    [*] --> intake : create-task

    intake --> needs_info : DECISION NEEDS-INFO
    intake --> rejected : DECISION REJECT
    intake --> build : ACCEPT + small_tweak (skip grill & spec)
    intake --> grill : ACCEPT + grill enabled (small_feature / big_or_fuzzy / high_stakes)
    intake --> spec : ACCEPT + legacy without grill

    needs_info --> intake : operator answers
    needs_info --> rejected : operator rejects

    grill --> build : finish-grill + small_feature (skip_spec, TDD)
    grill --> spec : finish-grill or skip (big_or_fuzzy / high_stakes)
    grill --> rejected : operator rejects

    spec --> build : spec.md + plan.md written (phases extracted if big_or_fuzzy)

    build --> gate : STATUS READY
    build --> needs_human : STATUS BLOCKED

    gate --> build : GATE FAIL (round < limit) or auto-advance phase
    gate --> needs_human : GATE FAIL (round >= limit)
    gate --> phase_check : GATE PASS + big_or_fuzzy (more phases & pause_between_phases)
    gate --> pr_ready : GATE PASS + small_tweak (skip_review -> open-prs)
    gate --> review : GATE PASS (all other ceremonies)

    phase_check --> build : Verify & Continue (Phase N+1) or Phase feedback (repeat Phase N)
    phase_check --> review : Verify & Continue (final phase)
    phase_check --> rejected : operator rejects

    review --> approve : all routed reviewers PASS
    review --> build : any CHANGES (round < limit)
    review --> needs_human : any CHANGES (round >= limit)

    approve --> pr_ready : APPROVE -> open-prs + retro
    approve --> needs_human : ESCALATE

    needs_human --> build : operator feedback (extends round_limit)
    needs_human --> gate : resume-gate
    needs_human --> pr_ready : operator approve -> open-prs
    needs_human --> rejected : operator rejects

    build --> on_hold : quota/rate-limit or user Stop/Hold
    review --> on_hold : quota/rate-limit or user Stop/Hold
    spec --> on_hold : quota/rate-limit or user Stop/Hold
    on_hold --> build : resume (optional provider/model/effort/steering)
    on_hold --> gate : resume-gate
    on_hold --> pr_ready : open PR now
    on_hold --> rejected : operator rejects

    pr_ready --> merged : operator merges PR on GitHub
    merged --> [*]
    rejected --> [*]
```

### 4.3 Complete End-to-End Interaction Sequence

```mermaid
sequenceDiagram
    actor User as Human Operator
    participant Agent as Host Agent / CLI
    participant Run as Orchestrator & Watcher (run)
    participant Job as State Authority (job / route / gate)
    participant Dash as Dashboard Server & UI (:5190)
    participant AI as Provider CLIs (claude / codex / agy)
    participant GH as Git Worktrees & GitHub (gh)

    User->>Agent: /factory "Add feature X" (or CLI run start)
    Agent->>Run: factory/bin/run start --title ... --text ...
    Run->>Job: job create-task -> task.md, job.json (intake)
    Run->>GH: Pre-flight index.sh (hash-gated) -> .repo-context.md
    Run->>AI: Pre-flight probeProviders() -> .probe-cache.json

    Run->>AI: Execute intake (read-only)
    AI-->>Run: intake.md + investigation.md
    Run->>Job: route job-id -> reviewers + ceremony level
    Run->>Job: job advance grill
    Run->>AI: Execute grill round 1 (read-only)
    AI-->>Run: grill.md -> grill.json (decision cards)
    Run->>Dash: Ensure dashboard (:5190) & detached watcher running
    Run-->>User: Open http://localhost:5190/?job=id&tab=deliberation

    rect rgb(245, 245, 245)
        Note over User,AI: Interactive Deliberation Loop (Grill)
        User->>Dash: Ask question in Discussion chat (POST /ask)
        Dash->>AI: Live explore (mode=thread, read-only)
        AI-->>Dash: Code-grounded reply saved in grill.json
        Dash-->>User: Render chat reply with file:line citations

        User->>Dash: Stage answers / Explore deeper / Visualize (POST /events)
        Dash->>Run: Append to events.jsonl (polled every 2s)
        Run->>AI: Run explore / visualizer (async) / grill next round
        AI-->>Run: explore.md / visual.html / updated grill.json
        Run->>Job: job sync -> update job.json
        Dash-->>User: Poll updates cards & sandboxed visual.html iframe
    end

    User->>Dash: Click Finish Grill (POST /events finish)
    Run->>Job: job finish-grill -> grill-decisions.md, design.md, create worktrees
    Job->>GH: git worktree add -b factory/job-id worktrees/repo-name

    alt Ceremony uses Spec (big_or_fuzzy / high_stakes)
        Run->>AI: Execute spec-writer (read-only)
        AI-->>Run: spec.md + plan.md (+ repos/name/{spec,plan}.md)
        Run->>Job: job set-phases (if big_or_fuzzy) -> advance build
    end

    loop For each Phase (if big_or_fuzzy) and Build Round (up to round_limit)
        Run->>AI: Execute builder (workspace-write in worktree)
        AI->>GH: Edit project files in worktrees/repo-name
        AI-->>Run: build.md (STATUS READY)
        Run->>Job: gate job-id (protected_paths + checks.sh)
        Job->>GH: Run checks.sh in worktree (stream to activity.jsonl)
        Job-->>Run: round-N/checks.md (GATE PASS or FAIL)
        opt big_or_fuzzy with remaining phases
            Run->>Job: advance phase-check
            User->>Dash: Inspect Phase N & click Verify & Continue
            Dash->>Run: continue-phase event -> advance build (Phase N+1)
        end
    end

    opt Ceremony runs Review (not small_tweak)
        loop For each routed lens in job.agents.reviewers (code, ux, ui, security)
            Run->>AI: Execute reviewer-lens (read-only; carries forward prior PASS except high_stakes security)
            AI-->>Run: round-N/review-lens.md (VERDICT PASS or CHANGES)
        end
        Run->>AI: Execute approver (read-only)
        AI-->>Run: decision.md (APPROVE or ESCALATE)
    end

    Run->>Job: job open-prs job-id
    Job->>GH: git push -u origin factory/job-id & gh pr create (+ cross-links)
    Job->>AI: If retro triggered -> execute retro (fast tier)
    AI-->>Job: retro.md -> docs/adr/ADR-NNNN-*.md & docs/lessons-learned.md
    Job-->>Dash: stage = pr-ready (PR URLs visible in Details & Kanban)
    User->>GH: Review diff & merge PR manually on GitHub
```

### 4.4 Artifact & Data Transformation Flow

```mermaid
flowchart LR
    Input["Raw Task Input (--text / --file / --stdin / UI)"] --> Task["task.md & issue.md + job.json (intake)"]
    Context["index.sh (hash-gated) -> .repo-context.md"] -.-> Intake
    Task --> Intake["intake agent"]
    Intake --> IntakeMd["intake.md (DECISION, COMPLEXITY, RISK, SURFACES, CEREMONY)"]
    Intake --> InvMd["investigation.md (impacted files & risks)"]

    IntakeMd --> Route["route CLI (reviewers & ceremony)"]
    IntakeMd --> Grill["grill + explore + visualizer"]
    InvMd --> Grill
    Context -.-> Grill

    Grill --> GrillJson["grill.json (cards, ratings, threads)"]
    Grill --> VisualHtml["visual.html (sandboxed prototype / SVG)"]
    GrillJson --> Finish["job finish-grill"]
    VisualHtml --> Finish
    InvMd --> Finish

    Finish --> GrillDec["grill-decisions.md"]
    Finish --> DesignVis["design-visual.html"]
    Finish --> DesignMd["design.md (binding Stage 1 handoff)"]

    DesignMd --> SpecWriter["spec-writer agent"]
    Context -.-> SpecWriter
    SpecWriter --> SpecMd["spec.md + plan.md (+ repos/name/{spec,plan}.md)"]

    DesignMd -->|"small_feature (skip_spec)"| Builder["builder agent (in isolated worktree)"]
    IntakeMd -->|"small_tweak (direct)"| Builder
    SpecMd --> Builder

    Builder --> BuildMd["build.md + worktree commits"]
    BuildMd --> Gate["gate CLI (checks.sh + protected_paths)"]
    Gate --> ChecksMd["round-N/checks.md & checks.log"]

    ChecksMd -->|"GATE PASS"| Reviewers["reviewer-{code,ux,ui,security}"]
    Reviewers --> ReviewMd["round-N/review-*.md"]
    ReviewMd -->|"All PASS"| Approver["approver agent"]
    Approver --> DecisionMd["decision.md (APPROVE / ESCALATE)"]

    ChecksMd -->|"small_tweak PASS"| OpenPR["job open-prs"]
    DecisionMd -->|"APPROVE"| OpenPR
    OpenPR --> PRs["GitHub Pull Request(s) (cross-linked if multi-repo)"]

    OpenPR -->|"grill / round>=2 / feedback"| Retro["retro agent"]
    GrillDec -.-> Retro
    DecisionMd -.-> Retro
    Retro --> RetroMd["retro.md"]
    Retro --> ADR["docs/adr/ADR-NNNN-*.md"]
    Retro --> Lessons["docs/lessons-learned.md (deduplicated)"]
```

---

## 5. How to Install It

### Prerequisites

- **Node.js 20+** (`node --version` ≥ 20.0.0) — zero npm packages to install, no Python required.
- **Git** (with worktree support and configured remotes for target repositories).
- **Bash** (POSIX/GNU Bash for `checks.sh`, `index.sh`, and `install-global`).
- **GitHub CLI (`gh`)** — installed and authenticated (`gh auth status`) with permission to push branches and open PRs on target repositories.
- **At least one supported AI Provider CLI** installed on `PATH` and authenticated:
  - **Claude Code:** `claude` (auth via `ANTHROPIC_API_KEY` or `~/.claude`)
  - **OpenAI Codex:** `codex` (auth via `OPENAI_API_KEY` or `~/.codex`)
  - **Antigravity CLI:** `agy` (auth via `~/.gemini/antigravity-cli`)
  - *(Optional, disabled by default in `factory/config.json`)* **Gemini CLI:** `gemini` (`GEMINI_API_KEY` / `GOOGLE_API_KEY` or `~/.gemini`)
  - *(Optional, disabled by default in `factory/config.json`)* **OpenAI-compatible endpoint** (e.g., Ollama at `http://localhost:11434/v1` via `codex` CLI)

### Global Installation (Recommended)

A global install keeps target repositories completely free of factory files while making `/factory` available everywhere:

```bash
# 1. Clone software-factory once
git clone https://github.com/Khanos/software-factory ~/workspace/software-factory

# 2. Link the portable skill globally
~/workspace/software-factory/factory/bin/install-global
```

What `factory/bin/install-global` does:
- Resolves `FACTORY_HOME` (defaulting to the cloned repository root) and validates `.agents/skills/factory/SKILL.md`.
- Creates symlinks pointing to `$FACTORY_HOME/.agents/skills/factory` at:
  - `~/.agents/skills/factory` (discovered by **Antigravity** and **Codex**)
  - `~/.claude/skills/factory` (discovered by **Claude Code**)
- Supports `--home <dir>` if installing into a custom home directory.

Verify the symlinks:

```bash
ls -la ~/.agents/skills/factory ~/.claude/skills/factory
```

In global mode, runtime state and isolated worktrees are stored under `$FACTORY_HOME/jobs/` (or `$FACTORY_JOBS_DIR` if overridden), never inside target repositories.

### Local / Per-Repository Setup

You can also customize target repositories or run a local install:

1. **Per-Repository Hooks (Works with Global Install — Zero Engine Duplication):**
   Add optional executable Bash scripts inside any target repo at `<repo>/.factory/checks.sh` and/or `<repo>/.factory/index.sh`:
   - **`.factory/checks.sh`**: Runs with the job worktree as `cwd`. Must be deterministic, non-interactive, and read-only (no `--fix` or `--update-snapshots`). Exit `0` only when lint, typecheck, tests, and build pass. If omitted, Software Factory falls back to `$FACTORY_HOME/factory/checks.sh` (which auto-detects `package.json` via `npm`/`pnpm`/`yarn`, `Cargo.toml`, `go.mod`, `pyproject.toml`/`pytest.ini`, or falls back to `git diff --check`).
   - **`.factory/index.sh`**: Writes a structural map to `$FACTORY_CONTEXT_OUT` whenever `origin/<base_branch>` changes. If omitted, falls back to `$FACTORY_HOME/factory/index.sh`.
   - Ensure scripts are executable (`chmod +x .factory/checks.sh .factory/index.sh`).

2. **Full Local Install Inside a Single Repository:**
   - Copy `factory/` (excluding `factory/jobs/`), `.agents/skills/factory/SKILL.md`, and symlink `.claude/skills/factory/SKILL.md -> ../../../.agents/skills/factory/SKILL.md`.
   - Make `factory/bin/*`, `factory/checks.sh`, and `factory/index.sh` executable (`chmod +x`).
   - Add `factory/jobs/` to `.gitignore`.
   - Set `base_branch` in `factory/config.json` to match the repository's default branch.
   - When `factory/config.json` exists in `cwd`, `resolveJobsDir` automatically uses `<cwd>/factory/jobs`.

### Verification

Run provider probing and self-checks to verify your installation:

```bash
# 1. Verify available AI providers, authentication, and live model health checks
~/workspace/software-factory/factory/bin/run probe --no-cache

# 2. Verify GitHub CLI authentication
gh auth status

# 3. Run the software-factory test suite & syntax checks (from FACTORY_HOME)
cd ~/workspace/software-factory && bash factory/checks.sh
```

The `probe` command prints a JSON snapshot showing each provider's `available` status, `reason`, `source` (`catalog`, `health_check`, `live`, `catalog_fallback`, `config`, `local`), and verified `models`.

---

## 6. How to Use It

### Invoking the Factory

#### Option A: Via the `/factory` Skill (Zero-Terminal Mode)

From any project or multi-repo workspace inside Antigravity, Claude Code, or Codex:

```text
/factory Add a persisted dark mode toggle to settings
```

Or referencing a ticket/spec document or specific repositories:

```text
/factory Implement the billing webhook changes described in docs/billing-ticket.md across ./api and ./web
```

The host agent resolves `FACTORY_HOME`, runs `factory/bin/run start`, confirms the detached watcher (`run --watch --detach`) is live, and hands you the browser URL (`http://localhost:5190/?job=<job-id>&tab=deliberation`).

#### Option B: Direct CLI Invocation (`factory/bin/run`)

```bash
# Start a task from inline text (auto-detects current Git repo or child Git repos)
factory/bin/run start --title "Add dark mode" --text "Add a persisted theme toggle to settings"

# Start from a Markdown file or ticket across multiple explicit repositories
factory/bin/run start --title "Sync JWT auth" --file ./ticket.md --repo ./api --repo ./web

# Start from stdin with explicit ceremony and routing profile
cat spec-draft.md | factory/bin/run start --title "Fix button typo" --stdin --ceremony small_tweak --profile fast

# Start headless without auto-opening a browser tab, on a custom dashboard port
factory/bin/run start --title "Refactor cache" --text "..." --no-open --port 5200
```

**Supported `factory/bin/run` Subcommands & Flags:**

| Command / Flag | Description |
|---|---|
| `run start` | Creates a new job, runs pre-flight `index.sh` + `probe`, runs `intake` (and `grill` round 1 if applicable), starts dashboard + detached watcher, and opens the Deliberation URL. |
| `--title <str>` | Short job title (3–7 words; defaults to first line of input text, truncated to 72 chars). |
| `--text <str>` | Inline task description. |
| `--file <path>` | Path to a file containing the task description/spec. |
| `--stdin` | Read task description from standard input (also automatic when stdin is not a TTY). |
| `--repo <path>` | Target Git repository path (repeatable for multi-repo jobs). Omit for auto-discovery. |
| `--ceremony <level>` | Lock ceremony level: `small_tweak` (`tweak`), `small_feature` (`feature`), `big_or_fuzzy` (`big`, `fuzzy`), or `high_stakes` (`high`, `security`). |
| `--profile <name>` | Routing profile: `balanced` (default), `fast` (1 step down), or `quality` (1 step up). |
| `--port <n>` | Dashboard HTTP port (default `5190`). |
| `--no-open` | Skip auto-opening the browser on `start`. |
| `run [job-id]` / `run --watch` | Processes queued events and active jobs once, or loops continuously every 2s with `--watch`. Add `--detach` to daemonize idempotently (writes `.watch.pid` and `.watch-heartbeat`), and `--dashboard` to ensure the dashboard server is running. |
| `run probe [--no-cache]` | Probes configured AI providers and prints the JSON availability snapshot. |
| `run feedback <job-id>` | Pipes stdin as operator feedback to a `needs-human` or `phase-check` job and returns it to `build`. |
| `run reject <job-id>` | Pipes optional stdin rationale to reject a waiting job. |

Additional operational utilities:

```bash
factory/bin/job summary                       # Table of all jobs, stages, rounds, PR URLs, providers, and cost
factory/bin/job finish-grill <job-id> [--skip] # Finalize Grill into design.md from CLI
factory/bin/job ceremony <job-id> <level>     # Override ceremony level
factory/bin/job hold <job-id> --reason manual # Put a job on hold
factory/bin/job resume <job-id> --provider claude --model claude-sonnet-5-5 --effort high
factory/bin/dashboard --open [--port 5190] [--lan] [--detach]
```

### Operational Walkthrough

#### 1. Deliberating in the Browser UI (**Deliberation** Tab)

1. **Navigate & Decide Cards:** Select a task from the left **Inbox** (or start one with **+ Start Grill**). Use the question rail or keyboard shortcuts to work through each decision card:
   - `j` / `k`: move to next / previous card.
   - Click an option (or press `Enter` to accept the recommended option), or click **Custom option** to type your own decision. Selections are auto-saved to `drafts.json` and marked `● staged`.
   - `e` (or **Explore deeper**): asks `explore` for a code-grounded pros/cons table per option.
   - `d` (or **Defer**): defers the question.
   - `⌘↩` / `Ctrl+Enter` (or **Send N to Agent**): ships all staged answers in one batch to `events.jsonl`; the watcher runs the next Grill round automatically.
2. **Use Live Code-Grounded Discussion Chat:** In the right **Discussion** pane, click a starter prompt chip (e.g., *"Which files do A vs B touch?"*) or type a question and press `Enter` (`Shift+Enter` for newline). The dashboard invokes `explore` live and renders replies with highlighted `path/to/file:line` citations. Click **Use as custom option** on any reply to turn it into a staged custom answer.
3. **Generate Sandboxed Visuals:** Switch to the **Visual** tab and click **Visualize** (or click **Preview A vs B** directly on any UI decision card). The `visualizer` agent generates a self-contained HTML prototype or SVG diagram rendered in a locked-down `srcdoc` iframe, marking settled decisions plainly and open questions as `assumed · Qn open`. Type visual change requests in the feedback box to iterate asynchronously.
4. **Inspect Docs & Override Ceremony:** Check `investigation.md`, `intake.md`, or `design.md` in the **Docs** tab. While in `intake`, `grill`, or `needs-info`, change the ceremony level using the header dropdown if you want to promote or downgrade pipeline rigor.
5. **Finalize Grill:** Click **Finish Grill → Spec** (or **Finish Grill → Build (TDD)** for `small_feature`). Review the confirmation modal (settled vs. deferred decisions and target repos) and confirm. The factory compiles `design.md` and begins autonomous execution.

#### 2. Handling Phased Verification (`big_or_fuzzy`)

When a `big_or_fuzzy` job finishes Phase `N` and passes `gate` (`checks.sh`), it pauses in `phase-check`:

1. Open the job in **Deliberation** (it also appears in the **Needs human** column of Monitoring).
2. Inspect the **Phase Stepper** (showing verified, awaiting-check, and pending phases with commit SHAs and gate status), read `build.md`, or click **View plan.md** / **View checks.md** / **Open Terminal**.
3. Choose one of two actions in the footer bar:
   - **Verify & Continue to Phase N+1** (or **Verify & Continue to Review** after the final phase): marks Phase `N` `verified` and advances to Phase `N+1` (or `review`).
   - **Request changes:** type phase-specific feedback and submit—the job writes `feedback-K.md` and returns to `build` while staying on Phase `N`.

#### 3. Monitoring Execution, Inspecting `Details`, & Merging PRs

1. Switch to the **Monitoring** tab to view all jobs across the 8 Kanban columns with live running spinners, ceremony stage tracks, round gate/reviewer chips, and API-equivalent cost estimates.
2. Click any card to open the slide-over drawer:
   - **Terminal tab:** Watch live agent tool calls, shell commands, and `checks.sh` output in real time. Click **■ Stop** to immediately terminate a runaway process tree and put the job `on-hold` without losing worktree changes.
   - **Details tab:** Before opening or merging PRs, inspect:
     - **Repository & Branch:** Repo paths, worktree paths (with **Copy** buttons), branch/base refs, short commit SHA, and PR links.
     - **Changed Files:** Complete `A`/`M`/`D` file list with `+added / -deleted` line counts; click any file row to expand its inline unified git diff.
     - **Gate & Tests:** Latest `checks.md` verdict, summary bullets, and extracted test result lines.
     - **What was done:** `build.md` and `decision.md` summaries alongside ceremony and reviewer badges.
     - **Ask about this branch:** Read-only branch chat (`POST /api/jobs/:id/chat`) to query the worktree, diffs, or reviewer notes without triggering a rebuild.
     - **Provider, Model & Hold / On-Hold / Needs-Human Controls:** Switch provider/model/effort on the fly, add steering notes when resuming from `on-hold`, or handle escalations (`Continue to Gate → Review`, `Open PR now`, `Send feedback & rebuild`, or `Reject`).
   - **Reports tab:** Browse every Markdown report per job/round and inspect the full `routing.jsonl` attempt/fallback timeline.
3. Once the job reaches `pr-ready`, follow the PR link(s) to GitHub, review the diff (and cross-linked sibling PRs in multi-repo runs), and merge manually.

---

## 7. Configuration & Reference Appendix

### Configuration Schema (`factory/config.json`)

| Top-Level Key | Default / Structure | Purpose |
|---|---|---|
| `concurrency` | `3` | Configured worker concurrency setting. |
| `max_rounds` | `3` | Default `round_limit` before a failing build/gate/review loop escalates to `needs-human`. |
| `base_branch` | `"main"` | Fallback base branch when a repo's `origin/HEAD` cannot be detected. |
| `merge_method` | `"merge"` | Repository merge method metadata (`merge`, `squash`, `rebase`). |
| `default_profile` | `"balanced"` | Default routing profile (`balanced`, `fast`, `quality`). |
| `probe` | `{ timeout_seconds: 15, cache_ttl_seconds: 300 }` | Timeout per provider health/model check and TTL for `.probe-cache.json`. |
| `providers` | Map of `claude`, `codex`, `antigravity`, `gemini` (`enabled: false`), `openai-compat` (`enabled: false`) | Per-provider `kind` (`claude-cli`, `codex-cli`, `agy-cli`, `gemini-cli`, `openai-compat`), `binary`, `enabled`, `auth_env_any`, `auth_paths`, `supports_effort`, optional `health_check` / `base_url` / `api_key_env`, and configured `models` list. |
| `tiers` | `{ fast: [...], standard: [...], frontier: [...] }` | Ordered preference list of `{ provider, model }` targets per capability tier. |
| `stage_routing` | Map of all 12 agent roles (`intake`, `grill`, `visualizer`, `explore`, `retro`, `spec-writer`, `builder`, `reviewer-code`, `reviewer-ux`, `reviewer-ui`, `reviewer-security`, `approver`) | Either fixed `{ tier, effort }` or level-keyed `{ low, medium, high }` rules (plus optional per-rule `override` target list). |
| `labels` | `{ queue: "factory", grill: "factory:grill", needs_info: "factory:needs-info", needs_human: "factory:needs-human" }` | Labels used for job classification and optional GitHub issue compatibility. |
| `routing` | `{ low: { code: "fast" }, medium: { code: "standard" }, high: { code: "frontier" } }` | Maps `intake.risk` to the base `code` reviewer tier. |
| `surface_reviewers` | `{ ui: { ux: "standard", ui: "fast" }, security: { security: "frontier" } }` | Extra reviewer lenses attached by `factory/bin/route` based on `intake.surfaces`. |
| `ceremonies` | Map of `small_tweak`, `small_feature`, `big_or_fuzzy`, `high_stakes` | Per-ceremony policy flags: `label`, `grill`, `skip_spec`, `skip_review`, `tdd`, `phases`, `pause_between_phases`, `doubt_driven`, `force_security_reviewer`, `force_frontier_approver`. |
| `protected_paths` | `["factory/checks.sh", "factory/index.sh", "factory/config.json", "factory/bin/*", "factory/lib/*", "factory/agents/*", ".agents/skills/factory/*", ".claude/skills/factory/*"]` | Glob patterns audited by `factory/bin/gate`; modifying or deleting any matching tracked file fails the gate. |
| `context` | `{ index_script: "factory/index.sh", output: "factory/jobs/.repo-context.md" }` | Pre-flight context indexing script path and default output path. |
| `retro` | `{ adr_dir: "docs/adr", lessons_file: "docs/lessons-learned.md", write_to_repo: true }` | Destination paths and repo-write toggle for post-PR retrospective ADRs and deduplicated lessons. |
| `ports` | `{ base: 5100, step: 10 }` | Deterministic dev-server port allocation per job (`base + step * jobNum + offset`, where `builder=+0`, `reviewer-ux=+1`, `reviewer-ui=+2`). |
| `prices_usd_per_mtok` | Per-model rates (`input`, `output`, `cache_read`, optional `cache_write_5m`/`cache_write_1h`) | Used by `logging.mjs` to compute API-equivalent `cost_usd` from provider token usage. |

### Dashboard HTTP API (`factory/bin/dashboard`)

All endpoints bind to `127.0.0.1:<port>` (default `5190`) by default. When launched with `--lan`, the server binds `0.0.0.0:<port>` and requires the generated hex token via query parameter `?t=<token>` or header `X-Factory-Token` on non-loopback requests (returning `403` on mismatch). Request bodies are capped at 256 KB. No `DELETE` endpoints are exposed; job cancellation/rejection is recorded via `POST /api/jobs/:jobId/events`.

| Method | Endpoint | Purpose & Behavior |
|---|---|---|
| `GET` | `/` , `/index.html` | Serves `factory/dashboard.html` with `Cache-Control: no-store`. |
| `GET` | `/api/jobs` | Lists all jobs in `jobsDir`, enriched with `grill_summary`, `reports`, `live_activity`, and `needs_human_reason`. |
| `GET` | `/api/providers` | Returns enabled providers, availability, models, and `effort_levels`. Pass `?refresh=1` to force a fresh `probeProviders` run. |
| `GET` | `/api/listener` | Returns watcher liveness (`active`, based on `.watch-heartbeat` < 15s), `command`, `factory_home`, and `jobs_dir`. |
| `POST` | `/api/listener/start` | Idempotently starts the detached background watcher (`factory/bin/run run --watch --detach`). |
| `POST` | `/api/jobs/start` | Queues a new task `{ title, body?, ceremony?, labels? }` into `<jobsDir>/requests.jsonl` (returns `400` on missing title or invalid ceremony). |
| `POST` | `/api/sync` | Appends a `{ type: "sync" }` request to `<jobsDir>/requests.jsonl`. |
| `GET` | `/api/jobs/:jobId` | Returns raw `job.json` enriched with `reports`. |
| `GET` | `/api/jobs/:jobId/grill` | Returns `grill.json` enriched with `listener_active`. |
| `GET` | `/api/jobs/:jobId/drafts` | Returns persisted unsent UI drafts (`drafts.json`). |
| `PUT` | `/api/jobs/:jobId/drafts` | Atomically saves unsent UI drafts (`{ answers, freeText, threads, visualFeedback }`) to `drafts.json`. |
| `GET` | `/api/jobs/:jobId/details` | Returns repository/worktree/branch/commit metadata, `git diff` changed-file numstat, latest gate summary & test lines, `build.md`/`decision.md` summaries, reviews, phases, ceremony, hold, overrides, and `needs_human_reason`. |
| `GET` | `/api/jobs/:jobId/chat` | Returns read-only branch chat history (`review-chat.json`). |
| `POST` | `/api/jobs/:jobId/chat` | Runs read-only `explore` against the job's worktree/reports for `{ question }` (120s timeout), persists to `review-chat.json`, returns `{ ok, question, reply, messages }`. |
| `GET` | `/api/jobs/:jobId/diff` | Query `?file=<relPath>&repo=<name>` — returns unified `git diff` (truncated at 64 KB) for a single file on the job branch; rejects absolute paths and `..` traversal (`400`). |
| `GET` | `/api/jobs/:jobId/terminal` | Query `?offset=<bytes>&tail=<bytes>` — streams incremental `activity.jsonl` entries, new byte `offset`, `reset` flag on file rotation, `active_runs`, and `latest_run`. |
| `GET` | `/api/jobs/:jobId/visual` | Serves `visual.html` with strict sandbox CSP (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:`) and `X-Content-Type-Options: nosniff`. |
| `GET` | `/api/jobs/:jobId/report/:relPath` | Serves any `.md` report or `routing.jsonl` inside the job directory as `text/plain`; rejects path traversal and non-allowed extensions (`403`). |
| `POST` | `/api/jobs/:jobId/ask` | Live per-card Discussion chat `{ card_id, question }`: appends user message to `grill.json` (deduplicated on retry), runs `explore` (`mode: "thread"`, 90s default timeout), persists agent reply, and returns `{ ok, card_id, question, reply, thread }`. |
| `POST` | `/api/jobs/:jobId/stop` | Immediately terminates active child process trees (`SIGTERM` → `SIGKILL` after 1.5s), writes `.stop-requested`, and transitions the job to `on-hold` preserving `resume_stage` (`409` if already terminal). |
| `POST` | `/api/jobs/:jobId/events` | Appends `{ type: "send", seq, at, job, actions }` to `<jobDir>/events.jsonl` (supported action types: `answer`, `defer`, `reopen`, `explore`, `thread`, `visualize`, `visual-feedback`, `finish`, `skip`, `continue-phase`, `ceremony`, `feedback`, `approve`, `resume-gate`, `hold`, `resume`, `switch-provider`, `reject`). If `hold` is included, active runs are also stopped immediately. |
