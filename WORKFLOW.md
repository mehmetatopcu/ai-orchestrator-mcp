# Multi-Agent Team Workflow

This guide describes the recommended coordination pattern across **Claude Code**, **OpenAI Codex CLI**, and **Google Antigravity CLI** when connected to `ai-orchestrator-mcp`.

## When to Use the Team Loop vs. Direct Execution

- **Team Workflow (`consult_team` -> `run_team_agent` -> `review_team`):** Use for multi-file refactors, architectural changes, risky operations, or production-facing work.
- **Direct Execution:** Single-file edits, minor fixes, and read-only lookups should be handled directly in the active session without spawning peer subprocesses.

## Standard 5-Step Flow

1. **Consult Peers (`consult_team`):**
   - Pass the `project` name and user `task` verbatim.
   - The server invokes the two peer agents (excluding `--source`) in strict read-only mode to gather concise implementation plans and a `FIT_SCORE: 1-5`.
2. **Select the Implementer:**
   - The coordinating agent compares the peer plans, local project conventions, and tool capabilities, then picks the best-suited implementer.
3. **Execute Under Lock (`run_team_agent` with `role: "implement"`):**
   - Even if the coordinating agent selects itself, running via `run_team_agent` enforces the atomic per-project `.lock` file so no two writers ever touch the same repository concurrently.
4. **Peer Code Review (`review_team`):**
   - After implementation completes, non-implementing agents review the workspace changes in read-only mode.
   - Findings are categorized by severity:
     - **P0:** Critical security issue or potential data loss.
     - **P1:** Blocking runtime crash or system failure.
     - **P2:** Functional bug or missed requirement.
     - **P3:** Non-blocking quality, readability, or performance improvement.
   - **The `<<<LGTM>>>` Gate:** A review passes only if no P0–P2 issues are found and the output ends with `<<<LGTM>>>`.
5. **Fix Loop (Max 3 Rounds):**
   - If P0–P2 findings are reported, pass them back in `context` to `run_team_agent` (`role: "implement"`), then re-run `review_team`.
   - Stop after 3 rounds and escalate unresolved blockers to the user.

## Hard Safety Boundaries

- **Subscription-Only Isolation:** Metered API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, etc.) are stripped from child environments by default so subprocesses only consume existing CLI subscriptions.
- **No Unsolicited Side Effects:** Agents must not install packages, run unrequested tests, delete files, deploy, or transmit data externally without explicit user confirmation.
- **Secret Protection:** `.env` files, tokens, and credentials must never be read into prompts or printed in tool responses.
