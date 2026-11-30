# Agent tool layer (main process)

The model never touches the disk. It can only *request* tool calls; `agent/tools.js` validates, confirms,
executes and redacts them inside the Electron **main process** (the renderer has no fs/shell access).

| File | Role |
|---|---|
| `workspace.js` | Path confinement: rejects absolute paths, `..`, NUL, `~`, and anything whose `realpath` leaves the workspace (symlinks, dangling symlinks, new files under escaping dirs). Writes into `.git/` are refused. |
| `tools.js` | JSON schemas + one `dispatch(call)` for `list read write edit glob grep bash webfetch`. Always returns `{ok:true,…}` or `{ok:false,error}`. |
| `bashguard.js` | Detects `rm -rf /`·`~`, fork bombs, `dd of=/dev/…`, `mkfs`, `chmod -R 777 /`, force-push to protected branches, Windows drive wipes. |
| `redact.js` | Redacts AWS/OpenAI/Anthropic/Google/GitHub/Slack/JWT/Bearer tokens, private keys, `password=…`-style values, and every value in `.env*` files. |
| `models.js` | Tool-calling adapters for OpenAI-compatible, Anthropic and Gemini. |
| `loop.js` | `runAgent`: `messages=[system,user]` → `chat()` → run tool calls → append results → repeat until plain text (step limit 40). |
| `ipc.js` | IPC: workspace picker, config, run/stop, approval round trip, JSONL log (`agent-log.jsonl` in the app data folder). |

## Shells
`bash` takes an optional `shell`: `powershell`, `cmd` or `bash`. On Windows the default is **PowerShell** (`powershell.exe`, run with `-NoProfile -NonInteractive` and an encoded command, so quoting never breaks); elsewhere it is the system shell. The same approval dialog and dangerous-command guard apply to every shell. The guard also flags PowerShell-specific cases: `Format-Volume`, `Clear-Disk`, `Restart-Computer`/`Stop-Computer`, `Set-ExecutionPolicy`, `irm … | iex`, recursive deletes of your home or Windows folders.

## Computer control (Windows, off by default)
Turn on **Computer: ask each time / automatic** in the Agent bar. `desktop.js` adds `windows`, `screenshot`, `mouse`, `type_text`, `press_keys`, `launch`, `focus_window`, `close_window`, `clipboard`, all run through PowerShell in the main process.
- **Ask**: one prompt per task to let the agent see the screen; every click, keystroke, launch, close and clipboard write asks first.
- **Automatic**: no prompts. This is separate from the file "Auto-approve" setting. Press **Stop** to halt immediately.
- Screenshots are downscaled (max 1280px) and sent to your AI provider, so you need a **vision-capable model**. Only the 2 newest screenshots are kept in context. Mouse coordinates are pixels of the latest screenshot and are mapped back to real screen positions.
- Not available in read-only mode, on non-Windows systems or on Android. 300 actions max per task. The Windows key is not supported.
- Limits: it can operate any app you can, so it can sidestep the shell guard (e.g. by typing into a terminal). Use "ask each time" unless you are watching.

## Connectors (MCP), skills, plugins (desktop)
Settings → **Connectors / Skills / Plugins**. All of it is used by Agent mode and nothing runs until you enable it.
- **Connectors**: `mcp.js` is a small MCP client (stdio and Streamable HTTP, tools only). Each enabled server is started at the beginning of an agent run and stopped at the end; its tools appear as `mcp_<server>_<tool>`. Servers get only a minimal environment plus the variables you set for that connector. **Every MCP call asks for approval**, even with file Auto-approve, unless you untick "Ask before each tool call" for that connector. Output is redacted and untrusted. Not available in read-only mode.
- **Skills**: folders with `SKILL.md` (`name`/`description` frontmatter + instructions). The model sees only names and descriptions and calls the read-only `skill` tool to load one (and its supporting files, confined to the skill folder). Create them in the app or import a folder.
- **Plugins**: a folder with `plugin.json` (or `.claude-plugin/plugin.json`), `skills/*/SKILL.md` and/or `.mcp.json`. Install copies it (symlinks skipped) into the app data folder. Plugin skills are on by default; **plugin connectors stay off until you tick each one**, and the exact command is shown. `${CLAUDE_PLUGIN_ROOT}` is supported in `.mcp.json`.
- Limits: tools only (no MCP resources/prompts/sampling, no OAuth login: pass tokens as headers or env), HTTP replies are read after the server finishes each response, a stdio connector runs a program as you, so only add ones you trust. Gemini gets a simplified copy of tool schemas.

## Asking you to choose
The agent has an `ask_user` tool (available in every mode, no approval needed). It shows a card in the chat with 2-6 options (click one or press 1-6), a box for your own answer, and Skip. Your choice goes back to the model and is noted in the transcript.

## Modes (Agent bar in the UI; saved in `config.json`)
- **Read-only** – only `list read glob grep` are offered *and* enforced by the dispatcher.
- **Ask before changes** (default) – every `write`, `edit`, `bash`, `webfetch` shows an approval dialog.
- **Auto-approve** – skips those prompts. Dangerous shell commands **still ask**, every time.

## Tests
`npm test` (Node ≥ 20, no dependencies). Covers traversal/symlink escapes, overwrite confirmation, non-unique edits,
create/read/list/glob/grep round trip (JS and ripgrep engines), read-only mode, bash guard, env isolation, timeouts,
redaction, logging, webfetch SSRF guards, provider adapters, the agent loop, and the full IPC flow.

## Honest limits
- `bash` is **not a sandbox**. After you approve, a command runs as you and can touch anything you can; the guard is a
  heuristic that catches obvious cases only. Keep the default "Ask" mode unless you trust the task.
- Redaction is best-effort pattern matching; unusual secret formats can slip through.
- Path checks use `realpath` at call time; a process racing to swap a directory for a symlink between check and use is out of scope.
- `bash` receives only a small allow-list of environment variables (no API keys); the model can still print those few (e.g. `PATH`).
- `grep` uses `rg` if it is installed (not bundled) and falls back to a built-in JS regex search.
- Agent mode is desktop-only; the Android build hides it.
