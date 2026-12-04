Loreloom enforces a proposal-only boundary on OpenCode sessions so the assistant can research and draft without silently modifying your files or running shell commands.

## Tools that are denied

When Loreloom creates an OpenCode v2 session, these native actions are statically denied:

- File mutations: `edit`, `write`, `patch`, `apply_patch`
- Shell and sub-agent execution: `bash`, `shell`, `task`
- Unrestricted external access: `external_directory`, `webfetch`

Any other runtime permission prompt on a Loreloom-owned session defaults to deny.

## Tools the assistant can use

- **Native read and search:** OpenCode can read attached context files and search workspace files (`read`, `grep`, `glob`, and `websearch` when configured in OpenCode).
- **Loreloom MCP tools:** Loreloom runs a local loopback MCP endpoint (`/api/mcp`) authenticated with an ephemeral per-run Bearer token and fenced to the active workspace (`X-Loreloom-Workspace`). Only these 8 tools are auto-approved:
  - `get_blueprint` and `get_section` to inspect outline structure and current prose
  - `update_blueprint` to refine section hierarchy and prompts
  - `propose_section_edit` and `propose_selection_edit` to queue reviewable diffs
  - `read_skill` to read an enabled skill's full `SKILL.md`
  - `search_help` and `read_help` to answer Loreloom how-to questions from this wiki

## Why prose edits always require approval

Because direct file writes are denied, every prose change passes through `propose_section_edit` or `propose_selection_edit`, arrives in **Pending Diff Review**, and only touches your `.md` file after you click **Accept**.

See [Review proposals](review-proposals.md) and [Where data lives & privacy](../settings-and-data/data-and-privacy.md).
