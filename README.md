# ai-orchestrator-mcp

A zero-dependency **Model Context Protocol (MCP)** stdio server that coordinates **Claude Code**, **OpenAI Codex CLI**, and **Google Antigravity CLI** locally—with atomic per-project write locks, subscription-only API-key isolation, and cross-agent `P0–P3` / `<<<LGTM>>>` code review gates.

```text
  User Prompt (in Claude Code, Codex CLI, or Antigravity)
                        │
                        ▼
           Coordinating Agent (--source)
             ├── 1. consult_team  ──▶ Peer CLIs (read-only plans + FIT_SCORE)
             ├── 2. run_team_agent ─▶ Single Implementer (exclusive .lock)
             └── 3. review_team   ──▶ Peer CLIs (read-only P0-P3 + <<<LGTM>>>)
```

## Why This Exists

Developers running multiple AI coding CLIs side by side run into three recurring problems:
1. **Concurrent workspace corruption:** Two agents editing the same repository at the same time overwrite each other's changes.
2. **Accidental API billing:** Spawning headless CLI subprocesses when `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY` happens to be set in shell environment variables can silently route usage onto metered pay-as-you-go API bills instead of existing CLI subscriptions.
3. **Single-model blind spots:** Getting a second opinion on architecture before editing—and an independent code review afterward—usually requires manually copy-pasting context between terminals.

`ai-orchestrator-mcp` solves all three in ~450 lines of pure Node.js ESM with **zero external npm dependencies**.

## Features

- **Zero Runtime Dependencies:** Built strictly on Node.js (`>=20`) core modules (`node:child_process`, `node:fs/promises`, `node:readline`, `node:os`).
- **Subscription-Only Environment Isolation:** Automatically strips `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_OAUTH_TOKEN`, `GOOGLE_API_KEY`, and `GEMINI_API_KEY` from spawned child processes (opt-out via `AI_ORCHESTRATOR_ALLOW_API_KEYS=1`).
- **Atomic Per-Project Write Locking:** Uses exclusive file creation (`wx`) to guarantee at most one `implement` agent runs per project at any time, with automatic stale-lock recovery (3-hour default).
- **Read-Only Peer Planning & Review Gates:** `consult_team` gathers plans in strict read-only/sandbox mode; `review_team` enforces `P0`–`P3` severity grading and a `<<<LGTM>>>` pass marker.
- **Path Traversal Guard:** Resolves symlinks and junctions via `realpath` to ensure agents can never escape the configured `--projects-root`.
- **Cross-Platform & Windows-Hardened:** Pipes prompts over `stdin` for Codex and Claude to bypass Windows' 32 KB command-line limit, and kills full subprocess trees via `taskkill /T /F` on Windows (`SIGTERM` on POSIX) on timeout.

## Prerequisites

- **Node.js** `>= 20.0.0`
- One or more of the supported coding CLIs installed and authenticated locally:
  - [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (`claude`)
  - [OpenAI Codex CLI](https://github.com/openai/codex) (`codex`)
  - Google Antigravity CLI (`agy`)

## Quick Start

Clone the repository and verify syntax:

```bash
git clone https://github.com/mehmetatopcu/ai-orchestrator-mcp.git
cd ai-orchestrator-mcp
npm run check
```

Register `ai-orchestrator-mcp` in each MCP client using its `--source` flag so the server knows which CLI initiated the conversation and routes peer consultations/reviews to the other two agents.

### Claude Code

```bash
claude mcp add --scope user ai-orchestrator -- node /path/to/ai-orchestrator-mcp/src/server.mjs --source=claude --projects-root=/path/to/your/projects
```

### OpenAI Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.ai-orchestrator]
command = "node"
args = [
  "/path/to/ai-orchestrator-mcp/src/server.mjs",
  "--source=codex",
  "--projects-root=/path/to/your/projects"
]
```

### Antigravity / Generic MCP JSON (`mcp_config.json`)

```json
{
  "mcpServers": {
    "ai-orchestrator": {
      "command": "node",
      "args": [
        "/path/to/ai-orchestrator-mcp/src/server.mjs",
        "--source=antigravity",
        "--projects-root=/path/to/your/projects"
      ]
    }
  }
}
```

> **Single-repository mode:** Pass `--single-project` (or point `--projects-root` at a directory with no subdirectories) to target `"."` directly.

## Configuration

| CLI Flag | Environment Variable | Default | Description |
|---|---|---|---|
| `--source=<agent>` | `AI_ORCHESTRATOR_SOURCE` | `unknown` | Calling agent (`claude`, `codex`, `antigravity`). Excluded from peer calls. |
| `--projects-root=<dir>` | `AI_ORCHESTRATOR_PROJECTS_ROOT` | `process.cwd()` | Root directory containing managed project folders. |
| `--state-dir=<dir>` | `AI_ORCHESTRATOR_STATE_DIR` | `./state` | Directory where per-project `.lock` files are stored. |
| `--single-project` | `AI_ORCHESTRATOR_SINGLE_PROJECT=1` | `false` | Expose only `"."` instead of scanning subdirectories. |
| — | `AI_ORCHESTRATOR_EXCLUDE` | `node_modules,state` | Comma-separated folder names to exclude from project discovery. |
| — | `AI_ORCHESTRATOR_ALLOW_API_KEYS` | `0` | Set to `1` to preserve metered API keys in child environments. |
| — | `CLAUDE_BIN` / `CODEX_BIN` / `ANTIGRAVITY_BIN` | Auto-detected | Explicit executable path overrides for each CLI. |

## Exposed MCP Tools

1. **`consult_team({ project, task })`**
   Queries the two peer agents in parallel read-only mode to produce concise implementation approaches and a `FIT_SCORE: 1-5`.
2. **`run_team_agent({ project, task, agent, role, context? })`**
   Executes `claude`, `codex`, or `antigravity` in `implement`, `review`, or `answer` mode. `implement` acquires an exclusive per-project lock.
3. **`review_team({ project, task, leadSummary, implementer })`**
   Dispatches non-implementing peer agents for read-only review using `P0`–`P3` severity grading and the `<<<LGTM>>>` gate.

See [WORKFLOW.md](./WORKFLOW.md) for the full coordination protocol.

## Security & Safety Model

- **Clean `stdout`:** Diagnostic messages are emitted strictly to `stderr` so JSON-RPC 2.0 framing on `stdout` is never corrupted.
- **Read-only sandboxing:** `consult` and `review` modes pass `--permission-mode plan` + `--tools Read,Grep,Glob` (Claude), `--sandbox read-only` (Codex), and `--mode plan --sandbox` (Antigravity).
- **No dynamic shell interpolation:** Subprocesses are spawned directly via `node:child_process` `spawn()` without shell command concatenation.

## Roadmap

- [ ] Automated unit & integration test suite using Node's built-in `node:test` runner and GitHub Actions CI.
- [ ] Pluggable adapter registry for additional local coding CLIs (e.g., Gemini CLI, OpenCode, Aider).
- [ ] Configurable timeouts, max output limits, and structured JSON diagnostic logging.
- [ ] MCP resource/prompt templates and optional npm package publishing (`npx ai-orchestrator-mcp`).

## Contributing

Contributions, bug reports, and adapters for additional coding CLIs are welcome! Please open an issue or pull request.

## License

[MIT](./LICENSE)
