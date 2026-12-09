import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const AGENTS = ['codex', 'antigravity', 'claude'];

const MAX_OUTPUT = 80_000;
const ANTIGRAVITY_PROMPT_LIMIT = 24_000;
const TIMEOUT_MS = 30 * 60 * 1000;
const KILL_GRACE_MS = 10 * 1000;
const TIMEOUT_TEXT = 'Execution timed out; subprocess terminated.';

// Headless plan mode cannot prompt interactively, so read-only tools are pre-allowed.
const ANTIGRAVITY_READONLY_SETTINGS = JSON.stringify({
  permissions: {
    allow: ['read_file(*)', 'list_dir(*)', 'grep_search(*)', 'find_by_name(*)', 'view_file(*)', 'list_directory(*)', 'glob(*)', 'search_files(*)'],
  },
});

const STRIPPED_API_KEYS = [
  'OPENAI_API_KEY', 'OPENAI_BASE_URL',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
  'GOOGLE_API_KEY', 'GEMINI_API_KEY',
];

const ROLE_INSTRUCTIONS = {
  review:
    'Perform a strictly read-only review. Do not modify files. Classify findings as P0 (critical security/data loss), P1 (blocking crash/bug), P2 (functional defect), or P3 (quality/performance suggestion), citing file paths and rationale. If there are no P0-P2 blockers, end your output with a standalone line: <<<LGTM>>>',
  consult:
    'Perform strictly read-only analysis; produce a concise plan and fit score. Do not modify files or run mutating commands. Do not use P0-P3 severity labels or <<<LGTM>>>.',
  answer: 'Answer the question only; do not modify files or execute commands.',
  implement:
    'You are the sole implementer for this task. Edit files only within the target project directory. Do not add or run tests unless explicitly requested. Do not install packages or initiate paid APIs, subscriptions, or credits. Never read, print, or expose secrets, tokens, or .env files. Do not delete files, publish, deploy, or send external messages without explicit user approval. Report all modified files and verification status at the end.',
};

