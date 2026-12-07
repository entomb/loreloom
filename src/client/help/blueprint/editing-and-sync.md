You can reshape an article's structure in the Blueprint and keep your `.md` headings in sync without losing prose.

## Add, nest, reorder, and remove sections

- Click **Add section** in the Blueprint toolbar to add a top-level (`H2`) section, or click `+` on a heading card to add a nested subsection.
- Click a card's `H2`/`P` badge to switch between a visible Markdown heading (`H2`–`H6`, derived from nesting depth) and a **Text only** (`P`) section delimited by `<!-- section: Title -->`.
- Edit a card's title or notes inline; changes save automatically. Updating notes on a section that already has prose marks it `stale`.
- Drag cards by their handle to reorder them or drop one onto another card to nest it. Use the indent (**Nest under previous section**) and outdent (**Move out one level**) icons for keyboard-friendly hierarchy edits.
- Click the trash icon (**Delete section**) on a card to remove it. Unlinked cards or empty heading/comment stubs are deleted right away (cleaning up empty stubs from `.md`); linked sections with drafted prose ask for confirmation and remove both the Blueprint card and its prose atomically after saving a history checkpoint.

## Keep Blueprint and Document in sync

Loreloom reconciles Blueprint cards with your Markdown file whenever you load, save, accept proposals, or reload external edits—even tracking renamed headings.

- **Automatic structure sync:** reordering, nesting, outdenting, or switching a card between `H` and `P` flushes pending draft edits, saves a history snapshot, and rewrites the `.md` headings or `<!-- section: ... -->` markers immediately without altering prose. If an unresolved disk conflict blocks automatic sync, **Sync order** appears in the file toolbar so you can apply it once resolved.
- **Re-sync from file:** click the refresh icon in the file toolbar to adopt the current heading structure from disk.
- **Unlinked cards:** if you delete a heading in the document, its card becomes `unlinked` (`Heading missing from file. Notes kept.`) with three choices: **Regenerate**, **Keep for regen** (marks `empty`), or **Remove**.

## Draft sections with AI

- **Per-card icons:** click the sparkles icon to draft one section, or the layers icon (on parent cards) to draft a section and its subsections.
- **Blueprint AI menu:** open the **AI** menu in the Blueprint toolbar to run **Generate all**, **Propose outline**, **Smooth transitions**, **Analyze structure**, **De-slop prose**, or **Tighten prose**.

Every AI draft arrives as a reviewable diff. See [Review proposals](../ai-chat/review-proposals.md) and [Context files](context-files.md).
