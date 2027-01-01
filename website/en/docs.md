# Collaborative Markdown with Docs

This page shows how to install the optional **Docs** plugin (`@chengzhiyi/pi-docs`), write in a distraction-free single-column paper canvas, co-edit with your Agent through inline AI rewrites and reviewable red/green suggestions, and keep local `.md` and `.pidoc` files silently synced with disk-conflict protection.

Docs is an official plugin built on **BlockNote / Tiptap**. It is **not bundled and not installed automatically**. All bundled editor assets, syntax highlighters, and emoji data load locally with zero external network requests, so local Markdown specs, notes, and drafts stay on your own machine (model prompts still go to whichever model provider you configure).

## 1. Install and enable the plugin

1. In the sidebar, click **Plugins**.
2. Under **Official plugins**, find **Docs (Official)** (its status reads **Not installed · Disabled**) and click **Download**.
3. Wait for the status to change to **Installed · Disabled**, then turn on the switch at the right of the row so it becomes **Installed · Enabled**.

Enabling needs every chat to be idle. Click the row for details: the package name (`@chengzhiyi/pi-docs`), the installed version, **Check updates**, and **Uninstall**.

## 2. Write in a focused paper canvas

Open **Docs** from the tool panel (or open a `.pidoc` file directly, or choose **Open With → Docs** on a `.md` / `.markdown` file in the workspace file tree):

- **Docs Home vs. Focused Canvas**: the **Docs** workspace tab lets you search documents, start from templates (Blank, Product Spec, Meeting Notes), and open workspace `.md` files; each document opens in its own single-column paper tab with side drawers closed by default.
- **Rich Markdown blocks**: use `/` commands for headings, checklists, tables, syntax-highlighted code blocks, and GitHub-style Callout blocks (`NOTE`, `TIP`, `WARNING`, `CAUTION`), or switch to Markdown source mode and find text in-document (`⌘F` / `Ctrl+F`).
- **Floating outline & version history**: skim long documents from the right-edge floating outline bar or inspect and restore previous revisions from the **⋯** menu.

## 3. Co-edit with your Agent without silent overwrites

Docs connects natively to pi-webapp's floating **`π`** context bar:

- **Live document & selection context**: as you read or highlight a passage, Docs reports the active document (`docId`, path, and selected excerpt) to your Agent automatically.
- **1-click AI rewrites & inline comments**: select any passage to run quick AI presets (**Polish**, **Condense**, **Expand**, **Checklist**), send a custom prompt, or leave an inline comment thread and dispatch it to your Agent.
- **Reviewable red/green suggestions**: when your Agent proposes edits via `doc_patch`, changes appear as non-destructive inline red/green diffs and in the review drawer instead of silently overwriting your manual edits. Accept or dismiss each suggestion individually (accepting a linked suggestion automatically resolves its comment thread).

## 4. Silent `.md` auto-save and disk-conflict recovery

- **Lossless Markdown roundtrip**: YAML frontmatter, leading H1 headings, and Callout blocks are preserved across edits and saves.
- **Silent workspace auto-save**: once a document is bound to a workspace `.md` or `.pidoc` file, Docs auto-saves silently shortly after you pause typing (and supports `⌘S` / `Ctrl+S` anytime).
- **External disk conflict recovery**: if another editor or Git operation modifies the `.md` file on disk while you have local edits, Docs pauses auto-save and lets you choose **Reload from disk** (backing up your current draft to version history first) or **Overwrite disk** explicitly.

## Good to know

- Docs is a single-user local workspace plugin; real-time multiplayer editing is not supported.
- Deleting a document inside Docs removes it from the plugin's document list without deleting the bound `.md` file on disk.
- Disabling or uninstalling the plugin keeps `.md`, `.markdown`, and `.pidoc` files already saved in your workspace.

Next: [Models and providers](./models).
