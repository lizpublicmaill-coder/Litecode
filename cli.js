#!/usr/bin/env node
'use strict';
// LiteCode CLI — headless terminal agent (like OpenCode).
// Works without Electron/index.html. Each invocation targets one workspace
// folder, so you can run separate projects in separate terminals.
//
// Usage:
//   node cli.js --root ./my-project "refactor the auth module"
//   node cli.js --root ./my-project --interactive
//   node cli.js "just chat"                         (no root = chat mode)
//
// Options:
//   --root, -r <path>       Workspace folder (agent mode). Defaults to cwd if it has .litecode/
//   --task, -t <text>       Single task to run, then exit (overrides interactive)
//   --interactive, -i       Force interactive readline loop
//   --mode <chat|agent|plan> Defaults: agent if --root, chat otherwise
//   --provider-type <openai|anthropic|gemini>
//   --provider-base-url <url>
//   --provider-api-key <key> (or OPENAI_API_KEY / ANTHROPIC_API_KEY / GOOGLE_API_KEY)
//   --provider-model <name>
//   --effort <auto|low|medium|high|max>
//   --desktop <off|ask|auto> (Windows only)
//   --auto-approve          Skip confirmations for non-dangerous actions
//   --help, -h              Show this help
//   --version, -v           Show version

const path = require('path');
const fs = require('fs');
const readline = require('readline');

const { createDispatcher } = require('./agent/tools');
const { runAgent, buildSystemPrompt } = require('./agent/loop');
const { makeChat } = require('./agent/models');
const { openServers } = require('./agent/mcp');
const X = require('./agent/extensions');
const { openWorkspace } = require('./agent/workspace');

const PKG = require('./package.json');
const VERSION = PKG.version;

/* ------------------------------------------------------------------ */
/*  Project-scoped storage (like OpenCode's per-project .opencode/)   */
/*  Data lives in <workspace>/.litecode/ so multiple projects can run   */
/*  side-by-side without clobbering each other.                       */
/* ------------------------------------------------------------------ */
function litecodeDir(root)   { return path.join(root, '.litecode'); }
function ensureDir(root)     { const d = litecodeDir(root); fs.mkdirSync(d, { recursive: true }); return d; }
function configPath(root)    { return path.join(litecodeDir(root), 'config.json'); }
function dataPath(root)      { return path.join(litecodeDir(root), 'data.json'); }
function logPath(root)       { return path.join(litecodeDir(root), 'agent-log.jsonl'); }

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function readProjectCfg(root) { return readJson(configPath(root), {}); }
function writeProjectCfg(root, cfg) { writeJson(configPath(root), cfg); }
function readProjectData(root) { return readJson(dataPath(root), { messages: [] }); }
function writeProjectData(root, data) { writeJson(dataPath(root), data); }

function readProjectNotes(root) {
  try {
    const f = path.join(root, 'AGENTS.md');
    if (fs.lstatSync(f).isSymbolicLink() || fs.statSync(f).size > 200000) return '';
    return fs.readFileSync(f, 'utf8').slice(0, 8000).trim();
  } catch { return ''; }
}

/* ------------------------------------------------------------------ */
/*  CLI arg parsing                                                   */
/* ------------------------------------------------------------------ */
function parseArgs(argv) {
  const args = {
    _: [], root: null, task: null, interactive: false, mode: null,
    providerType: 'openai', providerBaseUrl: null, providerApiKey: null, providerModel: null,
    effort: 'auto', desktop: 'off', autoApprove: false
  };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === '--root' || a === '-r')           { args.root = argv[++i]; }
    else if (a === '--task' || a === '-t')      { args.task = argv[++i]; }
    else if (a === '--interactive' || a === '-i') { args.interactive = true; }
    else if (a === '--mode')                    { args.mode = argv[++i]; }
    else if (a === '--provider-type')           { args.providerType = argv[++i]; }
    else if (a === '--provider-base-url')       { args.providerBaseUrl = argv[++i]; }
    else if (a === '--provider-api-key')        { args.providerApiKey = argv[++i]; }
    else if (a === '--provider-model')          { args.providerModel = argv[++i]; }
    else if (a === '--effort')                  { args.effort = argv[++i]; }
    else if (a === '--desktop')                 { args.desktop = argv[++i]; }
    else if (a === '--auto-approve')            { args.autoApprove = true; }
    else if (a === '--help' || a === '-h')      { printHelp(); process.exit(0); }
    else if (a === '--version' || a === '-v')   { console.log(`LiteCode CLI v${VERSION}`); process.exit(0); }
    else if (a.startsWith('--'))                { console.error(`Unknown option: ${a}`); process.exit(2); }
    else                                        { args._.push(a); }
    i++;
  }
  if (args._.length && !args.task) args.task = args._.join(' ');
  return args;
}

