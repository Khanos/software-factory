# Runtime Multi-Provider Model Routing — Design

This design refactors the Software Factory into a single Python orchestrator (`factory/bin/run`, with `factory/bin/codex-run` kept as a deprecated shim) that probes available providers and models at runtime, routes every pipeline stage to the best `(provider, model, effort)` execution target via capability-tier indirection, and executes provider-agnostic role prompts from `factory/agents/*.md`. It supports Claude CLI, Codex CLI, Gemini CLI, and OpenAI-compatible HTTP endpoints (delegated through an agentic CLI harness such as `codex exec` with custom `base_url`/`model_provider`), uses `COMPLEXITY` alongside `RISK` and `SURFACES` to separate implementation difficulty from blast radius, recovers from provider/infrastructure failures with error-classified fallback, run-scoped circuit breakers, and worktree resets, and logs every routing decision, fallback hop, error, and usage record to `factory/jobs/<id>/routing.jsonl` with summary visibility in `job.json`, `factory/bin/job summary`, and `factory/dashboard.html`.

## Terms

- **Execution target**: A `(provider, model, effort)` tuple selected by the router for a single stage invocation. *Avoid: model string, backend.*
- **Provider adapter**: A thin runtime wrapper that translates a provider-agnostic role prompt and execution target into a specific provider's CLI or API call and normalizes its report and token usage. *Avoid: driver, harness.*
- **Capability tier**: A named model class (such as `fast`, `standard`, or `frontier`) that decouples stage routing rules from specific provider model IDs. *Avoid: model group, pool.*

## Why

Refactor the orchestrator so it checks available providers/models at runtime and picks the best `(provider, model, effort)` per stage based on task complexity, cost/speed efficiency, and fallback rules—keeping agent prompts provider-agnostic and logging routing choices.

## Locked decisions

### 1. Single Python orchestrator with provider adapters

**Decision:** Replace `factory/bin/codex-run` with a single Python orchestrator (`factory/bin/run`) that dispatches every pipeline stage through provider adapters; both `.claude/skills/factory/SKILL.md` and `.agents/skills/factory/SKILL.md` become thin wrappers calling it.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A. Single Python orchestrator with provider adapters; skills become thin wrappers** | good | good | mixed | good |
| B. Keep two orchestrators: multi-provider Python runner + Claude-only skill orchestrator | mixed | mixed | mixed | good |
| C. Single Python orchestrator calling provider HTTP APIs directly with its own tool loop | mixed | poor | poor | poor |

One Python orchestrator enables true cross-provider routing inside a single job (for example, Claude for intake, Codex for build, Gemini for review), eliminates drift and the `claim-claude`/`release-claude` lock protocol between two orchestration paths, and enforces deterministic report validation, atomic checkpoints, and git/PR publishing uniformly across providers. Its weakest axis is risk (could break / maintenance burden): wrapping provider CLIs requires maintaining per-provider flag mappings and output parsers as upstream CLIs evolve, and gives up Claude Code's native `SendMessage` session resume and `SubagentStop` hook (`factory/bin/gate --hook`).

- **Rejected B (Keep two orchestrators):** A job orchestrated by `.claude/skills/factory/SKILL.md` cannot dispatch stages to Codex or Gemini, and every pipeline change, routing log schema, fallback rule, and cost calculation would have to be maintained twice.
- **Rejected C (Direct HTTP APIs with custom tool loop):** Forces re-implementing a full coding-agent tool loop, worktree sandboxing, and context compaction from scratch, requires paid API keys instead of reusing CLI subscription plans, and breaks the repo's small-codebase design goal.

### 2. Initial v1 provider adapter set

**Decision:** Ship v1 with all four provider adapters: **A** Claude CLI (`claude -p`), **B** Codex CLI (`codex exec`), **C** Gemini CLI (`gemini`), and **D** OpenAI-compatible HTTP endpoint (OpenRouter, LiteLLM, or local Ollama).

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A. Claude CLI (`claude -p`) for Anthropic models** | good | good | good | good |
| **B. Codex CLI (`codex exec`) for OpenAI models** | good | good | good | good |
| **C. Gemini CLI (`gemini`) for Google Gemini models** | good | mixed | mixed | good |
| **D. OpenAI-compatible HTTP endpoint (OpenRouter, LiteLLM, or local Ollama)** | mixed | poor | mixed | good |