async function isExecutable(filePath) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function listEntries(root) {
  try {
    return await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
}

function newestFirst(entries) {
  return [...entries].sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
}

async function findInPath(binaryName) {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const candidates =
    process.platform === 'win32'
      ? [`${binaryName}.exe`, binaryName, `${binaryName}.cmd`]
      : [binaryName];

  for (const dir of dirs) {
    for (const candidateName of candidates) {
      const fullPath = path.join(dir, candidateName);
      if (await isExecutable(fullPath)) return fullPath;
    }
  }
  return null;
}

function clip(value) {
  const text = String(value || '').trim();
  return text.length > MAX_OUTPUT
    ? `${text.slice(0, MAX_OUTPUT)}\n[Output truncated due to length limit.]`
    : text;
}

/**
 * Returns a sanitized environment for child CLI processes.
 * Strips metered API keys by default so agents rely on existing CLI subscriptions.
 */
export function safeEnvironment() {
  const env = { ...process.env };
  if (process.env.AI_ORCHESTRATOR_ALLOW_API_KEYS !== '1') {
    for (const key of STRIPPED_API_KEYS) delete env[key];
  }
  return env;
}

/**
 * Resolves the local executable path for `agent` via env overrides, PATH, or standard Windows install locations.
 */
export async function resolveExecutable(agent) {
  const envOverrideMap = {
    codex: process.env.CODEX_BIN,
    antigravity: process.env.ANTIGRAVITY_BIN,
    claude: process.env.CLAUDE_BIN,
  };
  const override = envOverrideMap[agent];
  if (override && (await isExecutable(override))) return override;

  const pathBinary = agent === 'antigravity' ? 'agy' : agent;
  const fromPath = await findInPath(pathBinary);
  if (fromPath) return fromPath;

  if (process.platform === 'win32') {
    const home = os.homedir();
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

    if (agent === 'codex') {
      const root = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
      for (const entry of newestFirst(await listEntries(root))) {
        const candidate = path.join(root, entry.name, 'codex.exe');
        if (await isExecutable(candidate)) return candidate;
      }
    }

    if (agent === 'antigravity') {
      const candidate = path.join(home, '.gemini', 'bin', 'agy.exe');
      if (await isExecutable(candidate)) return candidate;
    }

    if (agent === 'claude') {
      const root = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
      const matches = (await listEntries(root)).filter(
        (entry) => entry.isDirectory() && entry.name.startsWith('Anthropic.ClaudeCode_'),
      );
      for (const entry of newestFirst(matches)) {
        const candidate = path.join(root, entry.name, 'claude.exe');
        if (await isExecutable(candidate)) return candidate;
      }
    }
  }

  throw new Error(
    `CLI executable for "${agent}" was not found. Ensure it is installed and on PATH, or set the corresponding *_BIN environment variable.`,
  );
}

/**
 * Builds CLI arguments and stdin payload for the target agent and role.
 * Codex and Claude read prompts from stdin to avoid the Windows 32 KB command-line limit.
 */
export function commandArgs(agent, role, prompt, projectPath) {
  const readOnly = role !== 'implement';

  if (agent === 'codex') {
    return {
      args: ['exec', '--sandbox', readOnly ? 'read-only' : 'workspace-write', '--cd', projectPath, '--skip-git-repo-check', '--ephemeral', '-c', 'mcp_servers={}', '-'],
      input: prompt,
    };
  }

  if (agent === 'antigravity') {
    if (prompt.length > ANTIGRAVITY_PROMPT_LIMIT) {
      throw new Error(
        `Prompt exceeds Antigravity CLI limit (${prompt.length} chars; max ${ANTIGRAVITY_PROMPT_LIMIT}). Shorten context and retry.`,
      );
    }
    const args = ['--mode', readOnly ? 'plan' : 'accept-edits', '--sandbox'];
    if (readOnly) args.push('--settings', ANTIGRAVITY_READONLY_SETTINGS);
    else args.push('--dangerously-skip-permissions');
    args.push('-p', prompt);
    return { args, input: '' };
  }

  const tools = readOnly ? 'Read,Grep,Glob' : 'Read,Edit,Write,Grep,Glob';
  return {
    args: ['--strict-mcp-config', '--permission-mode', readOnly ? 'plan' : 'acceptEdits', '--tools', tools, '-p'],
    input: prompt,
  };
}

/**
 * Terminates a subprocess and its entire process tree (required on Windows to avoid orphaned grandchildren).
 */
export function stopProcess(child) {
  if (process.platform === 'win32' && child.pid) {
    const fallbackKill = () => child.kill();
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', fallbackKill);
    killer.on('close', (code) => { if (code !== 0) fallbackKill(); });
    return;
  }
  child.kill('SIGTERM');
}

async function runAgentCore(agent, role, projectPath, task, context) {
  if (!AGENTS.includes(agent)) throw new Error(`Unknown agent: ${agent}`);
  const roleInstruction = ROLE_INSTRUCTIONS[role] || ROLE_INSTRUCTIONS.answer;
  const prompt = [
    `Task: ${task}`,
    `Project directory: ${projectPath}`,
    context ? `Team context:\n${context}` : '',
    roleInstruction,
    'Be concise. Never print or expose secret values.',
  ].filter(Boolean).join('\n\n');

  const executable = await resolveExecutable(agent);
  const { args, input: stdinText } = commandArgs(agent, role, prompt, projectPath);

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let fallback;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(fallback);
      resolve(result);
    };

    const child = spawn(executable, args, { cwd: projectPath, env: safeEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      timedOut = true;
      stopProcess(child);
      fallback = setTimeout(() => finish({ agent, role, ok: false, output: TIMEOUT_TEXT }), KILL_GRACE_MS);
    }, TIMEOUT_MS);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { if (stdout.length <= MAX_OUTPUT) stdout += chunk; });
    child.stderr.on('data', (chunk) => { if (stderr.length <= MAX_OUTPUT) stderr += chunk; });
    child.stdin.on('error', () => {});
    child.stdin.end(stdinText, 'utf8');

    child.on('error', (error) => {
      finish({ agent, role, ok: false, output: `${error.message}\nCheck CLI installation, permissions, or authentication status.` });
    });
    child.on('close', (code) => {
      const output = clip(stdout || stderr || (code === 0 ? 'Empty response.' : 'Agent produced no output.'));
      finish({ agent, role, ok: !timedOut && code === 0, output: timedOut ? TIMEOUT_TEXT : output });
    });
  });
}

/**
 * Executes an agent subprocess safely; failures return `{ ok: false }` instead of rejecting batch operations.
 */
export async function runAgent(agent, role, projectPath, task, context = '') {
  try {
    return await runAgentCore(agent, role, projectPath, task, context);
  } catch (error) {
    return { agent, role, ok: false, output: error.message };
  }
}
