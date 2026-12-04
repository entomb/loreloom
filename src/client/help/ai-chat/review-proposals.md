The assistant never writes to your files directly. When you ask for a rewrite, or run a command such as `/tighten`, it creates a **proposal**: the exact change it wants to make, plus a short reason. The proposal waits in a queue until you decide what to do with it.

## The review panel

Pending edits open in the **Pending Diff Review** panel. It shows:

- which section or selection the edit targets,
- the lines added and removed,
- the assistant's reason for the change, and
- **Accept** and **Reject** buttons.

Choose **Unified** in the diff header to see changes in one interleaved column, or **Split** to compare the original and proposed text side by side. Click the display button next to them (`Side`, `Bottom`, or `Modal`) to cycle between **Side Drawer** (right slide-over overlay, default), **Bottom** (docked, resizable split below the editor), and **Modal** (wide centered dialog)—clicking it also updates your saved default. You can also open or close the review anytime from the **`N pending diffs`** button in the center toolbar or the collapsed **Pending Diff Review** bar at the bottom of the center pane. For full details on every display and layout option, see [Editor, layout, and diff review](../settings-and-data/editor-workflow.md).

## Accept, reject, or revise

- **Accept** applies the edit to your file. Loreloom saves a history snapshot first, so you can restore the earlier version.
- **Reject** discards the proposal. Your file is not touched.
- **Revise in chat** opens the chat with this proposal as the target and starts a message for you. Finish it with what should change, then send.

You can also accept or reject a proposal from the pending proposals strip at the bottom of the chat panel.

## When a proposal cannot be applied

A proposal is tied to the text it was written against. If you edit that section afterwards, Loreloom refuses to apply the proposal and asks you to revise or regenerate it. It does this instead of pasting an edit into text that has moved on. Ask for the change again, or choose **Revise in chat**.

## Why edits work this way

You always see the exact wording a change would introduce, next to what is there now, before it lands. That makes it safe to try an aggressive rewrite and reject it without cleaning up afterwards.

> **Tip:** Several proposals can queue up at once, for example after `/generate-all`. The panel shows how many are pending and steps through them one at a time.
