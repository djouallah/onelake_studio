# OneLake Studio for VS Code

Browse and query your Microsoft Fabric data in VS Code, signed in with the Microsoft account
VS Code already uses.

Fabric is treated as one catalog: tables, files and semantic models (views over tables), each with
a unique name, queried with SQL. It reads, and writes to a lakehouse only when you let it. Cache first, and it works
offline.

![The OneLake explorer](docs/summary.png)

## What you can do

- **Browse OneLake.** Workspaces, lakehouses, warehouses, SQL and mirrored databases, their tables
  and files, in one tree. Pin workspaces, or filter to one type, such as semantic models.
- **Query with SQL.** Every table has one name. A lakehouse table is `workspace.lakehouse.schema.table`, as
  Fabric's Spark names it; a warehouse's is `workspace.<name>_warehouse.schema.table`, since a lakehouse and
  a warehouse can share a name. Every semantic model is `workspace.model_semanticmodel`, and a table can also
  be named by its workspace's and item's GUIDs. Join across items and workspaces;
  `SHOW ALL TABLES` lists every one it knows about. Write it in a tab's SQL box; Ctrl+Enter runs
  the statement under the cursor, and the results show in that tab. Whatever you open gets a tab of its own.
- **Look at a table in a click.** Columns, row count, first rows, and Delta or Iceberg stats and
  history.
- **Open lakehouse files.** Parquet, CSV, JSON, Excel, DuckDB and SQLite.
- **Explore a semantic model.** Its tables and relationships, and a drag-and-drop pivot as a table
  or a chart, with the SQL behind it.
- **Ask Claude Code or GitHub Copilot.** One command, and your assistant can list your data, read a
  model's measures and compute them.
- **Fast after the first look.** What you've opened is kept on your machine.
- **Works offline.** What you've read keeps working with no internet: browse it, query it, pivot it.

## Experimental

- **See your Fabric apps.** Each workspace lists its apps, their address and who can open them.
- **Work on Python notebooks here.** Each workspace lists its Fabric notebooks. A click opens a Python one in VS Code,
  to edit and run on a local Python kernel, and Publish sends it back to Fabric. A notebook that reads OneLake by
  `abfss://` paths works the same as it does in Fabric.

## Get started

1. Install **OneLake Studio** from Extensions (`Ctrl+Shift+X`), the
   [Marketplace](https://marketplace.visualstudio.com/items?itemName=djouallah.onelake-studio), or
   `code --install-extension djouallah.onelake-studio`.
2. Click the OneLake Studio icon in the activity bar and sign in.

Needs desktop VS Code 1.101+ on Windows x64, macOS on Apple silicon, or Linux (x64 or arm64).

**What it writes.** SQL writes a lakehouse's tables only once you turn on *Allow Table Writes*, and
`COPY` writes a file to a lakehouse's `Files/` unless you turn off *Allow Copy to Files*. *Upload Files…* writes
files from your computer into a lakehouse's `Files/`, and asks first. A semantic view's YAML is saved back to its lakehouse, and Publish makes Fabric's model of it. Opening a semantic
model keeps it on your machine only.

How to report a security problem, and what is and isn't guarded: [SECURITY.md](SECURITY.md).

How it works: [the website](https://djouallah.github.io/onelake_studio/architecture.html). Commands,
settings and release notes: [the docs](https://djouallah.github.io/onelake_studio/docs/).

> A personal project, not a Microsoft product or supported by Microsoft. Results computed from a
> semantic model aren't guaranteed to match Power BI.
