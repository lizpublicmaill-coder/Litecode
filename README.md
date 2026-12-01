# LiteCode

The same agent, in your terminal: `litecode.exe` is one file, no installer, no browser engine.

```
litecode                 # work in the current folder
litecode C:\my\project   # or pick a folder
litecode -p "fix the failing test" -y   # one task, then exit
```

First run asks where to keep LiteCode's data, then for a provider and API key (or set `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, ...).

**What is in it**
- Full-screen UI with a chat sidebar (saved chats, `Ctrl+B` to hide), mouse-wheel scrolling, themes (`/theme`), and a simple view (`/view simple`).
- `/settings`: providers (add, test, switch), connectors (GitHub presets, custom MCP servers), skills, plugins, appearance, computer control (Windows), data folder.
- Quick switches: `Ctrl+O` mode (Agent / Plan / Chat), `Ctrl+P` provider, `Ctrl+T` thinking level.
- Thinking shown dimmed, tool calls as `● tool ✓`, the agent can ask you to pick an option, edits and commands ask for approval (`y` / `n` / `a`).
- Approvals show a line diff (red/green) for edits and overwrites. Prompt history survives restarts (Up/Down); multi-line paste stays one message.
- `/tokens` shows token use of the chat (also in the header); `/export [file]` saves the chat as Markdown into the working folder.
- `/undo` reverts the agent's last file change (repeatable; shell commands are not covered). `/model` lists the provider's models to pick from.
- `/new`, `/chats` for new and saved chats. `AGENTS.md` in the folder is read as project instructions.
- `Esc` or `Ctrl+C` stops a running task. `--plain` gives a simple line mode; `-p "task" [-y]` runs one task and exits.

Type `/help` for everything. Build the exe with the GitHub Actions workflow "Build terminal exe" (or `npm run build`, Node 22).

See WINDOWS-TEST.md for a short checklist to run on Windows.
