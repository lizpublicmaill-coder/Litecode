# Windows test checklist

LiteCode was developed and tested on Linux. Please run through this once on Windows 10/11 and report anything that fails (copy the error text).

1. `litecode.exe --version` prints a version number.
2. Double-click it, or run `litecode` in **Windows Terminal** or **PowerShell**: the full-screen UI appears; type `/exit` and your terminal looks normal again.
3. First run: it asks for a data folder, then a provider and key. `/provider` lists the provider.
4. Ask a question in Chat mode (`/mode chat`): you get an answer.
5. Agent mode in a test folder: "create hello.txt with the text hi". You get an approval prompt with a diff/preview; `y` creates the file; `/undo` removes it.
6. Ask it to run `Get-ChildItem` (PowerShell): approve, see the output.
7. Mouse wheel scrolls the conversation; PgUp/PgDn too; Ctrl+B hides the sidebar.
8. Start a long task and press **Esc** and **Ctrl+C**: it stops.
9. Paste a few lines at once: it stays one message.
10. `/settings` → Connectors → add GitHub → test connection (needs a token).
11. The exe shows the `<>` icon in Explorer.
12. SmartScreen may warn the first time (unsigned): "More info" → "Run anyway".
