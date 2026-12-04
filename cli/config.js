'use strict';
// Settings for the terminal app: ~/.litecode/config.json (override the folder with LITECODE_HOME).
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_HOME = () => path.join(os.homedir(), '.litecode');
const pointer = () => path.join(os.homedir(), '.litecode-location');   // remembers a custom data folder
const home = () => {
  if (process.env.LITECODE_HOME) return process.env.LITECODE_HOME;
  try { const p = fs.readFileSync(pointer(), 'utf8').trim(); if (p) return p; } catch {}
  return DEFAULT_HOME();
};
/** True when the user has never chosen a data folder and none exists yet (first run). */
const needsDataFolder = () => { if (process.env.LITECODE_HOME) return false; try { fs.accessSync(pointer()); return false; } catch {} try { fs.accessSync(path.join(DEFAULT_HOME(), 'config.json')); return false; } catch {} return true; };
function setHome(dir) {
  dir = path.resolve(dir.replace(/^~(?=$|[\\/])/, os.homedir()));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(pointer(), dir);
  return dir;
}
const file = () => path.join(home(), 'config.json');

const PRESETS = {
  openai:     { name: 'OpenAI',     type: 'openai',    baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1' },
  anthropic:  { name: 'Anthropic',  type: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5' },
  gemini:     { name: 'Gemini',     type: 'gemini',    baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-flash' },
  openrouter: { name: 'OpenRouter', type: 'openai',    baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4.5' },
  groq:       { name: 'Groq',       type: 'openai',    baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  ollama:     { name: 'Ollama',     type: 'openai',    baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5-coder' },
  deepseek:   { name: 'DeepSeek',   type: 'openai',    baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  mistral:    { name: 'Mistral',    type: 'openai',    baseUrl: 'https://api.mistral.ai/v1', model: 'codestral-latest' },
  xai:        { name: 'xAI',        type: 'openai',    baseUrl: 'https://api.x.ai/v1', model: 'grok-4' },
  together:   { name: 'Together',   type: 'openai',    baseUrl: 'https://api.together.xyz/v1', model: 'Qwen/Qwen2.5-Coder-32B-Instruct' },
  fireworks:  { name: 'Fireworks',  type: 'openai',    baseUrl: 'https://api.fireworks.ai/inference/v1', model: 'accounts/fireworks/models/qwen2p5-coder-32b-instruct' },
  cerebras:   { name: 'Cerebras',   type: 'openai',    baseUrl: 'https://api.cerebras.ai/v1', model: 'qwen-3-coder-480b' },
  moonshot:   { name: 'Moonshot (Kimi)', type: 'openai', baseUrl: 'https://api.moonshot.ai/v1', model: 'kimi-k2-0905-preview' },
  lmstudio:   { name: 'LM Studio',  type: 'openai',    baseUrl: 'http://localhost:1234/v1', model: '' },
  custom:     { name: 'Custom',     type: 'openai',    baseUrl: '', model: '' },
};
const ENV_KEYS = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY', openrouter: 'OPENROUTER_API_KEY', groq: 'GROQ_API_KEY', deepseek: 'DEEPSEEK_API_KEY', mistral: 'MISTRAL_API_KEY', xai: 'XAI_API_KEY', together: 'TOGETHER_API_KEY', fireworks: 'FIREWORKS_API_KEY', cerebras: 'CEREBRAS_API_KEY', moonshot: 'MOONSHOT_API_KEY' };

const GITHUB = (token) => ({ name: 'GitHub', type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer ' + token }, ask: true, enabled: true });

const defaults = () => ({ providers: [], servers: [], active: 0, mode: 'agent', effort: 'auto', autoApprove: false, mcp: [], theme: 'purple', appearance: 'dark', accent: 'purple', recent: [], limit: { cost: 0, tokens: 0 }, checkUpdates: true, rules: [], autoCompact: true, autoCheckpoint: true, view: 'full', sidebar: true, desktop: 'off', ext: { skillsOff: [], plugins: {} } });

function load() {
  try { return { ...defaults(), ...JSON.parse(fs.readFileSync(file(), 'utf8')) }; } catch { return defaults(); }
}
function save(cfg) {
  fs.mkdirSync(home(), { recursive: true });
  const tmp = file() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });   // holds API keys: owner-only where the OS supports it
  fs.renameSync(tmp, file());
}
/** The provider to use: the active one, with an API key from the environment if none is stored. */
function activeProvider(cfg) {
  const p = cfg.providers[cfg.active] || cfg.providers[0];
  if (!p) return null;
  if (p.apiKey) return p;
  const k = Object.entries(PRESETS).find(([, v]) => v.baseUrl === p.baseUrl);
  const env = k && ENV_KEYS[k[0]] && process.env[ENV_KEYS[k[0]]];
  return env ? { ...p, apiKey: env } : p;
}

const CONNECTOR_PRESETS = {
  'GitHub (remote, recommended)': { name: 'GitHub', type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer TOKEN' }, secret: 'headers.Authorization', hint: 'Create a token at github.com/settings/tokens (fine-grained, only the repos you need).' },
  'GitHub (local, needs Node.js)': { name: 'GitHub', type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'TOKEN' }, secret: 'env.GITHUB_PERSONAL_ACCESS_TOKEN', hint: 'Classic token with the repo scope works best.' },
  'GitHub (local, needs Docker)': { name: 'GitHub', type: 'stdio', command: 'docker', args: ['run', '-i', '--rm', '-e', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'ghcr.io/github/github-mcp-server'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'TOKEN' }, secret: 'env.GITHUB_PERSONAL_ACCESS_TOKEN', hint: 'Docker Desktop must be running.' },
};

module.exports = { defaults, CONNECTOR_PRESETS, needsDataFolder, setHome, DEFAULT_HOME, home, file, load, save, activeProvider, PRESETS, GITHUB };
