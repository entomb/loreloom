Skills are reusable `SKILL.md` instruction bundles—such as a house style guide or technical editing rubric—that you can enable globally or invoke on a specific chat turn with `$`.

## Where Loreloom discovers skills

Open **Settings → Skills** to see every discovered skill grouped by source:

- **Installed (Loreloom-managed):** `~/.config/loreloom/skills/` (respecting `$XDG_CONFIG_HOME`). These can be installed and removed directly from Settings.
- **Workspace:** `<workspace>/.loreloom/skills/` and `<workspace>/.agents/skills/`. Read-only in Settings and disabled by default so untrusted folders never inject prompts automatically.
- **Local Auto-Discovered Skills:** `~/.agents/skills`, `~/.config/opencode/skills`, `~/.claude/skills`, and `~/.gemini/config/skills`. Collapsed and off by default.

## Install from skills.sh

1. Open **Settings → Skills** and look under **Discover on skills.sh**.
2. Search by keyword (or click a quick chip such as **anti ai**, **writing**, **copywriting**, **editorial**, or **markdown**).
3. Click **Install** on a result. Loreloom validates the `SKILL.md` package safely, copies it into `~/.config/loreloom/skills/`, and enables it.

## Enable, preview, and use in chat

- Toggle the switch on any skill row to enable or disable it. Enabled skills are included in chat turns (within the turn prompt budget; the agent can call `read_skill` if a long skill body is truncated).
- Click **Preview SKILL.md** on any row to inspect its instructions before turning it on.
- Click the trash icon on **Installed** skills to remove them. Workspace and local skills are managed on disk.
- In the chat composer, type `$` to pick from your enabled skills and prioritize that skill on the current turn.

> **Tip:** Disabled skills are hidden from `$` autocomplete and blocked from `read_skill`. See [Agent permissions](agent-permissions.md).
