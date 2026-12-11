# Contributing to Zero-Mind

Thank you for helping improve **Zero-Mind**! Participation in the community database is strictly **opt-in**—you can use Zero-Mind completely offline and locally without ever sharing code, logs, or fixes.

If you choose to contribute code or community troubleshooting entries, please read and follow the rules below.

---

## 1. Code Contributions (GNU AGPL-3.0)

- **License Agreement:** All source code contributions (Pull Requests, patches, plugins, and adapters) are licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)**. By submitting a contribution, you agree that your code will be distributed under `AGPL-3.0` and integrated into the main repository.
- **Quality & Tests:**
  - All existing tests must pass, and new features or bug fixes should include unit/integration tests.
  - Any changes touching the **Zero-Secret & Path Scrubber**, **Gateway**, or **Storage/Cold Cache** must pass security regression tests.
- **Review Process:** All code submissions undergo automated CI checks and manual maintainer review before merging.

---

## 2. Community Knowledge Base Contributions (Issues & Fixes)

- **Voluntary Opt-In:** Sharing normalized error signatures and verified fixes with the community commons is disabled by default and requires explicit user opt-in.
- **Automated & Manual Verification:**
  - Submitted entries are first evaluated by automated pipelines (schema validation, secret/PII pattern scanning, entropy checks, and multi-node quorum verification).
  - Entries may also undergo manual review by maintainers or trusted reviewers depending on risk level, ecosystem sensitivity, or reported anomalies.
  - Maintainers reserve the right to reject, quarantine, redact, or remove any entry that fails security, quality, or safety checks.
- **Strict Prohibitions:**
  - Do not submit malicious, destructive, or obfuscated commands (e.g., unverified remote shell pipes, privilege escalation payloads, or prompt injection strings).
  - Do not intentionally upload API keys, credentials, personal data (PII), or proprietary source code.

---

## 3. Contributor Acknowledgment

By submitting code or enabling community knowledge uploads, you confirm that:
1. You have the right to share the submitted material.
2. You understand that approved community knowledge entries become **publicly accessible** (including via public MCP endpoints and community snapshots) and cannot be reliably retracted once replicated.
3. You have read and accepted the [Terms of Use & Data Disclaimer](TERMS.md).