function printHelp() {
  console.log(`
LiteCode CLI v${VERSION} — headless AI coding agent (no index.html / Electron required)

Usage:
  node cli.js --root ./my-project "refactor the auth module"
  node cli.js --root ./my-project --interactive
  node cli.js "just chat"                          (no --root = chat mode)

Options:
  --root, -r <path>       Workspace folder (agent mode). Defaults to cwd if it has .litecode/
  --task, -t <text>       Single task to run, then exit
  --interactive, -i       Force interactive readline loop
  --mode <chat|agent|plan> Defaults: agent if --root, chat otherwise
  --provider-type <openai|anthropic|gemini>
  --provider-base-url <url>
  --provider-api-key <key>  (or OPENAI_API_KEY / ANTHROPIC_API_KEY / GOOGLE_API_KEY)
  --provider-model <name>
  --effort <auto|low|medium|high|max>
  --desktop <off|ask|auto>  (Windows only)
  --auto-approve          Skip confirmations for non-dangerous actions
  --help, -h              Show this help
  --version, -v           Show version
`.trim());
}

/* ------------------------------------------------------------------ */
/*  Provider config                                                   */
/* ------------------------------------------------------------------ */
function buildProvider(args) {
  const p = {
    type: args.providerType,
    baseUrl: args.providerBaseUrl || '',
    apiKey: args.providerApiKey ||
      process.env[`${args.providerType.toUpperCase()}_API_KEY`] ||
      process.env[`${args.providerType.toUpperCase()}_KEY`] || '',
    model: args.providerModel || ''
  };
  if (!p.baseUrl) {
    if (p.type === 'anthropic') p.baseUrl = 'https://api.anthropic.com';
    else if (p.type === 'gemini') p.baseUrl = 'https://generativelanguage.googleapis.com';
    else p.baseUrl = 'https://api.openai.com/v1';
  }
  if (!p.model) {
    if (p.type === 'anthropic') p.model = 'claude-3-5-sonnet-20241022';
    else if (p.type === 'gemini') p.model = 'gemini-2.5-flash';
    else p.model = 'gpt-4o-mini';
  }
  return p;
}

