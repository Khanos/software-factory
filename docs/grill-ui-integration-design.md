# Bring `grill-with-ui` Ideas into `software-factory`

This design introduces four interactive human-in-the-loop capabilities inspired by `grill-with-ui` into `software-factory`: a plain Node.js local dashboard server (`factory/bin/dashboard`) writing per-job `events.jsonl` queues drained by `factory/bin/run --watch` through `factory/bin/job`; structured decision cards (lettered options, ratings, attention levels, and recommendations) embedded as validated fenced JSON blocks in agent Markdown reports; a dedicated pre-spec `grill` stage (`intake → grill → spec`) auto-triggered on high-risk or high-complexity issues (or a `factory:grill` label) that hands off binding `grill-decisions.md` to `spec-writer`; and on-demand visual previews (`visual.html`) drawn asynchronously by a dedicated `visualizer` agent and rendered inside an expanded job workspace in `factory/dashboard.html`.

## Terms

- **dashboard server**: The local HTTP server that serves `factory/dashboard.html` and handles browser submissions. *Avoid:* backend, API.
- **decision card**: A structured question with lettered options, ratings, attention level, and a recommended choice. *Avoid:* form, prompt.
- **grill stage**: An optional interactive design-interview stage between `intake` and `spec`, tracked in `job.json`. *Avoid:* clarification, Q&A.
- **visualizer**: A read-only factory agent that writes a self-contained `visual.html` prototype or diagram for one job. *Avoid:* mockup generator, renderer.

## Why

Today `software-factory`'s dashboard (`factory/dashboard.html`) is read-only, `intake` (`NEEDS-INFO`) and `approver` (`ESCALATE`) ask unstructured free-text questions on GitHub, and `spec-writer` is forbidden from asking questions so it guesses under `## Assumptions` — causing expensive build and review rounds to be wasted before an escalation catches a product decision. Bringing `grill-with-ui`'s interactive local browser loop, structured decision cards, pre-spec design grilling, and live visual previews into `software-factory` makes human-in-the-loop decisions faster, clearer, and cheaper while preserving the factory's local-first, file-backed architecture.

## Locked decisions

### 1. First-slice capabilities (Q1)

Include all four capabilities in the design and implementation scope: **(A)** an interactive dashboard (`events.jsonl` + Send button) for `needs-info`, `needs-human`, approval, and rejection; **(B)** structured decision cards for `intake` (`NEEDS-INFO`), `approver` (`ESCALATE`), and `grill`; **(C)** an optional pre-spec `grill` stage between `intake` and `spec`; and **(D)** on-demand visual previews (`visual.html`) rendered inside the dashboard.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A: Interactive dashboard (`events.jsonl` + Send button)** | good | good | mixed | good |
| **B: Structured decision cards for `intake` and `approver`** | good | good | good | good |
| **C: Optional pre-spec `grill` stage between `intake` and `spec`** | good | mixed | mixed | mixed |
| **D: Visual previews (`visual.html` prototype or diagram)** | good | mixed | mixed | poor |

- **Why all four were selected together:** Rather than shipping an interactive dashboard that only covers `needs-info` and `needs-human` and re-architecting the job workspace later for `grill` and `visual.html`, designing all four together ensures the event queue (`events.jsonl`), the job workspace UI, and the structured card schema natively support multi-round grilling, `explore`/threads, and asynchronous visual redraws from day one.
- **Trade-offs accepted:** Introducing a browser write path (A) requires strict two-file ownership so it never races `factory/bin/job`; adding a new stage (C) touches `TRANSITIONS` and `spec-writer` inputs; and HTML visual generation (D) carries the highest token cost, which is bounded by making visuals strictly on-demand (Decision 7).

### 2. Browser-to-factory write path (Q2)

Use a **two-file event queue**: the dashboard server appends browser submissions to `events.jsonl` and never mutates `job.json` or runs `gh` commands; `factory/bin/run` (or `/factory`) drains pending events through `factory/bin/job`.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A: Two-file event queue (`events.jsonl` drained through `factory/bin/job`)** | good | good | good | good |
| B: Direct CLI execution (dashboard server shells out to `factory/bin/job` on POST) | good | mixed | mixed | good |
| C: GitHub-only writes (dashboard stays read-only and deep-links to GitHub) | poor | good | good | good |

