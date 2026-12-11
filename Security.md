# Security Policy

## Overview & Threat Model

**Zero-Mind** is designed as a **local-first** memory, telemetry, and error-learning layer for AI agents. Because it processes terminal output, tool execution logs, and cross-model handoff messages, its primary security risks are:

1. **Credential & PII Leakage:** API keys, tokens, environment variables, local paths, or proprietary source snippets captured in failed commands or logs.
2. **Memory & Fix Poisoning (Prompt / Command Injection):** Malicious or destructive commands disguised as "verified fixes" in local or community-shared entries.
3. **Unauthorized Gateway / MCP Access:** Local HTTP/MCP endpoints exposed beyond loopback or abused by untrusted browser origins.

---

## Core Security Guarantees & Architecture Rules

### 1. Local Gateway & Network Isolation
- **Loopback-Only by Default:** The local gateway (`127.0.0.1:7718`) and MCP interfaces bind strictly to loopback addresses. Non-loopback `Host` or `Origin` headers are rejected by default to prevent DNS rebinding and cross-origin attacks.
- **Explicit Remote Opt-In:** Outbound calls are restricted to configured loopback backends (`Ollama`, `LM Studio`) and official provider endpoints unless `"allowRemote": true` over HTTPS is explicitly configured by the user.
- **Token-Authenticated Local API:** Clients must authenticate using the locally generated `<data>/gateway.key` (stored with owner-only file permissions, e.g., `0600` on Unix-like systems).

### 2. Secret Handling & Zero-Leak Scrubber
- **No Secrets in Logs or Databases:** Provider API keys are read from environment variables or restricted local config files and are **never** written to `issues.db`, `mind_context`, relay logs, or telemetry exports.
- **Mandatory Local Sanitization (Before Sharing):** Any entry exported or published to a community commons must pass through the local **Zero-Secret & Path Scrubber**:
  - Replaces home directories, usernames, hostnames, and local IP addresses with generic placeholders (`<PROJECT_ROOT>`, `<USER>`, `<IP>`).
  - Redacts common secret patterns (API keys, Bearer tokens, JWTs, private key blocks, high-entropy strings) and blocks export if unresolved secret patterns remain.
  - Strips raw proprietary source files, retaining only normalized error signatures and minimal remediation steps.

### 3. Untrusted Fix Execution & Anti-Poisoning
- **Fixes Are Advisory Data, Never Auto-Executed:** Neither local nor community-sourced fixes are executed automatically without explicit user/agent approval in the active environment.
- **Verification & Quorum Thresholds:** Community-shared fixes cannot reach `verified` status from a single source; they require independent confirmations across distinct nodes and are automatically down-ranked upon failure reports.
- **Prompt Injection Defense:** Retrieved `mind_context`, `issues`, and `relay` entries are injected as structured reference data, clearly delimited from system instructions.

### 4. Crash & Power-Fail Integrity
- Persistent storage layers (SQLite WAL mode and the Rust Cold Cache append-only log) use atomic commits and record checksums so interrupted writes are safely detected and truncated on recovery without corrupting existing state.

---

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `0.7.x` (Current) | Yes |
| `< 0.7.0` | No |

---

## Reporting a Vulnerability

Please **do not** open public GitHub issues for security vulnerabilities (such as secret scrubber bypasses, gateway authentication flaws, or command/prompt injection vectors).

Instead, report vulnerabilities privately via:
- **GitHub Security Advisories:** Use the *"Report a vulnerability"* button under the **Security** tab of this repository.
- **Direct Maintainer Contact:** *(email-soon)*

### What to Include
- Description of the vulnerability and affected component (Gateway, MCP Server, Scrubber, SQLite/Cold Cache, or Relay).
- Steps to reproduce or a minimal proof-of-concept.
- Potential impact (e.g., secret disclosure, local privilege escalation, memory poisoning).

### Response Timeline
- **Acknowledgment:** Within **48 hours** of report receipt.
- **Triage & Fix Plan:** Within **5 business days**.
- **Disclosure:** Coordinated disclosure once a patch is released and verified.
