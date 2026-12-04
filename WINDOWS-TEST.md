# Windows test checklist

LiteCode was developed and tested on Linux. Please run through this once on Windows 10/11 and report anything that fails (copy the error text).

1. Double-click `litecode.exe`: a LiteCode window opens (no black console window behind it). If nothing opens, run `litecode-cli.exe --tui` and tell me what it says.
2. Close the window: the app quits (check Task Manager: no leftover `litecode.exe` after ~30 s).
3. First run: it asks for a data folder, then Settings → Providers → Add (try Test).
4. Ask a question in Chat mode (`/mode chat`): you get an answer.
5. Agent mode in a test folder: "create hello.txt with the text hi". You get an approval prompt with a diff/preview; `y` creates the file; `/undo` removes it.
6. Ask it to run `Get-ChildItem` (PowerShell): approve, see the output.
7. The sidebar lists chats; Ctrl+B hides it; light/dark theme and accent colour change in Settings → Appearance.
8. Start a long task and press the stop button or **Esc**: it stops.
9. Type `@` in the box: files from the folder are suggested.
10. Settings → Connectors → GitHub (remote) → paste a token → it should say "Connected" with a tool count.
11. Both exes show the `<>` icon in Explorer and the taskbar.
12. SmartScreen may warn the first time (unsigned): "More info" → "Run anyway".

## New in this version

12. Attach a screenshot and ask "what is in this image?" (needs a vision model). Attach a `.zip`: the agent should be able to list it.
13. Ask: "Use a sub-agent to find every TODO in the project and report back." A "Sub-agent" line appears and finishes with a report.
14. After an edit, the "1 file changed" bar appears; Review shows the diff; Undo restores the file.
15. Set a tiny spend limit (Settings → General, tokens 2000): the agent stops with a notice.
16. Ctrl+K searches chats, Ctrl+/ shows shortcuts; Retry and Edit prompt work under the last answer.
17. If you set up signing: right-click `litecode.exe` → Properties → Digital Signatures tab shows your certificate.

## New in this version (part 2)

18. Send a normal question: the answer should appear word by word, with "Thinking" shown first on models that think.
19. Make the agent edit a file; on the approval card click "Always allow edits in …". Ask again: no card. Settings → Permissions lists the rule.
20. In a Git folder, the line "Checkpoint saved" appears before edits. ✦ menu → Checkpoints… → Restore… previews and restores. (Windows needs Git for Windows installed.)
21. Ask it to run `ping -n 20 127.0.0.1` (or any slow command): output streams in, "Stop command" ends only that command.
22. While it is working, type another message and press Enter: it shows as "Queued" and runs after. Right-click-free chat menu: hover a chat → ⋯ → Rename / Pin / Fork.
23. Set a provider's Context window to 8000 and have a long chat: a "Compacted automatically" line appears instead of an error.
