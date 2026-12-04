You can reshape an article's structure in the Blueprint and keep your `.md` headings in sync without losing prose.

## Add, nest, reorder, and remove sections

- Click **Add section** (toolbar or bottom of the tree) to add a top-level (`H2`) section, or click `+` on a card to add a nested subsection.
- Edit a card's title or notes inline; changes save automatically. Updating notes on a section that already has prose marks it `stale`.
- Drag cards by their handle to reorder them or drop one onto another card to nest it. Use the indent (**Nest under previous section**) and outdent (**Move out one level**) icons for keyboard-friendly hierarchy edits.
- Click the trash icon (**Remove from outline**) to remove a card from the Blueprint without deleting its prose from the `.md` file.

## Keep Blueprint and Draft in sync

Loreloom automatically reconciles Blueprint cards with Draft headings whenever you load, save, accept proposals, or reload external edits—even tracking renamed headings.

- **Sync order to Draft:** when you reorder or re-nest cards in the Blueprint, a callout appears (`Outline order differs from ...`). Click **Sync order to Draft** to rewrite the heading order and levels in your `.md` file without altering prose. Loreloom saves a history snapshot first.
- **Re-sync from Draft:** click the refresh icon in the Blueprint toolbar to discard unsaved outline edits and adopt the current heading structure from your `.md` file.
- **Unlinked cards:** if you delete a heading in Draft, its card becomes `unlinked` (`Heading missing from file. Notes kept.`) with three choices: **Regenerate**, **Keep for regen** (marks `empty`), or **Remove**.

## Draft sections with AI

- **Per-card icons:** click the sparkles icon to draft one section, or the layers icon (on parent cards) to draft a section and its subsections.
- **Toolbar buttons:** click **Generate all** to draft all `empty`, `stale`, and `unlinked` sections in order, or **Smooth transitions** (when two or more sections are linked) to bridge abrupt jumps between consecutive sections.

Every AI draft arrives as a reviewable diff. See [Review proposals](../ai-chat/review-proposals.md) and [Context files](context-files.md).
