#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS, runAgent } from './agents.mjs';
import { acquireProjectLock, ensureProjectUnlocked } from './locks.mjs';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readFlag(prefix) {
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : '';
}

function hasFlag(flag) {
  return process.argv.includes(flag);
}

const PROJECTS_ROOT = path.resolve(
  readFlag('--projects-root=') || process.env.AI_ORCHESTRATOR_PROJECTS_ROOT || process.cwd(),
);
const SOURCE_AGENT = readFlag('--source=') || process.env.AI_ORCHESTRATOR_SOURCE || 'unknown';
const STATE_ROOT = path.resolve(
  readFlag('--state-dir=') || process.env.AI_ORCHESTRATOR_STATE_DIR || path.join(PACKAGE_ROOT, 'state'),
);
const SINGLE_PROJECT = hasFlag('--single-project') || process.env.AI_ORCHESTRATOR_SINGLE_PROJECT === '1';
const EXCLUDED_DIRS = new Set(
  (process.env.AI_ORCHESTRATOR_EXCLUDE || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .concat(['node_modules', 'state']),
);

async function discoverProjects() {
  if (SINGLE_PROJECT) return ['.'];
  const entries = await readdir(PROJECTS_ROOT, { withFileTypes: true });
  const subdirs = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !EXCLUDED_DIRS.has(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  return subdirs.length > 0 ? subdirs : ['.'];
}

const projects = await discoverProjects();
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function errorResponse(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function toolText(id, text, isError = false) {
  send({
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text }], isError },
  });
}

function toolDefinitions() {
  return [
    {
      name: 'consult_team',
      title: 'Consult Peer Agents',
      description:
        'Requests a read-only architectural plan and fit score (1-5) from the other two peer CLI agents before making changes.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', enum: projects, description: 'Target project directory name (or "." in single-project mode).' },
          task: { type: 'string', minLength: 3, description: 'Task description passed verbatim to peer agents.' },
        },
        required: ['project', 'task'],
        additionalProperties: false,
      },
    },
    {
      name: 'run_team_agent',
      title: 'Run Team Agent',
      description:
        'Runs Codex, Antigravity, or Claude Code on a single project as implementer (with an exclusive lock) or read-only reviewer/responder.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', enum: projects },
          task: { type: 'string', minLength: 3 },
          agent: { type: 'string', enum: AGENTS, description: 'Target CLI agent.' },
          role: {
            type: 'string',
            enum: ['implement', 'review', 'answer'],
            description: 'Use implement for file edits, review for read-only code review, or answer for Q&A.',
          },
          context: { type: 'string', description: 'Optional consultation notes or change summary; never include secrets.' },
        },
        required: ['project', 'task', 'agent', 'role'],
        additionalProperties: false,
      },
    },
    {
      name: 'review_team',
      title: 'Peer Code Review',
      description:
        'Calls non-implementing peer agents for read-only P0-P3 code review and <<<LGTM>>> gating. Specify the implementing agent in implementer.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', enum: projects },
          task: { type: 'string', minLength: 3 },
          leadSummary: { type: 'string', minLength: 1, description: 'Summary of changes made by the implementer.' },
          implementer: { type: 'string', enum: AGENTS, description: 'Agent that performed file edits.' },
        },
        required: ['project', 'task', 'leadSummary', 'implementer'],
        additionalProperties: false,
      },
    },
  ];
}

async function resolveProject(name) {
  if (!projects.includes(name)) {
    throw new Error(`Project "${name}" is not in the discovered project list.`);
  }
  const root = await realpath(PROJECTS_ROOT);
  const candidate = name === '.' ? root : await realpath(path.join(root, name));
  if (candidate !== root && !candidate.toLowerCase().startsWith(`${root.toLowerCase()}${path.sep}`)) {
    throw new Error('Resolved project directory escapes the configured projects root.');
  }
  const info = await stat(candidate);
  if (!info.isDirectory()) throw new Error('Selected project path is not a directory.');
  return candidate;
}

function otherAgents() {
  if (!AGENTS.includes(SOURCE_AGENT)) return AGENTS;
  return AGENTS.filter((agent) => agent !== SOURCE_AGENT);
}

