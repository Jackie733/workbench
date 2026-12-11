**English** | [简体中文](README.zh-CN.md)

# Workbench — Local-First Agentic Development Environment (v7.0)

A single-machine, resident, agent-agnostic **Conversational Async Worktree Control Plane (ADE)** for coordinating multiple local Git repositories and multiple Coding Agent CLIs (`codex`, `qodercn`, `opencode`, `agy`, `omp`) from one clean three-column web workspace.

Instead of juggling terminal windows or heavy ticket state machines, every **Task** owns one isolated **Git Worktree**, one unified **conversation stream**, optional `plan.md`, transparent Checks signals, heterogeneous review cards, and one-click local merge or GitHub/Gitee PR delivery.

Repository: [Jackie733/workbench](https://github.com/Jackie733/workbench)

---

## Core Capabilities (v7.0)

1. **Conversational L1 Control Plane (Zero-Form Task Orchestration)**
   - One-click `+` spawns a Task with a dedicated Git Worktree (`task/<id>`), supporting `.worktreeinclude`, `copyFiles`, and `setupScript`.
   - Stay in `Auto` mode for natural discussion-to-coding flow, or switch to `Plan` (`/plan` or `Shift+Tab`) to research and author `plan.md` in a read-only workspace.
   - Unified cross-engine slash commands (`/plan`, `/review`, `/check`, `/compact`) plus automatic repo/user `SKILL.md` discovery, live `@file` search, large-paste attachment offloading (>32 KB), persistent **Queue**, and real-time **Steer** (`Cmd/Ctrl+Enter`).

2. **Multi-CLI Dispatch & Cross-Harness Continuity**
   - Automatically discovers local `codex`, `qodercn`, `opencode`, `agy`, and `omp` CLIs and catalogs, with global model visibility controls and per-project remembered model selection.
   - **Quota-Pool Concurrency Awareness**: Composer surfaces live concurrent run counts per subscription pool so you can spread parallel tasks across providers and avoid rate-limit contention.
   - **WB-26 Seamless Handoff**: reuses native CLI sessions on same-harness turns and synthesizes a bounded `handoff.md` when switching harnesses or recovering from failures.

3. **Safe 4-Level Worktree Lifecycle & Conflict Radar**
   - **Instant cleanup on delivery** (with automatic fast-forward of clean sibling worktrees), **clean/dirty close protection**, **idle zero-change auto-recycle** (default 24h) with transparent remount on next message, and **WIP checkpoints + one-click rollback**.
   - **Multi-Worktree Conflict Radar**: detects overlapping modified files across concurrent open tasks and surfaces gentle warnings in both the sidebar and Diff panel before merge collisions happen.

4. **Layered Transparent Checks & Global Check Queue**
   - Checks and heterogeneous reviews surface objective green/red/stale/skipped signals without blocking developer merge sovereignty.
   - Supports **L1 fast auto-checks** (`runOnAutoCheck: true`) vs. **L2 heavy delivery checks** (`runOnAutoCheck: false`), optional glob **`matchPaths`** (skip UI/browser suites automatically when untouched), and a **Hub-wide Check concurrency queue** (default `WORKBENCH_CHECK_CONCURRENCY=1`) to prevent parallel worktrees from thrashing CPU/Chromium.
   - Bounded **Auto-Heal** (up to 2 rounds, fresh session on round 2) plus **on-demand Sandbox Preview** with dynamic port allocation and idle reaping.

5. **Low-Friction Code Review & Delivery**
   - **Inline Diff Line Comments**: click any line in the Diff viewer to add review notes across files, then insert them into Composer or dispatch a structured **one-click fix** directly to the coding agent.
   - **Heterogeneous Code Review**: trigger an independent reviewer model (`/review` or right panel); structured findings appear inline in the conversation stream with one-click fix actions.
   - **One-Click Delivery**: Squash merge to main, create/sync GitHub or Gitee PRs, sync latest main, or rollback to any WIP checkpoint.

6. **Anywhere ADE: Resident Hub, LAN Auth & Precision Notifications**
   - Runs as a resident user service (`wb start` / `wb open`, default `127.0.0.1:4318`) with optional password-protected LAN access (`wb service install --host 0.0.0.0` + `wb service password`).
   - **Precision Human-Attention Notifications**: background browser desktop notifications + outgoing **Webhooks** (Feishu / DingTalk / WeCom / Slack / Discord / generic JSON) with clickable deep links (`/?project=...&task=...`), firing only when human action is needed (elicitation prompts, exhausted auto-heal/failures, review `block` findings, or checks-green ready to deliver).

---

## Quick Start

### 1. User-Level Service Deployment (Recommended)

Requires Git and a current stable Bun from a fixed source checkout:

```sh
bun run deploy --port 4318
wb service status
# Initialize local Git repositories as needed
wb --root /absolute/path/to/project init
bun run deploy:check --url http://127.0.0.1:4318 --root /absolute/path/to/project
wb open
```

macOS uses a LaunchAgent; Linux/WSL2 uses a systemd user service. By default the Hub binds to `127.0.0.1` only and reuses your local CLI credentials without modifying login state.

To access the Hub from other devices on your LAN or Tailnet:

```sh
wb service install --port 4318 --host 0.0.0.0
wb service password
```

Non-loopback clients must authenticate with that password (stored as a scrypt hash in `~/.workbench-hub/auth.json` with mode `0600`).

### 2. Local Foreground Development

```sh
bun install
WORKBENCH_DEV_WEB=1 bun run serve --hub --host 127.0.0.1 --port 4318 --root "$PWD"
```

Do not start a foreground Hub alongside a managed service Hub for the same installation.

### 3. Typecheck & Tests

```sh
bun run typecheck          # strict tsc --noEmit
bun run test:fast          # isolated non-browser test suite
bun run test:browser:smoke # fast Chromium bundle & shell smoke test
bun run test:browser       # parallel Chromium browser E2E suites
bun run test               # full isolated regression
```

---

## Architecture & Documentation

| Document | Purpose |
| :--- | :--- |
| [简体中文 README](README.zh-CN.md) | Chinese overview and quick start |
| [docs/DESIGN.md](docs/DESIGN.md) | Authoritative v7 architecture, UI layout, and design principles |
| [docs/FLOW.md](docs/FLOW.md) | L1 execution loop, Check layering/queue, and 4-level Worktree lifecycle |
| [docs/DOMAIN_CONTRACT.md](docs/DOMAIN_CONTRACT.md) | Schema v7 disk layout, invariants, and storage contracts |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | macOS/Linux/WSL2 user services, LAN auth, upgrades, and recovery |
| [docs/APPROVAL_BROKER.md](docs/APPROVAL_BROKER.md) | Tool-layer permission boundary for Plan/Review read-only safety |

---

## Runtime & Security Boundaries

- **Local-first storage**: project state lives in `<repo>/.workbench/` (ignored locally via `.git/info/exclude` by default); cross-project registry, worktrees, uploads, and telemetry live in `~/.workbench-hub/`.
- **Process group isolation**: every external CLI child process runs in its own process group (`-pgid`) for clean cancellation without orphan processes.
- **Git safety guardrails**: never overwrites a dirty main checkout during merge, aborts cleanly on merge conflicts, refuses path traversal or escaping symlinks, and never deletes dirty worktrees without explicit confirmation.
