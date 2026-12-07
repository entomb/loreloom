The Blueprint is the live structural outline of your article. Switch between **Blueprint** (`⌘1`), **Split** (`⌘2`), and **Document** (`⌘3`) views from the file toolbar.

## Thesis and section cards

- **Thesis** sits at the top of the Blueprint (below the article's `#` title). Write the main idea, audience, or angle here; Loreloom includes it in every AI chat turn.
- Each **section card** corresponds to either a Markdown heading (`H2`–`H6`, derived automatically from nesting depth) or an untitled text section (`P`, delimited by `<!-- section: Title -->` with no visible heading). Click the `H2`/`P` badge on a card to switch between **Heading** and **Text only**.
- Click the notes icon on a card to show or hide its prompt instructions.

Blueprint metadata is saved in `<workspace>/.loreloom/articles/<article-id>.json`, keeping your `.md` file clean standard Markdown.

## Section statuses

Synced sections are the default and hide their badge to reduce clutter. Cards surface a badge when they need attention:

| Status | Meaning |
| --- | --- |
| `synced` | Heading or `P` marker exists in the document and matches the Blueprint notes (badge hidden by default) |
| `draft` | Section has draft prose in the file |
| `empty` | Planned in Blueprint with no prose in the document yet |
| `stale` | Blueprint notes changed after the section was already drafted |
| `unlinked` | Heading was removed from the document, while its Blueprint notes were kept |

Use **Filter** and **Search** in the Blueprint toolbar to filter by status or search across section titles, notes, and drafted prose.

## Follow a section in the Document

Click a section card (or click into its title or notes) to highlight that section in the Document and scroll it into view. Moving your cursor or clicking inside a section in **Rich**, **Source**, or **Preview** mode activates and scrolls the matching Blueprint card in return. In **Split** view the two stay in step while you write.

In Blueprint-only view, click **Go to section** in a card's footer to switch to the Document with the cursor on that section.

## Target sections in chat

Click the target dot next to a card's `H2`/`P` badge to focus the chat panel on that section (click again to clear). The targeted section gets a stronger highlight in the Document. Clicking the card itself only highlights it and never changes what the chat is about. You can also reference one or more sections in chat with `#`. See [Editing & syncing the Blueprint](editing-and-sync.md) and [Chat basics](../ai-chat/chat-basics.md).
