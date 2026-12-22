# Spreadsheets with Sheets

This page shows how to install the optional Sheets plugin, import local `.csv` or `.xlsx` files into multi-sheet workbooks with live Excel formulas, lock your manual edits against silent AI overwrites, and export `.xlsx` or `.csv` back to your workspace.

Sheets is an official plugin built on **Apache-2.0 Univer Sheets** core and **ExcelJS**. It is **not bundled and not installed automatically**. All bundled assets load locally with zero external network requests, so sensitive business or financial spreadsheets stay on your own machine (model prompts still go to whichever model provider you configure).

## 1. Install and enable the plugin

1. In the sidebar, click **Plugins**.
2. Under **Official plugins**, find **Sheets (Official)** (its status reads **Not installed · Disabled**) and click **Download**.
3. Wait for the status to change to **Installed · Disabled**, then turn on the switch at the right of the row so it becomes **Installed · Enabled**.

Enabling needs every chat to be idle. Click the row for details: the package name (`@chengzhiyi/pi-sheets`), the installed version, **Check updates**, and **Uninstall**.

## 2. Turn local CSV or XLSX files into formula workbooks

Describe the workbook you want in the conversation—or attach or point the Agent to a local `.csv`, `.xlsx`, or `.pisheet` file in your workspace. The Agent creates or updates sheets with real Excel formulas (`=SUM`, `=SUMIF`, `=IF`, and cross-sheet references such as `='Raw Ledger'!F2:F6`), styles, and column widths (`sheet_create`, `sheet_import_csv`, `sheet_patch`, `sheet_read`).

When referencing a sheet name that contains spaces in a formula, wrap the sheet name in single quotes (`'Raw Ledger'!E2`).

## 3. Edit manually without losing cells to AI updates

Open **Sheets** from the tool panel (or switch to fullscreen with the bottom-right **Floating Chat** open). Whenever you edit a cell directly in the grid, Sheets automatically marks that cell as protected and shows **N protected** in the top-right toolbar.

If a later Agent turn proposes changes (`sheet_patch` or `sheet_import_csv`) that touch any protected cell, Sheets blocks the conflicting write and opens a centered **Conflict Review Modal** (with a compact **N conflicts · Review** pill in the toolbar so you can dismiss and reopen it anytime without crowding the grid):

![Fullscreen Sheets editor displaying an executive Q4 SaaS Revenue and Unit Economics dashboard with 4 live-formula KPI cards, MRR and Gross Margin data bars, and the centered floating Conflict Review Modal comparing protected cells with Agent proposals](/images/sheets-conflict.webp)

- Click **Apply non-conflicting changes** to merge safe additions and formula updates while keeping your protected cells untouched.
- Click **Keep original** to reject the entire proposal.
- Click **N protected** in the toolbar to inspect protected cell keys, unlock individual cells, or **Unlock all**, and use **Undo Agent** if you want to revert the latest Agent batch.

## 4. Save and export `.xlsx` with live formulas

Click **Save** in the toolbar or ask the Agent to run `sheet_export` to write back to your workspace (`sheets/` directory by default):

- **`.xlsx`**: preserves multiple worksheets, live Excel formulas, cached calculated values, and basic styles.
- **`.csv`**: exports a single worksheet cleanly.
- **`.pisheet`**: saves the full JSON snapshot including protected cell lock metadata (`humanEditedCells`).

You can also click **Export .xlsx** or **Export .csv** in the toolbar to download a copy directly from the browser.

## Good to know

- Sheets is a single-user local workspace plugin; real-time multiplayer editing is not supported.
- Disabling or uninstalling the plugin keeps `.xlsx`, `.csv`, and `.pisheet` files already exported to your workspace.

Next: [Models and providers](./models).