Supporting all four adapters lets operators mix major coding-agent CLIs alongside OpenRouter, LiteLLM, or self-hosted Ollama models from day one. The weakest axes are technical correctness and risk on Gemini CLI and OpenAI-compatible endpoints (could break): Gemini CLI's headless JSON output and effort flags are newer and need strict output validation, and OpenAI-compatible endpoints lack a native tool loop—addressed in Decision 8 by delegating them through an agentic CLI harness.

- **No options rejected:** All four adapters were selected.

### 3. Tiered runtime availability probing

**Decision:** Perform a tiered probe at startup: check CLI binary on `PATH` and local auth presence, query each provider's live model list where supported (with a short timeout and TTL cache), and degrade gracefully to the configured model catalog in `factory/config.json` when live model listing is unsupported.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A. Tiered probe (local binary/auth + live model list with timeout/TTL cache + catalog fallback)** | good | good | mixed | good |
| B. Local check only (binary on `PATH` + auth/env + static catalog in `config.json`) | good | mixed | mixed | good |
| C. Live smoke test (tiny prompt to every candidate model at startup) | poor | good | mixed | poor |

A tiered probe catches missing binaries, logged-out sessions, and unavailable or deprecated models early without paying startup latency or token cost for smoke-test prompts. Its weakest axis is risk (could break): provider CLI discovery flags and auth-status subcommands can shift across CLI versions or subscription auth modes, so each adapter must degrade cleanly to local checks plus the configured catalog rather than aborting a run.

- **Rejected B (Local check only):** Cannot detect deprecated, restricted, or unserved models (especially on local Ollama or OpenRouter/LiteLLM) until a stage actually fails at execution time.
- **Rejected C (Live smoke test):** Adds noticeable startup latency and burns tokens/rate-limit quota on every candidate model before a single job starts.

### 4. Capability-tier indirection for stage routing

**Decision:** Route stages through capability-tier indirection: each `(stage, complexity/risk)` rule maps to a `(tier, effort)` pair (using tiers such as `fast`, `standard`, `frontier`), and a separate `tiers` table maps each tier to an ordered preference list of `(provider, model)` candidates filtered by runtime availability, with optional per-stage overrides.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A. Capability-tier indirection (`(stage, complexity)` → `(tier, effort)` → ordered `(provider, model)` list)** | good | good | good | good |
| B. Direct per-stage fallback lists (every `(stage, complexity)` cell lists `(provider, model, effort)` tuples) | mixed | good | good | good |
| C. Weighted numeric scoring (score catalog models by capability, cost, and speed per stage) | mixed | mixed | mixed | good |

Capability-tier indirection is best or tied on every axis; it costs nothing here. It separates what a stage needs (a capability tier and effort level) from which provider models currently fill that tier, so adding, reordering, or deprecating a model is a single edit in `factory/config.json` while keeping routing 100% deterministic and auditable.

- **Rejected B (Direct per-stage fallback lists):** Repetitive to maintain across 8 roles × 3 complexity levels whenever a model is added or retired.
- **Rejected C (Weighted numeric scoring):** Arbitrary numeric weights are brittle to calibrate, hard to debug when one model beats another by a tiny margin, and prone to surprising routing flips on minor config edits.

### 5. Error-classified mid-stage fallback with run-scoped circuit breaker

**Decision:** Classify mid-stage failures: fall back to the next available execution target only on provider or infrastructure errors (HTTP 429/rate limit, quota exhaustion, auth failure, network/service outage, timeout, CLI crash) and open a run-scoped circuit breaker marking that `(provider, model)` unhealthy for the rest of the run; fail fast on task, spec, or report-validation errors.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A. Error-classified fallback + run-scoped circuit breaker; fail fast on task/validation errors** | good | good | mixed | good |
| B. Fallback on any non-zero exit or invalid report | good | poor | mixed | poor |
| C. Pre-flight fallback only; never retry mid-stage on another model | poor | good | good | good |

Classifying provider failures separately from task failures lets unattended queue drains survive rate limits and outages without burning fallback tokens on bad specs or broken tests, and the circuit breaker prevents subsequent stages from repeatedly hitting a rate-limited or broken target. Its weakest axis is risk (could break): CLI error messages vary across provider versions, so a misclassified error string could occasionally trigger an unwanted fallback or skip one. Every classified error, raw stderr snippet, and fallback action is logged to `routing.jsonl` and surfaced in `factory/dashboard.html`.

- **Rejected B (Fallback on any failure):** Masks prompt/spec bugs by cascading through expensive fallback models on non-infra failures and wastes tokens.
- **Rejected C (Pre-flight fallback only):** A single transient 429 or provider outage aborts an unattended run even when healthy fallback providers are available.

