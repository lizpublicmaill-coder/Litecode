# LiteCode

A lightweight AI coding agent as a real desktop app. One `litecode.exe`: double-click it and a window opens (no Electron, no Tauri, no installer). It talks to the AI provider of your choice and can read, edit and run things in your project folder, always asking first.

## What you get

- **A chat window like OpenCode's**: sidebar with saved chats, tool calls grouped as `Used 9 Shell, Read`, collapsible thoughts, question cards, a token and cost counter, and a composer with **Build / Plan / Chat**, model and thinking-level menus.
- **Approvals with a diff**: every file edit, command or web fetch shows an Allow / Always allow / Deny card; edits show a red/green diff.
- **Providers**: OpenAI-compatible (OpenAI, OpenRouter, Groq, Ollama, anything with a `/v1` API), Anthropic and Gemini. Pick models from the provider's own list. Optional prices give a cost estimate.
- **Connectors, skills, plugins**: MCP servers (GitHub presets built in), `SKILL.md` skills, plugin bundles: all in Settings.
- **Attachments**: click the paperclip, drag files in, or paste them (txt, code, zip, images, PDFs… up to 500 MB). They are saved in `.litecode/uploads` in your folder; small text files are shown to the model directly, others (zip, binaries) it inspects with its tools.
- **Streaming**: replies and the model's thinking appear word by word. If a provider does not support streaming, LiteCode silently falls back to waiting for the full reply.
- **Saved permissions**: the approval card has an "Always allow…" button for that exact command, folder of edits, website or connector tool. Rules live in Settings → Permissions (you can add prefix rules like `npm test *`). Dangerous commands always ask.
- **Long chats**: LiteCode compacts the conversation by itself when it nears the model's context window (set the window per provider, default 128k), before a message and in the middle of a long task. Turn it off in Settings → General.
- **Git checkpoints**: before the agent edits anything, a snapshot of your whole project (new files included, `.gitignore` respected) is saved in a hidden Git ref. It never touches your branch, staged files or working files. Restore from "Checkpoints…" in the ✦ menu; a restore saves your current state first, so it can be undone. Needs Git installed and the folder inside a Git repo.
- **Chats**: rename (double-click), pin, fork, search. Type while the agent is working and your message is queued and runs next; Stop clears the queue.
- **Live shell output**: command output streams into the chat while it runs, with a "Stop command" button that stops just that command and lets the agent carry on.
- **Sub-agents**: the agent can hand a job to a sub-agent (`task` tool) that works in its own fresh context and reports back. *Explore* sub-agents are read-only; *general* ones can edit, with the same approval cards. They show as a "Sub-agent" line you can expand. They cannot start further sub-agents.
- **Images and PDFs**: attached images (png, jpg, gif, webp) are sent to the model as pictures, and PDFs go straight to Anthropic and Gemini models. Whether the model can actually use them depends on the model you picked (it needs vision support).
- **Review changes**: after a task, a "N files changed" bar lets you review every diff and undo single files or everything.
- **Retry / Edit prompt / Copy** under the last answer; **chat search** in the sidebar (Ctrl+K); **spend limit** per chat in Settings → General; **shortcuts** list on Ctrl+/; an **update notice** when a newer GitHub release exists (Settings → General to turn off).
- **Also**: `/undo` agent file changes, `/compact` long chats, `/export` to Markdown, `@file` mentions, `AGENTS.md` project instructions, light/dark themes with accent colours, computer control on Windows (off by default).

## How it works

LiteCode is a normal desktop app (Electron): its own window, taskbar icon and installer, no browser involved. Inside the app the agent talks to a private server that only listens on `127.0.0.1` and needs a secret that only the app window knows, so other programs and web pages cannot drive it.

- **Preview**: the monitor button in the top bar (Ctrl+Shift+V) shows your website next to the chat. It serves the HTML files in your folder, or any dev server you start (type a port such as 5173; hot reload works). Desktop / tablet / phone sizes, auto-reload after the agent finishes. The previewed page runs on its own isolated address and cannot reach LiteCode.
- **Servers** (sidebar → Servers): work on a Linux/macOS server over SSH, like a cloud workspace. LiteCode copies itself to the server, starts there, and opens a second window through an SSH tunnel; the agent edits files and runs builds on the server. Needs Node.js 18+ on the server and key-based SSH login (no passwords).

## Power features

