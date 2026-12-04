Type `/` at the start of a chat message to see the built-in commands. Pick one from the list or keep typing, then add an optional note with the details. The note narrows the request, for example `/tighten keep the opening anecdote`.

## Writing commands

| Command | What it does |
| --- | --- |
| `/de-slop` | Strip AI writing tells while keeping voice and facts |
| `/smooth-transitions` | Bridge abrupt jumps between Blueprint sections |
| `/generate-all` | Draft remaining empty, stale, or unlinked sections |
| `/analyze` | Critique argument flow, gaps, and weak claims |
| `/outline` | Refine the Blueprint from thesis and context |
| `/tighten` | Trim filler by ~20–30% while keeping voice |

Commands change your work in different ways:

- `/de-slop`, `/smooth-transitions`, `/generate-all`, and `/tighten` propose edits. Review each one as a diff before it reaches your file. See [Review proposals](review-proposals.md).
- `/outline` rewrites the Blueprint, not the prose. The new section structure appears right away.
- `/analyze` replies in chat with feedback and leaves the article alone, unless your note asks for edits.

## Getting help

| Command | What it does |
| --- | --- |
| `/help` | Ask how to use Loreloom, or open the help articles |

- `/help` on its own opens the Help section.
- `/help how do I review a proposal?` asks the assistant, who answers from these articles.

## Aiming a command

By default a command works on the whole article.

- **One section**: type `#` and pick a section from the list. The command then reads and edits only that section.
- **Several sections**: add more than one `#` reference and the command considers all of them.
- **A selection**: highlight text in the editor and press `⇧⌘L` to send it to chat. The next message or command works on that passage.

## Using skills

Type `$` to attach an enabled skill to the message. Skills are reusable instructions, such as a house style guide. To add or enable skills, see **Settings → Skills**.

> **Tip:** Typing `/` commands in chat (including `/help`) requires an open article and a connected OpenCode runtime. Whenever chat is unavailable, open Help from the Activity rail `?` button, the Command Palette (`Open Help`), or **Settings → Help**.