/* ------------------------------------------------------------------ */
/*  Terminal confirm / choose (replaces GUI dialogs)                  */
/* ------------------------------------------------------------------ */
function ttyConfirm(req) {
  return new Promise(resolve => {
    if (!process.stdin.isTTY && !req.autoApprove) {
      process.stderr.write(`\n[denied] No TTY for interactive confirmation: ${req.summary}\n`);
      return resolve(false);
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (req.danger) process.stderr.write(`\n\x1b[31m⚠ DANGEROUS: ${req.summary}\x1b[0m\n`);
    else process.stderr.write(`\n\x1b[33mApprove: ${req.summary}\x1b[0m\n`);
    if (req.detail) process.stderr.write(`  ${req.detail}\n`);
    rl.question('Allow? (y/n): ', ans => {
      rl.close();
      process.stderr.write('\n');
      resolve(ans.trim().toLowerCase() === 'y');
    });
  });
}

function ttyChoose({ question, options }) {
  return new Promise(resolve => {
    if (!process.stdin.isTTY) {
      process.stderr.write(`\n[skipped] No TTY for choice: ${question}\n`);
      return resolve(null);
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    process.stderr.write(`\n\x1b[36m${question}\x1b[0m\n`);
    options.forEach((o, idx) => process.stderr.write(`  ${idx + 1}) ${o}\n`));
    process.stderr.write('  0) Skip / type your own answer\n');
    rl.question('> ', ans => {
      rl.close();
      process.stderr.write('\n');
      const n = parseInt(ans, 10);
      if (!isNaN(n) && n >= 1 && n <= options.length) resolve(options[n - 1]);
      else if (!isNaN(n) && n === 0) resolve(null);
      else resolve(ans.trim() || null);
    });
  });
}

/* ------------------------------------------------------------------ */
/*  Agent session (one project, one task or interactive)              */
/* ------------------------------------------------------------------ */
async function runAgentCLI({ root, p, task, history, mode, autoApprove, desktop, effort, onEvent }) {
  const realRoot = openWorkspace(root);
  const cfg = { root: realRoot, mode: mode || 'normal', autoApprove, desktop: desktop || 'off' };

  const logFile = logPath(realRoot);
  const log = entry => {
    try { fs.appendFileSync(logFile, JSON.stringify(entry) + '\n'); } catch {}
  };

  const confirm = req => ttyConfirm({ ...req, autoApprove });
  const choose = ({ question, options }) => ttyChoose({ question, options });

  // Load extensions (MCP connectors, skills, plugins) — scoped to this project
  const skillsDir = path.join(litecodeDir(realRoot), 'skills');
  const pluginsDir = path.join(litecodeDir(realRoot), 'plugins');
  const extState = (readProjectCfg(realRoot).ext || {});

  let ext = { tools: [], skills: [], errors: [], mcpServers: [], close() {} };
  try {
    ext = await X.buildExtensions({ skillsDir, pluginsDir, state: extState, mode: cfg.mode, fetchImpl: fetch });
  } catch (err) {
    onEvent?.({ t: 'note', text: 'Extensions could not load: ' + err.message });
  }
  for (const er of ext.errors) onEvent?.({ t: 'note', text: `Connector "${er.server}" is unavailable: ${er.error}` });

  const d = createDispatcher({
    root: realRoot, mode: cfg.mode, autoApprove: cfg.autoApprove,
    desktop: cfg.desktop, confirm, log,
    extraTools: [
      {
        name: 'ask_user', readOnly: true, auto: true,
        description: 'Ask the user to choose between options when a decision is theirs.',
        parameters: {
          type: 'object',
          properties: {
            question: { type: 'string', description: 'The question to show.' },
            options: { type: 'array', items: { type: 'string' }, description: '2-6 short choices.' }
          },
          required: ['question', 'options']
        },
        run: async ({ question, options }) => {
          if (typeof question !== 'string' || !question.trim()) throw new Error('question is required');
          if (!Array.isArray(options) || options.length < 2 || options.length > 6 || options.some(o => typeof o !== 'string' || !o.trim() || o.length > 200)) throw new Error('options must be 2-6 non-empty strings (max 200 chars each)');
          const c = await choose({ question: question.slice(0, 500), options });
          if (c == null) throw new Error('The user did not answer.');
          return { ok: true, choice: c.slice(0, 2000) };
        }
      },
      ...ext.tools
    ]
  });

  const system = buildSystemPrompt({
    workspaceName: path.basename(d.root),
    mode: cfg.mode,
    desktop: cfg.desktop,
    skills: ext.skills,
    mcpServers: ext.mcpServers,
    projectNotes: readProjectNotes(realRoot)
  });

  const chat = makeChat(p, { effort });
  const out = await runAgent({
    chat, system, task, history: (history || []).filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string'),
    dispatch: d.dispatch, tools: d.tools, signal: undefined, onEvent
  });

  ext.close();
  return out;
}

/* ------------------------------------------------------------------ */
/*  Chat (no tools)                                                   */
/* ------------------------------------------------------------------ */
async function runChatCLI({ p, messages, system, effort, onEvent }) {
  const chat = makeChat(p, { effort });
  const r = await chat(messages, [], undefined);
  onEvent?.({ t: 'delta', v: r.text || '' });
  onEvent?.({ t: 'done' });
  return r;
}

/* ------------------------------------------------------------------ */
/*  Interactive readline loop                                         */
/* ------------------------------------------------------------------ */
async function interactiveLoop({ root, p, mode, autoApprove, desktop, effort }) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '\x1b[32m>\x1b[0m ' });
  const data = readProjectData(root || process.cwd());
  let history = Array.isArray(data.messages) ? data.messages : [];

  const label = root ? `workspace: ${root}` : 'chat mode (no workspace)';
  console.log(`LiteCode CLI — ${label}\nType your message. Ctrl+C to exit.\n`);

  rl.on('line', async (line) => {
    const text = line.trim();
    if (!text) { rl.prompt(); return; }

    history.push({ role: 'user', content: text });

    if (mode === 'chat') {
      const msgs = history.map(m => ({ role: m.role, content: m.content }));
      process.stdout.write('\nAssistant: ');
      try {
        const r = await runChatCLI({ p, messages: msgs, system: '', effort,
          onEvent: (e) => { if (e.t === 'delta') process.stdout.write(e.v); }
        });
        process.stdout.write('\n\n');
        history.push({ role: 'assistant', content: r.text || '' });
      } catch (err) {
        process.stdout.write(`\n[Error] ${err.message}\n\n`);
      }
    } else {
      if (!root) {
        process.stdout.write('\n[Error] Agent mode requires --root <workspace>\n\n');
        rl.prompt();
        return;
      }
      process.stdout.write('\nAgent: \n');
      try {
        const out = await runAgentCLI({
          root, p, task: text, history, mode, autoApprove, desktop, effort,
          onEvent: (e) => {
            if (e.t === 'note') process.stdout.write(`  [note] ${e.text}\n`);
            if (e.t === 'call') process.stdout.write(`  → ${e.name} ${JSON.stringify(e.args).slice(0, 120)}\n`);
            if (e.t === 'result') process.stdout.write(`  ← ${e.name}: ${e.ok ? 'ok' : 'error: ' + (e.error || '')}\n`);
          }
        });
        process.stdout.write(`\n${out.text || '(done)'}\n\n`);
        history.push({ role: 'assistant', content: out.text || '' });
      } catch (err) {
        process.stdout.write(`\n[Error] ${err.message}\n\n`);
      }
    }

    // Persist per-project history
    const saveRoot = root || process.cwd();
    try { writeProjectData(saveRoot, { messages: history.slice(-100) }); } catch {}

    rl.prompt();
  });

  rl.on('close', () => { process.exit(0); });
  rl.prompt();
}