### 6. Canonical provider-agnostic prompts in `factory/agents/*.md`

**Decision:** Move all eight canonical role prompts from `.claude/agents/*.md` to `factory/agents/*.md` with minimal provider-agnostic YAML frontmatter (`name`, `description`, `access: read-only | workspace-write`) and clean Markdown bodies describing capabilities and required outcomes rather than Claude-specific tool names (`Read`, `Grep`, `SendMessage`) or git/PR publishing; remove `.claude/agents/*.md`.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A. Move to `factory/agents/*.md` with provider-agnostic frontmatter and bodies; remove `.claude/agents/*.md`** | good | good | good | good |
| B. Move to `factory/agents/*.md`, keep generated/symlinked copies in `.claude/agents/*.md` | good | mixed | mixed | good |
| C. Keep `.claude/agents/*.md` and continue stripping frontmatter + prepending override preamble | poor | poor | mixed | good |

Moving canonical prompts to `factory/agents/*.md` and removing `.claude/agents/*.md` is best or tied on every axis; it costs nothing here. It gives the factory one source of truth, removes misleading `model:` and `tools:` frontmatter that the orchestrator ignores, and eliminates prompt-override hacks that confuse non-Claude providers.

- **Rejected B (Keep `.claude/agents/*.md` copies/symlinks):** Creates duplicate/generated files that can drift and causes Claude Code to load stale native agent definitions.
- **Rejected C (Keep `.claude/agents/*.md` with runtime override preamble):** Retains misleading Claude-specific frontmatter and forces every non-Claude model to reconcile conflicting prompt instructions.

### 7. Append-only `routing.jsonl` plus compact `job.json` summary

**Decision:** Append one structured JSON line per dispatch attempt to `factory/jobs/<id>/routing.jsonl` (recording timestamp, stage, round, complexity/risk, probe snapshot, candidate chain, chosen `(provider, model, effort)`, `effort_applied`, error classification and raw detail on failure, fallback/circuit-breaker action, duration, token usage, and estimated cost), store a compact active/completed stage-target summary in `job.json`, emit a one-line stdout log per dispatch, and replace `codex-usage/` and `~/.claude/projects/...` transcript scraping.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A. Append-only `routing.jsonl` + compact stage summary in `job.json` + stdout line; replace `codex-usage/`** | good | good | good | good |
| B. Embed the full array of routing attempts and usage directly in `job.json` | good | mixed | mixed | good |
| C. Append Markdown to `routing.md` and keep usage in separate JSON files | mixed | mixed | good | good |

`routing.jsonl` plus a compact summary in `job.json` is best or tied on every axis; it costs nothing here. It captures every attempt atomically even if a run crashes mid-stage, unifies routing logs and token/cost accounting into one provider-agnostic ledger, and keeps `job.json` small for `factory/bin/job summary` and `factory/dashboard.html`.

- **Rejected B (Full history inside `job.json`):** Bloats `job.json` across retries and rounds, couples every routing attempt to `factory/bin/job` locking, and risks losing in-flight attempt records on crash.
- **Rejected C (Markdown log + separate usage JSON):** Splits routing decisions from usage/cost data and makes dashboard and CLI aggregation awkward.

### 8. OpenAI-compatible HTTP endpoints via agentic CLI harness

**Decision:** Route OpenAI-compatible HTTP endpoints (OpenRouter, LiteLLM, local Ollama) through an agentic CLI harness (specifically `codex exec` configured with a custom `base_url` / `model_provider`) so they receive full repo tools and sandboxing without building a custom Python tool loop.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A. Route OpenAI-compatible endpoints through `codex exec` with custom `base_url` / `model_provider`** | good | good | mixed | good |
| B. Direct HTTP calls only, restricted to stages with bounded inline context (`reviewer-code`, `approver`) | mixed | good | good | good |
| C. Build a minimal Python function-calling tool loop for direct HTTP endpoints | good | mixed | poor | mixed |

Delegating OpenAI-compatible endpoints to `codex exec` with a custom `model_provider`/`base_url` lets OpenRouter, LiteLLM, and Ollama run every stage—including `intake`, `spec-writer`, and `builder`—while reusing battle-tested sandboxing and tool execution. Its weakest axis is risk (could break): custom-provider config flags and tool-calling reliability depend on the backing CLI version and the target model's function-calling support.