- **Why A won:** It is best or tied on every axis. It mirrors `grill-with-ui`'s zero-lock ownership model: `factory/bin/job` remains the sole writer of `job.json`, the dashboard server needs no git or GitHub credentials, and operators can stage and submit answers even when no factory run is active.
- **Why B lost:** Shelling out to `factory/bin/job` on HTTP POST couples the browser server to `.run.lock`, git worktrees, and `gh` CLI credentials, and introduces concurrency races if a run is already active.
- **Why C lost:** Deep-linking to GitHub forces context-switching out of the dashboard, loses one-click option acceptance and batching, and cannot support multi-round grilling or visual feedback loops.

### 3. Dashboard server runtime (Q3)

Build the local dashboard server in **plain Node.js (`server.mjs` / `factory/bin/dashboard`)** with zero external npm dependencies.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| A: Python 3 stdlib (`http.server`) in `factory/bin/dashboard` | good | good | good | good |
| **B: Plain Node.js (`server.mjs`)** | good | mixed | mixed | good |
| C: Invoke the installed `grill-with-ui` skill's `server.mjs` as an external tool | mixed | poor | poor | good |

- **Why B won:** Plain Node.js lets `software-factory` directly port proven patterns from `grill-with-ui`'s `server.mjs` (atomic file watching, `--detach`, `--open`, `--lan` with per-serve `?t=` token, JSONL event streaming, and `wait` / `pending` helpers) with no build step or npm install. Its weakest axes are technical correctness and risk relative to Python because the repo now depends on Node.js alongside Python 3 and cannot directly `import` from `factory/lib/`, so the server must read `factory/config.json` and `factory/jobs/*` files directly over the filesystem contract.
- **Why A lost:** Rewriting `grill-with-ui`'s server mechanics in Python stdlib (`http.server`) is less ergonomic for concurrent SSE/polling and detached lifecycle management than porting the battle-tested Node implementation.
- **Why C lost:** Depending on an external skill path outside the repository would break portability and prevent factory-specific endpoints (multi-job board, job reports, `visual.html` per job).

### 4. Pre-spec `grill` stage in the state machine (Q4)

Add a **dedicated `grill` stage (`intake → grill → spec`)** to `TRANSITIONS` in `factory/bin/job`, automatically triggered when `intake` outputs `RISK: high` or `COMPLEXITY: high`, or when the GitHub issue carries a `factory:grill` label (with a **Skip to spec** action available in the dashboard and CLI). Add `grill` to `WAITING` so `factory/bin/run` parks the job while waiting for browser input, allow `grill → {"spec", "rejected"}` in `TRANSITIONS`, and extend `job reject` to accept jobs in `grill` alongside `needs-info` and `needs-human`. Route `grill` in `factory/config.json`'s `stage_routing` by complexity (`low`/`medium` → `standard`, `high` → `frontier`), and update `execute_stage()` in `factory/lib/orchestrator.py` to use `Path(job["worktree"]) if job.get("worktree") else repo` for all read-only roles since no git worktree exists before `spec`.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A: Dedicated `grill` stage, auto-triggered on high risk/complexity or `factory:grill` label (with skip-to-spec)** | mixed | good | good | good |
| B: Dedicated `grill` stage, opt-in only via `factory:grill` label or `DECISION: GRILL` | good | good | mixed | good |
| C: Reuse `needs-info` as a multi-round grill loop with no new stage | mixed | poor | mixed | good |

- **Why A won:** Keeping `grill` distinct from `needs-info` separates "waiting on an external issue author on GitHub" from "interactive operator design interview", and auto-triggering on high risk or high complexity catches the exact jobs where `spec-writer` assumptions otherwise cause costly rebuilds. Its weakest axis is user experience: high-risk jobs pause for human input before building unless the operator clicks **Skip to spec**.
- **Why B lost:** Requiring an opt-in label or explicit intake verdict increases the risk that an under-specified high-risk issue slips straight into `spec` and `build` with unvetted assumptions.
- **Why C lost:** Overloading `needs-info` conflates GitHub author clarification with local operator design grilling, complicating label management, transition guards, and dashboard columns.

### 5. `events.jsonl` scoping and draining (Q5)

Store events **per job in `factory/jobs/<job-id>/events.jsonl`** with a `handled` sequence cursor in `job.json`. `factory/bin/run` drains pending events at run start and supports a `--watch` mode that reacts live to new browser submissions.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A: Per-job `events.jsonl` (cursor in `job.json`); `factory/bin/run` drains on start and supports `--watch`** | good | good | mixed | good |
| B: Per-job `events.jsonl`, drained only on manual `factory/bin/run` or `/factory run` | poor | good | good | good |
| C: Single global `factory/jobs/events.jsonl` across all jobs, drained by `run --watch` | good | mixed | mixed | good |

