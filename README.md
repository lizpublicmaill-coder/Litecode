# LiteCode
Lightweight multi-provider AI chat desktop app. No agent, no tools — just your API keys.

## Download (no setup)
Go to the **Actions** tab → latest "Build Windows exe" run → download the `LiteCode-portable` artifact.
Or push a tag (`git tag v1.0.0 && git push --tags`) and the .exe is attached to a **Release**.

## Android app
Go to **Actions** → latest "Build Android APK" run → download `LiteCode-android` (unzip it to get `LiteCode.apk`), copy it to your phone and install it (allow "install unknown apps" when asked). A tagged release also attaches `LiteCode.apk`.
Same features as desktop. Chats and keys are stored on the phone. If a provider blocks direct requests, the app falls back to native HTTP (reply appears all at once instead of streaming). To reach Ollama/LM Studio on your PC, use your PC's LAN IP as the Base URL.

## Build locally (Windows, Node.js 18+)
    npm install
    npm run build
Output: dist/LiteCode-1.0.0-portable.exe

Run without building: `npm start`

## Providers
- OpenAI-compatible: OpenAI, OpenRouter, Groq, Together, DeepSeek, Mistral, Ollama, LM Studio...
  Base URL example: https://api.openai.com/v1
- Anthropic: Base URL https://api.anthropic.com
- Google Gemini (native API): Base URL https://generativelanguage.googleapis.com — get a key at aistudio.google.com
- The provider dialog has a **Preset** dropdown (Gemini, OpenAI, Anthropic, OpenRouter, Groq, DeepSeek, Mistral, xAI, Together, Fireworks, Perplexity, Cerebras, NVIDIA, Cohere, Moonshot, Zhipu, SiliconFlow, Ollama, LM Studio). Anything else that speaks the OpenAI format works via a custom URL.

## Agent mode (desktop)
Click **Agent** in the top bar, pick a workspace folder, and choose a permission level (Read-only / Ask before changes / Auto-approve).
The model gets `list`, `read`, `write`, `edit`, `glob`, `grep`, `bash`, `webfetch` as *tool requests*; the app runs them inside your folder
after your approval. See `agent/README.md` for the safety model and its limits. Run the tests with `npm test`.

## Notes
- **Thinking** selector (top bar): Default / Low / Medium / High / Max. Default sends nothing extra. Otherwise it maps to each provider's reasoning setting (OpenAI-style `reasoning_effort`, Anthropic thinking budget, Gemini thinking budget/level). Only use it with models that support reasoning, otherwise the provider may return an error.
- Chats are saved in `%APPDATA%\LiteCode\data.json` by default. Use **📁 Chat folder** in the sidebar to pick another folder (e.g. a synced Dropbox/OneDrive folder); ↺ resets it.
- Attach images with the 📎 button or by pasting. Images are resized to max 1568px and need a vision-capable model.
- "Fetch models" in the provider dialog lists models from the provider's /models endpoint.
- Markdown: headings, lists, bold/italic, inline code, code blocks (with Copy), links. Tables are not rendered.
- API keys are stored locally in the app's data folder (data.json), never uploaded anywhere except to your chosen provider.

## Renamed from LiteChat
On first launch LiteCode copies your chats and settings from the old `%APPDATA%\LiteChat` folder (the old folder is left untouched).
