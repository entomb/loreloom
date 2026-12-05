The Blueprint is the live structural outline of your article. Switch between **Blueprint** (`⌘1`), **Split** (`⌘2`), and **Draft** (`⌘3`) views from the center toolbar.

## Thesis and section cards

- **Thesis** sits at the top of the Blueprint (below the article's `#` title). Write the main idea, audience, or angle here; Loreloom includes it in every AI chat turn.
- Each **section card** corresponds to a Markdown heading (`H2`, `H3`, `H4`, and so on) and displays its title, optional **notes** (prompt instructions for drafting that section), word count, and sync status badge.
- Toggle **Show notes** / **Hide notes** in the toolbar to focus on structure or prompt details.

Blueprint metadata is saved in `<workspace>/.loreloom/articles/<article-id>.json`, keeping your `.md` file clean standard Markdown.

## Section statuses

Every section card carries one of five status badges:

| Status | Meaning |
| --- | --- |
| `synced` | Heading exists in Draft and matches the Blueprint notes |
| `draft` | Section has draft prose in the file |
| `empty` | Planned in Blueprint with no prose in Draft yet |
| `stale` | Blueprint notes changed after the section was already drafted |
| `unlinked` | Heading was removed from Draft, while its Blueprint notes were kept |

Use **Filter by status** in the Blueprint toolbar (**All**, **Empty**, **Stale**, **Synced**, **Unlinked**, and **Draft** when present) to focus on sections that still need work.

## Follow a section in the Draft

Click a section card (or click into its title or notes) to highlight that section in the Draft and scroll it into view. In **Split** view the two stay in step while you keep typing in the Blueprint.

In the Blueprint view alone, click **Open in Draft** at the bottom of a card to switch to the Draft with the cursor on that section.

## Target sections in chat

Click the chat target icon on a section card to focus the chat panel on that section. The targeted section gets a stronger highlight in the Draft. Clicking the card itself only highlights it and never changes what the chat is about. You can also reference one or more sections in chat with `#`. See [Editing & syncing the Blueprint](editing-and-sync.md) and [Chat basics](../ai-chat/chat-basics.md).