- **Why A won:** Per-job `events.jsonl` preserves `software-factory`'s invariant that every job's full history lives inside `factory/jobs/<job-id>/`, and `--watch` makes interactive grilling, `explore`, threads, and `needs-human` replies feel live without running a terminal command after every click. Its weakest axis is risk: the `--watch` loop must acquire `factory/jobs/.run.lock` only while actively draining or running a job — never while idle — so manual CLI commands (`job feedback`, `job reject`, etc.) are not blocked.
- **Why B lost:** Requiring a manual terminal command after every browser click breaks the interactive grill loop and defeats the purpose of a live dashboard.
- **Why C lost:** A single global `events.jsonl` complicates per-job cleanup, archival, and cursor tracking, and creates unnecessary contention across concurrent jobs.

### 6. Structured decision cards format (Q6)

Keep existing Markdown agent reports (`intake.md`, `decision.md`, and new `grill.md`) and add a **validated fenced `json` block** (` ```json decisions `) for structured decision cards. `factory/lib/orchestrator.py`'s `validate_report` validates the JSON schema; `factory/bin/job` syncs parsed cards into `factory/jobs/<job-id>/grill.json` and strips the raw JSON block before posting comments to GitHub.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A: Markdown reports + validated fenced `json` block; `job` syncs to `grill.json` and strips JSON for GitHub** | good | good | good | good |
| B: Pure JSON output from `intake`, `approver`, and `grill`; render Markdown/GitHub from templates | good | good | mixed | good |
| C: Pure Markdown parsed heuristically in the dashboard server | mixed | poor | poor | good |

- **Why A won:** It is best or tied on every axis. It preserves `software-factory`'s `## Summary` Markdown convention and existing `validate_report` pipeline, keeps reports directly readable on disk and on GitHub (with raw JSON stripped before posting), and gives the dashboard exact structured options, ratings, attention levels, and recommendations.
- **Why B lost:** Switching agents to pure JSON breaks the uniform Markdown report model used by all other agents and adds a template-rendering layer to maintain for GitHub comments and dashboard report views.
- **Why C lost:** Heuristic Markdown parsing is brittle whenever agents vary formatting, and cannot reliably carry option ratings, multi-select flags, or dependency IDs.

### 7. Visual previews (`visual.html`) generation (Q7)

Generate visual previews **on demand via a Visualize button** in the dashboard (available during `grill`, `spec`, and `needs-human`), drawn asynchronously by a dedicated read-only **`visualizer` agent** (`standard` tier in `factory/config.json`'s `stage_routing`, falling back to `repo` when `job["worktree"]` is not yet created) writing `factory/jobs/<job-id>/visual.html`. Mark the visual `stale: true` when subsequent decisions change what it depicts, and redraw only on **Regenerate** or explicit visual feedback. Render `visual.html` inside `<iframe sandbox="allow-scripts">` (never `allow-same-origin`) and serve it with a strict `Content-Security-Policy` blocking network access so untrusted GitHub issue text cannot script against the dashboard server or read the `--lan` `?t=` token.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A: On-demand Visualize button; async dedicated `visualizer` agent (`standard` tier); stale flag on changes** | mixed | good | good | good |
| B: Auto-generated once after `spec` for every `ui` surface or `high` complexity job, plus on-demand Regenerate | good | good | mixed | poor |
| C: On-demand, drawn inline by `grill` or `spec-writer` during its own turn | mixed | mixed | mixed | mixed |

- **Why A won:** On-demand generation with a dedicated `visualizer` agent avoids burning HTML generation tokens on jobs that do not need a visual, keeps `grill` and `spec-writer` contexts small, and lets the operator keep answering decision cards while the visual draws in the background. Its weakest axis is user experience: the operator must click **Visualize** rather than seeing a preview automatically on UI jobs.
- **Why B lost:** Auto-generating hundreds of lines of HTML on every UI or high-complexity job inflates token cost and latency even when the spec is straightforward.
- **Why C lost:** Drawing HTML inline bloats the interviewer's or spec writer's context window and blocks the browser UI while markup is being written.

### 8. Grill handoff to `spec-writer` and GitHub (Q8)

When the operator finishes a grill (via **Finish grill** or **Skip to spec**), `factory/bin/job` writes a self-contained **`grill-decisions.md`** (containing terms, locked decisions with rating tables, routine choices, and deferred items) into `factory/jobs/<job-id>/`, posts a concise summary comment to the GitHub issue, and advances the job to `spec`. `spec-writer` reads `grill-decisions.md` as binding input alongside `intake.md`.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A: Write `grill-decisions.md`, post GitHub issue summary comment, pass as binding input to `spec-writer`** | good | good | good | mixed |
| B: Have `grill` generate `spec.md` directly and skip `spec-writer` for grilled jobs | good | mixed | mixed | good |
| C: Keep `grill.json` strictly local (no GitHub comment) and have `spec-writer` read `grill.json` | mixed | good | good | mixed |

- **Why A won:** Separating `grill-decisions.md` from `spec.md` preserves `spec-writer`'s focused responsibility of grounding requirements in exact worktree file paths and verifiable acceptance criteria, while posting a summary comment keeps GitHub as the project's audit trail. Its weakest axis is cost: grilled jobs run both `grill` and `spec-writer` rather than collapsing them into one pass.
- **Why B lost:** Asking the interactive `grill` interviewer to also produce repo-grounded `spec.md` acceptance criteria mixes product interviewing with codebase specification and risks missing file-level verification details.
- **Why C lost:** Keeping decisions strictly local breaks GitHub as the audit trail for why a PR was built the way it was.

### 9. Dashboard UI layout (Q10)

Add a **`Grill` column** to the Kanban board in `factory/dashboard.html`. Clicking any job opens an **expanded job workspace** with tabs for **Decisions** (interactive decision cards, `explore` pros/cons tables, per-card threads, and one **Send** button), **Visual** (sandboxed `<iframe sandbox="allow-scripts">` for `visual.html`, Regenerate, and visual feedback thread), and **Reports** (`intake.md`, `grill-decisions.md`, `spec.md`, `build.md`, reviews, and `decision.md`).

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A: Add `Grill` column; clicking a job opens an expanded workspace with Decisions, Visual, and Reports tabs** | good | good | mixed | good |
| B: Keep Kanban board compact and open a separate `/jobs/<id>/grill` page | good | good | good | good |
| C: Render decision cards inline inside Kanban columns | poor | mixed | good | good |

- **Why A won:** Keeping everything inside one cohesive job workspace puts `spec.md`, `decision.md`, review notes, interactive decision cards, and `visual.html` one click apart without juggling browser tabs across concurrent jobs. Its weakest axis is risk: `factory/dashboard.html` grows larger, which should be mitigated by letting the Node dashboard server serve modular static JS/CSS assets under `factory/dashboard/` if the single file becomes unwieldy.
- **Why B lost:** Splitting into a separate route forces switching between tabs to compare review reports and decision cards for the same job.
- **Why C lost:** Kanban columns are too narrow for readable option trade-offs, rating chips, and discussion threads.

### 10. GitHub synchronization and dual-channel conflicts (Q11)

When draining dashboard answer or feedback events on `needs-info` or `needs-human`, `factory/bin/job` **mirrors final committed answers and feedback to the GitHub issue or PR** without the `<!-- factory -->` marker (using a plain operator comment or distinct `<!-- factory-answer -->` marker so `replied_since_question()` treats it as an operator reply and `issue.md` does not label it as `### factory`), updates labels, and advances the job — while keeping exploratory thread replies and `explore` tables local only. If a GitHub reply or manual PR merge already moved the job before the dashboard event is drained, the drainer **skips the stale event and marks it superseded** in `job.json` / `grill.json`.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A: Mirror final answers/feedback to GitHub (not thread/`explore` chatter); mark stale events superseded on conflict** | good | good | good | good |
| B: Keep dashboard answers strictly local until `grill-decisions.md` or PR merge | mixed | mixed | mixed | good |
| C: Mirror every thread message and `explore` table to GitHub comments | poor | good | good | good |

- **Why A won:** It is best on every axis; it costs nothing here. GitHub remains a clean, complete audit log of decisions and feedback without being spammed by exploratory Q&A, and marking superseded events prevents double-transitions when someone acts directly on GitHub.
- **Why B lost:** Leaving `needs-info` answers or `needs-human` feedback off GitHub leaves the issue/PR thread out of sync with why the next build round ran.
- **Why C lost:** Posting every exploratory thread message and pros/cons table clutters GitHub issues and PRs with noise.

## Routine choices

- **Lightweight `explore` and per-card discussion threads (Q9):** Support `explore` (codebase-grounded pros/cons tables) and per-card discussion threads across `grill`, `needs-info`, and `needs-human` cards, handled by one shared read-only `explore` agent role routed to the `fast` tier in `factory/config.json`'s `stage_routing` so operators can interrogate escalated PRs or intake questions without triggering a full rebuild.
- **Dashboard server launch and security (Q12):** Provide a standalone `factory/bin/dashboard` Node launcher supporting `--open`, `--detach`, and opt-in `--lan` with a per-serve `?t=` token, plus a `--dashboard` flag on `factory/bin/run --watch`; bind `127.0.0.1` only by default.

## Verified facts

- `factory/bin/job` is the sole writer of `factory/jobs/<job-id>/job.json`, enforces legal stage moves via `TRANSITIONS`, and owns all GitHub side effects (`<!-- factory -->` comments, labels, merges). Current stages are `intake`, `needs-info`, `spec`, `build`, `gate`, `review`, `approve`, `merging`, `needs-human`, `merged`, and `rejected`, with `WAITING = {"needs-info", "needs-human"}`.
- `factory/bin/run` acquires an exclusive non-blocking flock on `factory/jobs/.run.lock` via `run_lock()` for the duration of a run, and uses `factory/lib/orchestrator.py` (`execute_stage`, `validate_report`) to execute and validate read-only agent reports.
- `factory/config.json` defines provider tiers (`fast`, `standard`, `frontier`), per-stage routing under `stage_routing`, GitHub labels (`factory`, `factory:needs-info`, `factory:needs-human`), and `protected_paths` covering `factory/bin/*`, `factory/lib/*`, `factory/agents/*`, `factory/config.json`, and `factory/checks.sh`. New stages (`grill`, `visualizer`, `explore`) and label (`factory:grill`) fit directly into `stage_routing` and `labels`.
- `factory/agents/intake.md` already outputs `COMPLEXITY: low | medium | high`, `RISK: low | medium | high`, and `SURFACES: ui, security | ui | security | none`, so auto-triggering `grill` requires no new classification fields from `intake`.
- `factory/agents/spec-writer.md` currently forbids asking questions and directs ambiguous calls to `## Assumptions`, which `factory/agents/approver.md` escalates if an assumption is a product or business decision.
- `factory/dashboard.html` is currently a 742-line, zero-build dark-theme SPA displaying a 7-column Kanban board with a job detail drawer.

## Risks

- **`.run.lock` contention in `--watch` mode:** If `factory/bin/run --watch` holds `factory/jobs/.run.lock` continuously while idle, manual CLI commands (`job feedback`, `job reject`, ad-hoc `run`) will fail with "a factory command already holds the run lock". *Mitigation:* Acquire `.run.lock` per drain/job batch and release it while sleeping/watching for `events.jsonl` changes.
- **Dual-runtime contract drift (Python + Node.js):** Because `factory/bin/dashboard` is Node.js while `factory/bin/job`, `factory/bin/run`, and `factory/lib/*` are Python 3, schema changes to `job.json`, `grill.json`, or `events.jsonl` must stay synchronized across both. *Mitigation:* Define one shared JSON schema (or contract tests in `tests/`) validating that Node-written `events.jsonl` lines parse cleanly in Python and Python-written `grill.json` / `job.json` render cleanly in the dashboard.
- **Protected paths during self-hosting:** `factory/config.json` lists `factory/bin/*`, `factory/lib/*`, `factory/agents/*`, and `factory/config.json` under `protected_paths`, so the factory cannot self-merge changes to these files through its own gate — they must be developed and merged directly by a human/agent outside the factory gate.
- **Agent JSON block formatting errors:** Adding a fenced `json` block to `intake.md`, `decision.md`, and `grill.md` introduces a failure mode where an agent emits malformed JSON or mismatched option letters. *Mitigation:* Validate the JSON block strictly in `factory/lib/orchestrator.py` (`validate_report`) with clear retry feedback, and fall back gracefully in the dashboard if a legacy job has no `grill.json`.
- **Concurrent visual draws:** Clicking **Visualize** or sending visual feedback while a `visualizer` run is already in flight could race on `visual.html`. *Mitigation:* Mirror `grill-with-ui`'s single-flight rule: track `visual.drawing` in `grill.json`, queue incoming visual feedback in `visual.queued`, and bump `visual.version` only after verifying `visual.html` was atomically replaced.
- **Prompt injection via `visual.html`:** Because `visual.html` is generated from untrusted GitHub issue text, serving it unsandboxed on the dashboard server's origin would let malicious JS post fake actions to `events.jsonl` or steal the `--lan` `?t=` token. *Mitigation:* Always render `visual.html` inside `<iframe sandbox="allow-scripts">` (never `allow-same-origin`) with a strict `Content-Security-Policy` blocking network requests.

## Deferred

None — every branch of the design was settled during the interview.

## Open threads

None.
