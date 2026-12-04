AI chat and edit proposals in Loreloom run through OpenCode, a local command-line tool that you install yourself. Loreloom connects to the OpenCode binary on your machine and uses the providers and models you already set up there.

OpenCode is optional. Without it, editing, Blueprints, history, search, and themes all still work.

## 1. Install OpenCode

Loreloom needs OpenCode v2 or newer. In a terminal:

```bash
curl -fsSL https://opencode.ai/install | bash
```

On Windows:

```powershell
npm install -g @opencode/cli
```

Confirm it runs with `opencode --version`.

## 2. Sign in to a provider

```bash
opencode auth login
```

Follow the prompts to add a provider such as Anthropic, OpenAI, or Google. OpenCode stores the keys. Loreloom never sees them.

## 3. Connect Loreloom

Loreloom looks for `opencode` on your `PATH` when it starts. If chat shows **OpenCode setup required**, the setup card lists the commands above and has a **Retry OpenCode connection** button.

Open **Settings → AI & Providers** to check the connection. The status row shows the OpenCode version and whether it is running. Click **Reconnect** after installing OpenCode or signing in to a provider.

## Choose what Loreloom can use

- **Providers**: switch providers on or off. Only enabled providers appear in the model picker.
- **Default Model**: the model new chat sessions use. Leave it on **Auto (Recommended)** to let OpenCode choose.
- **Pinned Models**: keep the models you use most at the top of the model picker.
- **Writing Instructions**: notes added to every chat turn, such as "Use British spelling".
- **Fetch model metadata from models.dev**: off by default. Turn it on to add release dates, pricing, and context limits to the model picker. It contacts models.dev.

## If Loreloom cannot find OpenCode

- Make sure `opencode --version` works from the same place you launched Loreloom.
- Set **OPENCODE_BIN Override** under **Advanced Connection & MCP** to the full path of the binary, for example `/usr/local/bin/opencode`.
- To use an OpenCode server that is already running, set **OPENCODE_URL Override** there, or set the `OPENCODE_URL` environment variable before starting Loreloom.
- If no providers are listed, run `opencode auth login` and then click **Reconnect**.

> **Note:** On Windows, AI features need OpenCode installed in the same place Loreloom runs: on Windows itself, or inside the WSL distribution when you use a WSL backend.