- **Rejected B (Direct HTTP for read-only/inline stages only):** Excludes `builder`, `intake`, `spec-writer`, and browser reviewers, and fails on large diffs that exceed inline context budgets.
- **Rejected C (Custom Python tool loop):** High maintenance and security surface area (sandbox escapes, edit corruption, infinite loops) and higher token cost without CLI prompt-caching optimizations.

### 9. Separate `COMPLEXITY` from `RISK` in `intake.md`

**Decision:** Add a dedicated `COMPLEXITY: low | medium | high` header line to `intake.md` alongside `RISK` and `SURFACES`. `COMPLEXITY` drives `spec-writer` and `builder` tier/effort; `RISK` and `SURFACES` drive `reviewers` and `approver`; `intake` itself runs on its own configured default `(tier, effort)`. When resuming older jobs whose `intake.md` predates `COMPLEXITY`, fall back to `RISK`.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A. Reuse `RISK` + `SURFACES` as the sole routing signal** | good | mixed | good | good |
| **B. Add `COMPLEXITY: low \| medium \| high` to `intake.md` alongside `RISK`** | good | good | mixed | good |
| C. Compute complexity heuristically in Python from issue/diff size | good | poor | mixed | good |

Separating `COMPLEXITY` from `RISK` lets the factory route a 1-line auth fix (low complexity, high risk) to a fast builder paired with a frontier security reviewer, and a 12-file UI feature (high complexity, low risk) to a frontier builder paired with a fast code reviewer—directly improving cost/speed efficiency. Its weakest axis is risk (could break): adding a required header line to `intake.md` and `validate_report` requires backward-compatible fallback to `RISK` when syncing or resuming pre-existing jobs.

- **Rejected A (Reuse `RISK` alone):** Conflates blast radius with implementation difficulty, over-provisioning simple high-risk changes and under-provisioning complex low-risk features.
- **Rejected C (Heuristic size metrics):** Issue length and file counts are noisy proxies for algorithmic or architectural complexity.

### 10. Orchestrator-owned report writes

**Decision:** Every role prompt instructs the agent to output its complete Markdown report directly (parsed via structured JSON schema where supported, with raw stdout extraction as fallback), and the orchestrator validates the report and atomically writes `intake.md`, `spec.md`, `build.md`, `round-<N>/review-<r>.md`, and `decision.md`.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A. Orchestrator-owned report writes (agent returns Markdown report; orchestrator validates and writes atomically)** | good | good | good | good |
| B. Agent-owned report writes (grant read-only stages write access to `factory/jobs/<id>/`) | good | mixed | mixed | good |

Orchestrator-owned report writes are best or tied on every axis; it costs nothing here. Read-only stages (`intake`, `spec-writer`, `reviewers`, `approver`) keep strict read-only sandboxing across every provider, malformed reports never overwrite valid files on disk, and atomic checkpointing works identically across all four adapters.

- **Rejected B (Agent-owned report writes):** Breaks strict `--sandbox read-only` in Codex and equivalent read-only modes in Claude/Gemini, and risks partial or stray writes inside the job folder.

### 11. Reset builder worktree before mid-stage fallback

**Decision:** Before every `builder` attempt, record the worktree's current `HEAD`; if a provider/infrastructure error triggers mid-stage fallback, run `git reset --hard <pre-head>` and `git clean -fd` in `.worktrees/<job-id>` before invoking the fallback execution target.

| Option | User experience | Technical correctness | Risk | Cost |
|---|---|---|---|---|
| **A. Snapshot `HEAD` and reset/clean worktree (`git reset --hard` + `git clean -fd`) before fallback** | good | good | good | mixed |
| B. Preserve partial edits and tell the fallback builder to inspect `git status` and continue | mixed | mixed | poor | good |

Resetting the worktree guarantees the fallback builder starts from a clean, deterministic commit rather than half-written files or broken edits left by a crashed provider. Its weakest axis is cost: if a provider rate-limits near the end of a build, the fallback target redoes that round's implementation from scratch.

- **Rejected B (Preserve partial edits):** Risks inheriting corrupted, half-edited, or syntactically broken files that confuse the fallback model and pollute the diff.

## Routine choices