- **Tidy and check edits**: after the agent writes a file, LiteCode runs your project's formatter if installed (Prettier with a config, gofmt, ruff, rustfmt) and checks for errors (JS/JSON syntax, Python syntax, TypeScript with the project's own `tsc`). Problems go straight back to the agent so it fixes them. This is a quick check, not a full language server. Turn it off in Settings → General.
- **Edit any prompt**: hover one of your messages and press Edit (under the bubble). The old answer stays as another version; flip between them with the ‹ 2/3 › arrows. (Prompts from before a chat compaction cannot be edited.)
- **Undo / redo**: `/undo` and `/redo` for the agent's file changes.
- **Your own slash commands**: put `review.md` in `<project>/.litecode/commands/` (or in LiteCode's data folder `commands/` for all projects). `/review src/a.js` sends the file's text, with `$ARGUMENTS` replaced. An optional `description:` line sits between `---` lines at the top.
- **Your own agents**: `<project>/.litecode/agents/reviewer.md` (same format, plus `mode: readonly` or `mode: general`). The main agent can hand jobs to it.
- **Hooks**: in `config.json` in LiteCode's data folder, `"hooks": { "afterEdit": "prettier --write \"$LITECODE_FILE\"", "onFinish": "notify-send done" }`. Commands run with `LITECODE_FILE`, `LITECODE_REL` and `LITECODE_ROOT` set. Hooks are read only from that global file, never from a project folder, so opening someone else's repo cannot run code.
- **Two chats at once**: menu → New window (Ctrl+Shift+N) or `/window` opens an independent window with its own chat and its own running task.
- **Share a chat**: `/share` saves the chat as a single web page file you can send (secrets are masked). It does not upload anything.
- **Headless mode**: `litecode --serve [folder] [--port N]` runs the agent with no window, on 127.0.0.1 only, and prints a token. Call the JSON API with `Authorization: Bearer <token>` and `x-lc: 1` on POSTs (see `cli/serve.js` for the calls).
- **More providers**: presets for DeepSeek, Mistral, xAI, Together, Fireworks, Cerebras, Moonshot (Kimi) and LM Studio, plus Custom for anything OpenAI-compatible.
- **GitHub agent**: `examples/litecode-github-agent.yml` lets people with write access comment `/litecode …` on an issue to get a pull request. Not tested against a live repo.

## Files you get from the build

- **Build LiteCode app** workflow (`desktop.yml`): `LiteCode-<version>-x64.exe` (installer with Start menu and desktop shortcut).
- **Build terminal exe** workflow (`cli.yml`): `litecode-cli.exe`, the same agent in a terminal (`litecode --tui` from source).

## Use

```
LiteCode.exe                 # app window, last folder (or pick one in the app)
LiteCode.exe C:\my\project   # open a specific folder
litecode-cli.exe -p "fix the failing test" -y   # one task in a terminal, then exit
```

First run asks where to keep data, then helps you add a provider (key stored on your computer; environment variables such as `ANTHROPIC_API_KEY` also work).

## Build

Push to GitHub: the **Build LiteCode app** workflow (Windows runner) produces the installer under Actions → Artifacts (and as release files when you push a `v*` tag). Locally: `npm install && npm test`, then `npm run dist:desktop` (app) or `npm run build` (terminal exe), or `npm run desktop` / `npm start` to run from source.

See `WINDOWS-TEST.md` for a checklist to run on Windows.

## Signing the exe (optional, removes the "Unknown publisher" warning over time)

Unsigned exes work, but Windows SmartScreen shows "Windows protected your PC" → **More info → Run anyway**. To sign them in the GitHub build you need a code-signing certificate (a `.pfx` file) from a certificate authority. Then:

1. Encode it: `[Convert]::ToBase64String([IO.File]::ReadAllBytes('cert.pfx')) | Set-Clipboard` (PowerShell).
2. In your GitHub repo: Settings → Secrets and variables → Actions → add `WINDOWS_CERT_BASE64` (that text) and `WINDOWS_CERT_PASSWORD`.
3. Push again. The workflow signs both exes with SHA-256 and a timestamp, test-starts them, and keeps the unsigned file if signing broke one. Without the secrets this step is skipped.

Locally on Windows (needs the Windows SDK): `$env:CERT_FILE='C:\path\cert.pfx'; $env:CERT_PASSWORD='...'; pwsh scripts/sign.ps1`.

Notes: a normal certificate still needs some download reputation before SmartScreen stops warning; EV certificates and cloud signing services such as Azure Trusted Signing get there faster but have their own sign-up rules. Each release also ships `SHA256SUMS.txt` so people can verify the download.

## Long thinking

Slow reasoning models can stay quiet for many minutes. LiteCode waits (it has no 5-minute limit like a normal web request). After 5 minutes of silence it shows "Keep waiting / Stop" while the model keeps working; it only gives up by itself after 30 minutes of total silence. Change the times with `stallMinutes` and `maxWaitMinutes` in `config.json`.
