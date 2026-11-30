<p align="center"><img src="assets/logo.png" alt="LiteCode" width="220"></p>

# LiteCode

A lightweight AI chat app that works with **any provider you have a key for**, and can optionally act as a **local coding agent** that works inside a folder you choose. No account, no server, no telemetry: your keys and chats stay on your device.

## What it does

- **Chat with any model.** Add as many providers as you like and switch between them from the top bar.
- **Optional coding agent.** Turn on Agent mode and the model can explore and change the files in one folder you pick, always under your control.
- **Stays out of your way.** A simple interface, a collapsible sidebar and themes you can change.

## Providers

Works with OpenAI-compatible APIs, Anthropic and Google Gemini (native). Built-in presets cover Gemini, OpenAI, Anthropic, OpenRouter, Groq, DeepSeek, Mistral, xAI, Together, Fireworks, Perplexity, Cerebras, NVIDIA NIM, Cohere, Moonshot, Zhipu, SiliconFlow, plus local servers such as Ollama and LM Studio. Any other OpenAI-compatible endpoint can be added by hand.

"Fetch models" loads the list of models from your provider, and the model field is searchable.

## Chat

- Streaming replies with Markdown and copyable code blocks
- Image attachments (attach or paste) for models that support vision
- **Thinking level**: Default, Low, Medium, High or Max, mapped to each provider's own reasoning setting
- Optional system prompt
- Chat history with automatic titles

## Modes

One button at the bottom left of the message box switches the **mode** and the **provider**:

- **Chat**: just talk, no tools.
- **Agent**: works in a folder you choose: reads and edits files and runs PowerShell or other commands, asking before changes.
- **Plan**: a read-only agent that explores and proposes a plan without changing anything.

If the workspace folder contains an `AGENTS.md`, the agent reads it for project conventions such as how to build and test.

## Agent mode

The model never touches your files directly. It can only *ask* for a tool, and the app runs it after checking the request.

| Tool | Purpose |
|---|---|
| `list` | List a folder |
| `read` | Read a file with line numbers |
| `write` | Create or overwrite a file |
| `edit` | Replace exact text in a file |
| `glob` | Find files by pattern |
| `grep` | Search file contents |
| `bash` | Run a command in the workspace using PowerShell (default on Windows), cmd or bash |
| `webfetch` | Fetch a public web page |

**Connectors, skills and plugins (desktop)**

- **Connectors**: add MCP servers (a local command or a remote URL; a GitHub preset is built in, you only add your token) to give the agent more tools. Each call asks for approval, and you can test a connector from Settings.
- **Skills**: reusable instructions the agent loads only when a task needs them. Write your own or import a folder with a `SKILL.md`.
- **Plugins**: install a folder that bundles skills and connectors. Its connectors stay off until you allow each one.

**Computer control (Windows, optional, off by default)**

The agent can also see your screen (screenshots go to your AI provider, so use a vision model), open and close apps and windows, move the mouse, click, type and press shortcuts. Choose **Computer: ask each time** (approve every action) or **automatic** in the Agent bar. Press Stop to halt it at any time.

**Permission modes**

- **Read-only**: only list, read, glob and grep are available.
- **Ask before changes** (default): every write, edit, command and fetch shows an approval dialog.
- **Auto-approve**: skips those prompts, but dangerous commands still ask every time.

**Safety measures**

- Everything is confined to the workspace folder. Absolute paths, `..` and symlinks that leave the folder are rejected, and writes into `.git` are refused.
- Obviously destructive commands are flagged, such as `rm -rf /`, fork bombs, `dd` to a device, `mkfs`, `chmod -R 777 /` and force-pushing to protected branches.
- Secrets in tool output (API keys, tokens, private keys, `.env` values) are redacted before the model sees them.
- Shell commands run with a minimal environment, so your API keys are not exposed.
- Every tool call and result is logged to a local file.

**Limits to know about**

- `bash` is not a sandbox. Once you approve a command, it runs with your own permissions.
- Redaction and the dangerous-command check are pattern-based and best-effort.
- Agent mode is desktop-only and is hidden on Android.

## Appearance

- Presets: LiteCode, Light, Paper, Midnight, Forest, Rose and AMOLED
- **Custom theme**: pick background, text and accent colours and the rest is derived
- Closeable sidebar (button, top-bar icon or `Ctrl+B`), remembered between launches
- On phones the sidebar becomes a slide-in drawer

## Your data

Chats, providers and settings are saved in a folder on your device, and you can point that folder somewhere else (for example a synced folder). API keys are sent only to the provider you configured. Nothing else is uploaded.

## Under the hood

Built with Electron for desktop and Capacitor for Android. The agent layer lives in [`agent/`](agent/README.md) and has an automated test suite (`npm test`).
