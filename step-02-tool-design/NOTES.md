https://learn-mcp-step-02.codewithsuleman.workers.dev/mcp

# Step 02 notes: designing good tools

**Done when:** All four note tools work with KV storage, Claude and ChatGPT select the correct tools, and all tests pass.

The first line of this file is the live MCP URL, deployed to my own Cloudflare account… as the Worker `learn-mcp-step-02`, beside step 01 (which is still live). There is no sign-in until step 4, so anyone with the URL can read, add and delete notes. I only use made-up data here.

## What this server does

Stockroom's sales reps need account notes ("called Ali at Karachi Foods, wants a price list on Friday"). Step 1's demo tools are replaced by four notes tools, stored in Workers KV (binding `NOTES`, namespace `learn-mcp-step-02-notes`, its own namespace so step 03 won't share it).

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Newest first, summaries only (no body). Optional `category`, `limit` 1 to 50 (default 20), `cursor` for the next page | read only, idempotent |
| `get_note` | One full note by `id` | read only, idempotent |
| `create_note` | `title` 1 to 100, `body` 1 to 2,000, `category` (`call`, `meeting`, `follow_up`, `general`). Returns the new `id` | not read only, not idempotent |
| `delete_note` | Permanently deletes one note by `id` | destructive, idempotent |

Every tool returns a short text summary plus `structuredContent` that matches its `outputSchema`.

## Choices I made

- **KV, not memory.** Cloudflare runs many copies of the Worker and restarts them at will, so a note kept in a variable would vanish or be missing on the next call. KV is shared by every copy. It is eventually consistent (up to a minute between regions), which is fine for notes.
- **Newest first without sorting.** The id is `n_` + a countdown timestamp + 8 random hex characters, so KV's sorted key list returns the newest notes first.
- **A category index.** Each note is saved under `note:<id>` and `category:<category>:<id>`, with its summary as KV metadata, so a filtered list is one KV call. If one of the two writes fails, the other is removed.
- **Errors the model can act on.** Not found, bad input, a bad cursor and a KV outage all return `isError: true` with a next step (for example "Use list_notes to find the right id"), never a crash. The real KV error is logged, not shown to the model.
- **Our own cursor.** Local KV silently accepts a made-up cursor, so `list_notes` wraps KV's cursor with the list it belongs to and checks it first.
- **Bad vs good.** `src/bad-create-note.ts` is a deliberately bad `save` tool, never registered. [tool-design-comparison.md](tool-design-comparison.md) explains why `create_note` gets called correctly more often. `test/tools-list.test.ts` checks the server lists exactly the four good tools.

## How to run it

```
cd step-02-tool-design
npm install
npm run dev          # local Worker at http://localhost:8787/mcp
npm run typecheck
npm test             # 13 tests in the Workers runtime, with a local KV
npm run deploy
```

To set it up from scratch: `npx wrangler kv namespace create learn-mcp-step-02-notes --binding NOTES --update-config`.

## Tool selection in Claude and ChatGPT

- `claude.png`: "The Karachi Foods note is done, please remove it." Claude picked `delete_note` with the right id.
- `chatgpt.png`: "Show me the whole note about Ali's price list." ChatGPT retrieved the note, then "please remove it" deleted it.

## Practice

Practice: 1 B, 2 A, 3 C, 4 A, 5 A, 6 A, 7 D, 8 A, 9 C, 10 D

Score: 08/10

## Reflection

- **What I learned:** I learned how to design good MCP tools using clear names, descriptions, input schemas, annotations and structured outputs. I also learned how Workers KV stores data across different Worker instances.

- **What was hard and how I got past it:** Handling invalid cursors was difficult because local KV accepted invalid cursors without returning an error. I understood the issue and solved it by wrapping and validating the cursor before using it.

- **What I will learn next on my own:** I will learn how to secure MCP servers using authentication and authorization so that only authorized users can access and manage notes.
