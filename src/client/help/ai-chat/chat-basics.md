Each article has its own persistent chat thread backed by a local OpenCode v2 session. Toggle the chat panel with `⌘J` (`Ctrl+J`).

## Start a conversation

Open any `.md` file with OpenCode connected and type in the composer. Press `Enter` to send (`Shift+Enter` or `Ctrl+Enter` for a newline).

On an empty thread, three quick-prompt buttons let you jump straight in: **Outline from context**, **Find gaps in draft**, and **Tighten the opening**.

## Aim the assistant at specific text

- **Highlighted selection:** select prose in **Rich** or **Source** mode and click **Ask AI** or press `⇧⌘L` (`Ctrl+Shift+L`). A `Selection` badge appears above the composer; click its `×` to reset to the whole article.
- **Blueprint sections (`#`):** type `#` in the composer to pick one or more sections from the **Sections** popup. One `#section` targets that section; multiple `#section` chips pass all referenced sections together.
- **Slash commands (`/`):** type `/` at the start of a message for built-in workflows. See [Chat commands](chat-commands.md).
- **Skills (`$`):** type `$` to attach an enabled writing skill. See [Skills](skills.md).

## Pick and pin models

Click the model selector at the bottom-left of the composer to search models (`Search models...`), filter by **All**, **Free**, or **Flash**, and star models to keep them under **Pinned**. Recent models (up to 5) and recommended models appear near the top.

Configure enabled providers, your **Default Model**, and opt-in `models.dev` metadata in **Settings → AI & Providers**. See [Set up AI](set-up-ai.md).

## Stop a turn, switch sessions, or start fresh

- While the assistant is streaming, the send button turns into **Stop generation** to cancel the active turn.
- Click **New chat** in the chat header to start a fresh OpenCode session for the active file while keeping earlier sessions available.
- When an article has more than one saved session, click the **Chat sessions** history icon in the chat header to switch back to a previous thread or delete old ones.
- OpenCode compacts very long threads automatically, and Loreloom shows context usage near the composer with a quick **New session** nudge when a thread grows long.

> **Tip:** Every prose edit the assistant proposes lands in the review queue first. See [Review proposals](review-proposals.md) and [Agent permissions](agent-permissions.md).
