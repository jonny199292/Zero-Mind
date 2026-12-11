# Zero-Mind

**Local-first shared memory and error-learning engine for AI agents.** Captures command failures, verifies fixes, routes context across models (Claude, Gemini, OpenAI, Ollama, LM Studio) over MCP, and enables optional zero-leak community knowledge sharing.

[![License: AGPL v3](https://img.shields.io/badge/License-AGPLv3-blue.svg)](LICENSE)
[![Security Policy](https://img.shields.io/badge/Security-Policy-green.svg)](SECURITY.md)
[![Contributions](https://img.shields.io/badge/Contributions-Opt--In-orange.svg)](CONTRIBUTING.md)

---

## Why Zero-Mind?

Most AI coding workflows suffer from three recurring problems:
1. **Repeated Mistakes:** Every session or model starts cold and spends tokens rediscovering fixes to the exact same build, SDK, or shell errors.
2. **Model Silos & Vendor Lock-In:** Switching between Claude Code, OpenAI, Gemini, or local models (Ollama / LM Studio) loses context, architectural decisions, and active project state.
3. **Hidden Telemetry:** Modern interfaces hide real execution metrics—Time to First Token (TTFT), input/output/context token splits, tool call counts, and failure rates.

**Zero-Mind** acts as a local-first central nervous system and persistent archive across all your models—keeping your data on your disk by default, with full execution observability and no mandatory cloud dependency.

---

## Core Architecture

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                           AI Clients & Agents                           │
│   Claude Code (MCP)  │  Cursor / VS Code  │  Ollama / LM Studio / APIs   │
└───────────┬─────────────────────┬───────────────────────┬───────────────┘
            │ MCP                 │ MCP                   │ OpenAI API
            ▼                     ▼                       ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                    Zero-Mind Core & Local Gateway                       │
│                        (127.0.0.1:7718 / loopback)                      │
├──────────────────────┬───────────────────────┬──────────────────────────┤
│   Issues Database    │      Shared Mind      │    Inter-Model Relay     │
│     (issues.db)      │    (mind_context)     │  & Milestone Orchestrator│
│ • Error signatures   │ • Weighted ranking    │ • Timestamped handoffs   │
│ • Verified fixes     │ • ~1,500 tok budget   │ • Cross-model review     │
│ • Auto down-ranking  │ • Live weight tuning  │ • Evidence-gated steps   │
└───────────┬──────────┴───────────┬───────────┴──────────────┬───────────┘
            │                      │                          │
            ▼                      ▼                          ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                Durable Local Storage & Telemetry                        │
│   SQLite (WAL)  │  Rust Cold Cache (Power-Fail Safe)  │  Debug Metrics  │
└─────────────────────────────────────────────────────────────────────────┘

P2P & Community Master-Mind (PoC)
Instead of locking collective debugging knowledge inside proprietary corporate silos, Zero-Mind explores a decentralized, community-first knowledge network inspired by P2P consensus and reciprocal sharing:

API-Key-Gated Community Access: Community nodes connect using an issued Community API Key (zm_live_...). Every lookup and contribution is logged with caller identity (key_id), requested error signature hash, and timestamp (who asked for what and when) to enforce fair rate limits, audit usage, and prevent bulk scraping.

Proof-of-Verification Consensus: Proposed fixes enter a pending pool and only reach global VERIFIED status after independent nodes reproduce the fix and confirm passing execution—preventing single-source poisoning.

Immutable Hash-Linked Entries: Approved error signatures and remediation steps are hashed (SHA-256) into an append-only ledger so cached snapshots cannot be silently tampered with.

Reciprocal Priority (Tit-for-Tat): Nodes that contribute verified, scrubbed fixes earn higher lookup quotas and peer priority; pure leeching or scraping behavior is throttled automatically.

Key Features
1. Auto-Learned Issues & Verified Fixes (issues.db)
Automatic Failure Capture: Hooks into tool failures (e.g., PostToolUseFailure), session transcripts, and adapter runs.

Signature Normalization: Strips variable paths, line numbers, timestamps, and hex IDs into reusable signatures (>= 0.8 similarity grouping).

Fix Verification & Ranking: Tracks what edits or commands resolved an error. Fixes confirmed across multiple runs (or manually verified) are promoted to reusable skills and served immediately on the next matching failure. Failed suggestions are automatically down-ranked.

2. Shared Mind (mind_context)
Universal Context Pack: Delivers a compact, budget-controlled context pack (~1,500 tokens by default) to any connected model or MCP client.

Deterministic Weighted Ranking: Ranks entries transparently without neural network training using:

Lexical Match: Rare terms and exact phrase boosts;

Reliability: (worked + 1) / (worked + failed + 2);

Recency: Exponential time decay exp(-days / 30);

Context & Pin Boost: Project/tool affinity and explicit decision boosts (tunable live without restarts).

3. Unified Local Gateway (127.0.0.1:7718)
Exposes a local OpenAI-compatible API (/v1/models, /v1/chat/completions) and MCP server.

Routes requests by prefix (claude:, ollama:, lmstudio:, openai:, gemini:) while automatically injecting mind_context.

Locked strictly to loopback by default; keys never touch logs or databases.

4. Full Execution Telemetry & Debug Observability
Tracks TTFT (Time to First Token), model active time vs. tool execution time, input / output / injected mind tokens, tool call breakdowns, and median RTT gains (first-time fix vs. served fix).

5. Roadmap (In Progress)
Inter-Model Relay: Structured handoff notes (from, to, timestamp, refs) so models pass warnings and progress to each other without losing state.

Deterministic Orchestrator (0.8): Job templates with milestone gates and cross-model evidence-based review.

Rust Cold Cache: std-only append-only storage helper with checksums and atomic commits for crash and power-fail resilience.

Quick Start
1. Start the Local Gateway
Bash
aihub gateway
Verify configured providers (claude:, ollama:, lmstudio:, openai:, gemini:):

Bash
aihub gateway --check
2. Connect an MCP Client
Generate the MCP configuration snippet for your client (Claude Code, Cursor, VS Code, Codex):

Bash
aihub mcp snippet claude
3. Manage Issues & Shared Mind
Bash
# List tracked issues and their best verified fixes
aihub issues

# Look up a known fix for an error string
aihub issues lookup "Cannot find module 'cfg.json'"

# Manually record and verify a fix
aihub fix "Run build clean script before bundling" --issue <issue_id>

# Compare time-to-fix before and after Zero-Mind
aihub issues stats

# Tune ranking weights live without restarting
aihub call mind.weights '{"set":{"pin":0.1}}'
Privacy, Opt-In Sharing & Security ("In or Out")
100% Local by Default: Community knowledge sharing is disabled out of the box (community_sync: false). You are never required to share logs, error signatures, or fixes.

Zero-Leak Scrubber: When you explicitly opt in to share verified fixes with the community commons, entries pass through a local sanitization pipeline that strips home directories, usernames, IPs, and secret patterns before upload.

Advisory Execution: Retrieved fixes are treated as reference data and are never auto-executed without approval.

For full details, please review:

Security Policy (SECURITY.md)

Contributing Guidelines (CONTRIBUTING.md)

Terms of Use & Data Disclaimer (TERMS.md)

License
This project is licensed under the GNU Affero General Public License v3.0 (AGPL-3.0) — see the LICENSE file for details. Modifications distributed or run as a network/MCP service must be made available under the same license.