/* ------------------------------------------------------------------ */
/*  Entry point                                                       */
/* ------------------------------------------------------------------ */
function main() {
  const args = parseArgs(process.argv.slice(2));
  const p = buildProvider(args);

  // Resolve workspace root: --root flag, else cwd if it has .litecode/, else none
  let root = args.root;
  if (!root) {
    const cwd = process.cwd();
    if (fs.existsSync(path.join(cwd, '.litecode'))) root = cwd;
  }

  const mode = args.mode || (root ? 'agent' : 'chat');

  if (args.interactive || !args.task) {
    interactiveLoop({ root, p, mode, autoApprove: args.autoApprove, desktop: args.desktop, effort: args.effort });
  } else {
    // Single-shot, then exit
    const run = async () => {
      if (root) {
        const out = await runAgentCLI({
          root, p, task: args.task, history: [], mode,
          autoApprove: args.autoApprove, desktop: args.desktop, effort: args.effort,
          onEvent: (e) => {
            if (e.t === 'note') process.stderr.write(`[note] ${e.text}\n`);
            if (e.t === 'call') process.stderr.write(`→ ${e.name} ${JSON.stringify(e.args).slice(0, 120)}\n`);
            if (e.t === 'result') process.stderr.write(`← ${e.name}: ${e.ok ? 'ok' : 'error: ' + (e.error || '')}\n`);
          }
        });
        console.log(out.text || '(done)');
      } else {
        const messages = [{ role: 'user', content: args.task }];
        const r = await runChatCLI({ p, messages, system: '', effort: args.effort,
          onEvent: (e) => { if (e.t === 'delta') process.stdout.write(e.v); }
        });
        console.log(r.text || '(no response)');
      }
    };
    run().catch(err => {
      process.stderr.write('Error: ' + err.message + '\n');
      process.exit(1);
    });
  }
}

main();