- **Effort normalization (Q9 → A):** Use a canonical 3-level effort scale (`low`, `medium`, `high`) in routing rules; each provider adapter maps it to its native flag (or omits it and logs `effort_applied: unsupported` when a model has no effort knob).
- **Efficiency profiles & retry escalation (Q11 → A):** Support `--profile balanced|fast|quality` (default `balanced`) to shift stage tier/effort at runtime, plus automatic one-step effort (then tier) escalation for `builder` on round 2+ after a gate or review failure.
- **Dashboard & CLI visibility (Q13 → A):** Update `factory/dashboard.html` (showing `(provider, model, effort)` badges on job cards and a Routing & Fallbacks timeline with error details from `routing.jsonl` inside the job drawer) and `factory/bin/job summary` (showing provider/cost totals) in this refactor.
- **CLI entrypoint & merge default (Q15 → A):** Rename the unified orchestrator to `factory/bin/run` (keeping `factory/bin/codex-run` as a thin deprecated shim) and default to manual merge (`--auto-merge` opt-in).

## Verified facts

- The repo currently has two separate orchestrators: `factory/bin/codex-run` (394-line Python script invoking `codex exec` with `--output-schema`, writing usage to `factory/jobs/<id>/codex-usage/<uuid>.json`) and `.claude/skills/factory/SKILL.md` (Claude Code session spawning native subagents via `.claude/agents/*.md`, coordinating with `codex-run` via `claim-claude` / `release-claude` under `factory/jobs/.run.lock`).
- `factory/config.json` currently configures `routing` (`low`/`medium`/`high` → `code` reviewer model alias), `surface_reviewers` (`ui`, `security`), `codex` (`concurrency`, `model`, `models`, `prices_usd_per_mtok`), `protected_paths`, `ports`, and `prices_usd_per_mtok` (Claude models).
- `factory/bin/route` reads `intake.risk` and `intake.surfaces` from `job.json`, resolves reviewers from `config.json`, and writes `job["agents"]` via `factory/bin/job agents`.
- `factory/bin/job` is the sole writer of `factory/jobs/<id>/job.json`; its `sync()` currently computes `cost_usd` by scraping `~/.claude/projects/<project>/*/subagents/agent-*.jsonl` and `factory/jobs/<id>/codex-usage/*.json`.
- All eight role prompts currently live in `.claude/agents/*.md` (`intake`, `spec-writer`, `builder`, `reviewer-code`, `reviewer-security`, `reviewer-ui`, `reviewer-ux`, `approver`) with Claude-specific YAML frontmatter (`tools`, `model`, and `hooks.Stop` on `builder.md` calling `factory/bin/gate --hook`).
- `factory/dashboard.html` is a standalone browser UI reading `factory/jobs/<id>/job.json` and files in each job folder.
- `factory/config.json` `protected_paths` currently protects `factory/checks.sh`, `factory/config.json`, `factory/bin/*`, `.agents/skills/factory/*`, and `.claude/skills/factory/*`; after moving prompts to `factory/agents/*`, `protected_paths` should include `factory/agents/*`.

## Risks

- **Upstream CLI flag and output drift:** `claude`, `codex`, and `gemini` CLIs change headless flags, JSON event schemas, and effort knobs across releases. Mitigate by isolating CLI invocation, error classification, and usage parsing inside small per-provider adapter modules with fixture-based unit tests and strict report validation.
- **OpenAI-compatible tool-calling variability:** Delegating OpenRouter, LiteLLM, or local Ollama models through `codex exec` relies on the target model supporting reliable function calling. Mitigate by marking weaker/local models in lower tiers (`fast`) or read-only stages if needed, and relying on strict report validation and `factory/bin/gate`.
- **Error misclassification during mid-stage fallback:** Regex/exit-code classification of provider errors (429, auth, timeout) vs task errors can drift. Mitigate by logging raw stderr snippets and `error_class` to `routing.jsonl` and displaying them in `factory/dashboard.html` so misclassifications are immediately visible.
- **Loss of Claude-native `SendMessage` builder continuity:** Multi-round builds under the unified Python orchestrator start fresh builder invocations per round (just as `codex-run` already does), relying on `build.md`, `round-<N-1>/checks.md`, `review-*.md`, and `feedback-*.md` for context.
- **Backward compatibility with in-flight jobs:** Existing jobs in `factory/jobs/` may lack `COMPLEXITY` in `intake.md` or have legacy `codex-usage/` files. Mitigate by falling back to `intake.risk` when `COMPLEXITY` is absent and keeping legacy `codex-usage/` cost reading in `factory/bin/job` during transition.

## Deferred

None. All design branches were resolved during the interview.

## Open threads

None. The thread on Q5 (visualizing fallback and provider errors) was resolved by Decisions 7 and 13 (`routing.jsonl` error logging + `factory/dashboard.html` Routing & Fallbacks timeline).