async function consultTeam(project, task) {
  const projectPath = await resolveProject(project);
  await ensureProjectUnlocked(STATE_ROOT, project);
  const consultation = [
    `Task: ${task}`,
    `Project: ${projectPath}`,
    'Perform strictly read-only analysis; do not edit files or run state-changing commands. Inspect only files within this project directory. Do not run tests or invoke other orchestration tools. Do not use P0-P3 severity labels or <<<LGTM>>>. Provide up to 8 concise bullet points and end with a final line: FIT_SCORE: 1-5. Never inspect .env files, tokens, or secrets.',
  ].join('\n\n');

  const results = await Promise.all(
    otherAgents().map((agent) => runAgent(agent, 'consult', projectPath, consultation)),
  );
  return results
    .map((result) => `## ${result.agent} (${result.ok ? 'responded' : 'unavailable'})\n${result.output}`)
    .join('\n\n');
}

async function dispatchAgent(project, task, agent, role, context = '') {
  const projectPath = await resolveProject(project);
  if (role === 'implement') {
    const release = await acquireProjectLock(STATE_ROOT, project);
    try {
      return await runAgent(agent, role, projectPath, task, context);
    } finally {
      await release();
    }
  }
  return runAgent(agent, role, projectPath, task, context);
}

async function reviewTeam(project, task, leadSummary, implementer) {
  const projectPath = await resolveProject(project);
  await ensureProjectUnlocked(STATE_ROOT, project);
  const context = [
    `Requested task: ${task}`,
    `Implementer summary:\n${leadSummary}`,
    'Review the current workspace changes in read-only mode. Do not modify files, run tests, or perform external actions. Report only real defects or missed requirements. Classify findings as P0 (critical security/data loss), P1 (blocking bug), P2 (functional defect), or P3 (quality/performance suggestion). If there are no P0-P2 blockers, end your response with a standalone line: <<<LGTM>>>',
  ].join('\n\n');

  const reviewers =
    implementer === SOURCE_AGENT
      ? otherAgents()
      : AGENTS.filter((agent) => agent !== SOURCE_AGENT && agent !== implementer);

  const results = await Promise.all(
    reviewers.map((agent) => runAgent(agent, 'review', projectPath, task, context)),
  );
  return results
    .map((result) => `## ${result.agent} (${result.ok ? 'reviewed' : 'unavailable'})\n${result.output}`)
    .join('\n\n');
}

async function callTool(id, params) {
  const { name, arguments: args = {} } = params;
  try {
    if (name === 'consult_team') {
      const text = await consultTeam(args.project, args.task);
      toolText(id, text);
      return;
    }
    if (name === 'run_team_agent') {
      const result = await dispatchAgent(args.project, args.task, args.agent, args.role, args.context || '');
      toolText(
        id,
        `Agent: ${result.agent}\nRole: ${result.role}\nStatus: ${result.ok ? 'completed' : 'failed'}\n\n${result.output}`,
        !result.ok,
      );
      return;
    }
    if (name === 'review_team') {
      const text = await reviewTeam(args.project, args.task, args.leadSummary, args.implementer);
      toolText(id, text);
      return;
    }
    errorResponse(id, -32602, `Unknown tool: ${name}`);
  } catch (error) {
    toolText(id, `Orchestration failed: ${error.message}`, true);
  }
}

input.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message || message.jsonrpc !== '2.0') return;
  if (message.method === 'notifications/initialized' || message.method?.startsWith('notifications/')) return;

  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion || '2025-11-25',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ai-orchestrator-mcp', version: '0.1.0' },
      },
    });
    return;
  }

  if (message.method === 'ping') {
    send({ jsonrpc: '2.0', id: message.id, result: {} });
    return;
  }

  if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools: toolDefinitions() } });
    return;
  }

  if (message.method === 'tools/call') {
    void callTool(message.id, message.params || {});
    return;
  }

  if (message.id !== undefined) errorResponse(message.id, -32601, `Unsupported method: ${message.method}`);
});

input.on('close', () => process.exit(0));
process.stderr.write(`ai-orchestrator-mcp ready (source=${SOURCE_AGENT}, projects=${projects.length})\n`);
