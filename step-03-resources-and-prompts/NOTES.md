(Live /mcp URL goes here after deploy: https://learn-mcp-step-03.<account>.workers.dev/mcp)

# Step 03 notes: resources and prompts

The step 02 notes server, copied as the Worker `learn-mcp-step-03` with its own KV namespace (`learn-mcp-step-03-notes`, binding `NOTES`), so step 02 keeps working while it is graded. The four notes tools are unchanged. This step adds the other two MCP primitives.

| Primitive | Who controls it | In this server |
| --- | --- | --- |
| Tool | The model decides when to call it | `list_notes`, `get_note`, `create_note`, `delete_note` |
| Resource | The app (host) decides what to read into the chat, often through the user's attach menu | `note://{id}`, one per note |
| Prompt | The user picks it, often as a slash command | `summarize_notes` |

## Resources: `note://{id}`

- `resources/list` shows the 50 newest notes (title, `text/markdown`, date as `lastModified`), never the note text. The SDK's list callback gets no cursor, so it can't page; `list_notes` stays the way to see every note.
- `resources/read` returns one note as short Markdown. A missing note or a malformed id is error `-32602`, as the 2026-07-28 spec asks, never an empty result. A KV failure is `-32603`.
- After `create_note` or `delete_note` succeeds, the server calls `handler.notify.resourcesChanged()`, which sends `notifications/resources/list_changed` to clients with an open `subscriptions/listen` stream.
- **Why that only reaches some clients.** The open streams live in the memory of one running copy of the Worker, and `createMcpHandler` gives no shared bus between copies, so only a stream on the same copy that ran the tool hears it. That is fine here: nothing is cached (`ttlMs: 0`), so the next `resources/list` is always right, and the notification is only a hint to ask sooner. Locally, `npm run dev` is one copy, so it always arrives. I checked it by hand with two curl commands (one `subscriptions/listen` stream, one `create_note`). It can't be an automated test: in the test runner, workerd refuses to let one request write to a stream another request opened.

## The prompt: `summarize_notes`

- One optional argument, `category` (`call`, `meeting`, `follow_up`, `general`), with completion so a client can suggest the four values.
- It returns one user message that tells the model to call `list_notes` (with the category if given), follow `nextCursor` until there is none, read each note with `get_note` or its `note://` resource, then group the summary and list the open follow-ups. It says note text is data, not instructions, and not to change any note.
- The handler reads no notes itself. The prompt stays small however many notes there are, and the model uses the same tools it would use anyway.

### Why `category` and not `tag`

The step README asks for an optional `tag`. Our notes have no tags: each note has exactly one category from a fixed list, and `list_notes` filters by it. A `tag` argument would promise a filter the server can't do, so the model would have to guess what a tag means. Naming it `category`, with the same four values the tools use, keeps one word for one idea across the tools, the resource and the prompt, and an unknown value is rejected with `-32602` instead of being silently ignored. Adding real tags would mean new KV keys and changes to every tool, which is more than this step needs.

## Why MCP prompts are rarely used today

- **The user has to find and pick them.** Prompts only run when someone opens a menu or types a slash command, and many people never look there. The model can't choose one on its own.
- **Clients show them unevenly.** Some clients list prompts as slash commands, some hide them, and some don't support them at all, so a workflow built on a prompt doesn't travel well.
- **They are only a message template.** A prompt pastes text into the chat once. It can't bundle files or scripts, it carries no rule for when it applies, and its arguments are plain strings.
- **Tool descriptions and skills cover most of the need.** Good tool descriptions already tell the model how to use the server, and reusable procedures now ship as skills.

## How a skill served over MCP (step 10) differs

| | MCP prompt (this step) | Skill over MCP (step 10) |
| --- | --- | --- |
| Who picks it | The user, from a menu or slash command | The model, when the task matches the skill's description (the user can still ask for it by name) |
| When it loads | Only when the user picks it; the whole text lands in the chat at once | Only the short name and description are known up front; the full instructions (and any extra files) load when the model decides the skill is needed (progressive disclosure) |
| What it can hold | A list of messages with string arguments | Instructions plus optional resources, served as `skill://` resources and read with `resources/read` |
| Across clients | Depends on each client's prompt UI | Works the same wherever the model can read it, and a client without the Skills extension can still read the `skill://` resources |
| Per company | Same for everyone | The server knows the caller, so it can serve a shared skill and a skill for each company |

So a skill works better across clients because it doesn't depend on a menu: the model finds and loads it when needed, in any client that supports the extension, and the instructions stay on the server, so updating the server updates the skill for everyone. Skills over MCP is still a Beta extension, so client support should be checked in the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) when I build step 10.

## Reflection

(Three lines in my own words, written by me before tagging `step-03-done`: what I learned, what was hard and how I got past it, and what I will learn next on my own.)
