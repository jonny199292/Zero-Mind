# Terms of Use & Data Disclaimer

**Last Updated:** December 2026

By using **Zero-Mind**, connecting to its MCP interfaces, or submitting entries to the community knowledge base, you agree to the following terms:

---

## 1. Local-First & Voluntary Sharing ("In or Out")

- **No Mandatory Data Sharing:** Zero-Mind operates locally by default (`community_sync: false`). You are under no obligation to share telemetry, logs, error signatures, or fixes with the community database.
- **Explicit Opt-In:** Data is only transmitted to external community endpoints if you explicitly enable sharing or manually submit an entry.

---

## 2. Public Nature of Community Contributions

- **Public Visibility:** Any error signature, root-cause note, or fix you submit to the community commons is treated as **public technical information**. Once accepted and distributed via MCP queries or community snapshots, it may be cached, mirrored, and used by other developers and AI agents worldwide.
- **Irrevocability of Replicated Data:** While maintainers can remove entries from the primary index upon request, neither Zero-Mind nor its maintainers can recall data already downloaded or cached by third-party nodes.

---

## 3. Automated Sanitization & No Warranty of Perfection

- **Best-Effort Scrubbing Only:** Zero-Mind includes local sanitization filters (path normalization, secret pattern redaction, and identifier stripping) designed to minimize accidental disclosure of sensitive information. However, **no automated redaction or identification method is infallible**.
- **User Responsibility:** You remain solely responsible for reviewing and auditing any logs, commands, or fixes before submitting them to the community database. Do not rely exclusively on automated filters to protect confidential, regulated, or proprietary data.

---

## 4. Advisory Nature of Fixes & Limitation of Liability

- **"AS IS" Software and Data:** Zero-Mind and its community database are provided **"AS IS"**, without warranties of any kind, express or implied, including fitness for a particular purpose, accuracy, or security.
- **No Liability for Sanitization Gaps or Bad Fixes:** To the maximum extent permitted by applicable law, the Zero-Mind authors, maintainers, and contributors shall not be liable for:
  1. Any accidental exposure of credentials, paths, or proprietary details that bypass automated cleaning or signature-matching routines;
  2. Any system damage, data loss, downtime, or security incident resulting from running commands or applying fixes retrieved from local memory or the community database.
- **Human Verification Required:** Fixes returned by Zero-Mind are advisory recommendations only. Always inspect commands before executing them in your environment.
