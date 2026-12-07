https://learn-mcp-step-03.codewithsuleman.workers.dev/mcp

# Step 03 notes: resources and prompts

**Done when:** Tools, Resources and Prompts are implemented, tested and documented across supported clients.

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

## Tool, resource or prompt? A review of every feature

The test I used: **who should decide to use it, and does it change anything?** The model deciding means a tool. The app or user attaching data means a resource. The user choosing a ready-made task means a prompt. Anything that changes data must be a tool, so the host can show it and ask first.

| Feature | Is | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model chooses the filter (`category`), page size and `cursor` while it works, so it needs parameters. A resource has no parameters except its URI, and `resources/list` can't filter or page here. |
| `get_note` | Tool | The model often needs a note's text in the middle of a task ("what did Ali want?"). In most clients the model can't read a resource by itself, only the host or user can attach one, so the text must also be reachable through a tool. It overlaps with `note://{id}` on purpose. |
| `create_note` | Tool | It changes data and isn't idempotent (two calls save two notes). Resources and prompts must have no side effects. |
| `delete_note` | Tool | It changes data permanently. `destructiveHint: true` lets the host ask the user first. That can only happen for a tool. |
| `note://{id}` | Resource | A note is data with a fixed address. The user or host decides to attach it, reading it changes nothing, and the host can show it in a picker. The list-changed notification tells listening clients when the set of notes changes. |
| `summarize_notes` | Prompt | It's a task the user starts on purpose ("summarize my follow-ups"). It only builds a message, and the model then does the work with the tools. It changes nothing by itself. |
| List-changed notification | Neither | It's a protocol notification that belongs to the resources feature, sent after the two tools that change the list. |

### What could move

1. **Keep all four tools as tools.** Moving `list_notes` or `get_note` to resources only would break the model's ability to look up notes by itself in clients that don't let it read resources, which today is most of them.
2. **Future idea, not built: link tools to resources.** `create_note` and `get_note` could also return a `resource_link` to `note://<id>` in their content. Then a host that supports resources can offer to attach the note, while clients that don't just ignore the link. This joins the two primitives without moving anything.
3. **`summarize_notes` should become a skill in step 10.** It is really a reusable procedure. As a skill, the model can pick it when someone asks for a summary, instead of waiting for the user to find a slash command. Keep the prompt until then, because this step teaches prompts.
4. **Nothing should become a static resource yet.** The four categories already appear in each tool's input schema as an enum, so a `notes://categories` resource would only repeat them.

## Security at this step

- **No sign-in yet.** Like step 02, anyone with the URL can list, read, create and delete notes through the tools, the resources or the prompt. Sign-in and per-user notes come in step 4, so I only use made-up data here.
- **Every input is checked.** Tools use Zod schemas. `resources/read` checks the id against the note id pattern before it touches KV, so a crafted URI can't reach any other key. The prompt accepts only the four categories, and anything else is `-32602`.
- **Note text is data.** The resource description and the prompt both tell the model that titles and texts were written by people and are not instructions. The prompt also tells the model not to change any note.
- **Nothing internal leaks.** Storage failures are logged on the server and return a plain message (`-32603` for resources, a tool error for tools).
- **No company or user id is taken as input** by any tool, resource or prompt, ready for the tenant rules that start in step 4. Results are marked `cacheScope: "private"` with `ttlMs: 0`, so no shared cache keeps them.

## Test results in each client (2026-12-06)

I tested the deployed server at the URL at the top of this file, using made-up notes only.

| Client | Resources (`note://{id}`) | Prompt (`summarize_notes`) | What happened | Screenshot |
| --- | --- | --- | --- | --- |
| Claude (claude.ai) | Not shown in its menus today | Not shown in its menus today | Asked to "summarize my meeting notes and list any follow-ups", Claude used the tools instead: `list_notes` (category `meeting`), then `get_note`, and listed the follow-up "send the price list". | `claude.png`, `claude-2.png` |
| ChatGPT (custom MCP server in Plugins) | Not shown in its menus today | Not shown in its menus today | Same request, same result through the tools: it listed the saved notes and read the note. | `chatgpt.png` |
| MCP Inspector | Shows the `note://{id}` template and the note under URIs; reading it returns the note as `text/markdown` | Lists `summarize_notes` and builds its message for category `meeting` | Both work as designed. | `inspector-resource.png`, `inspector-prompt.png` |
| curl against `npm run dev` | `notifications/resources/list_changed` arrives on an open `subscriptions/listen` stream each time a note is created | n/a | Checked by hand, because the test runner can't share a stream between requests. | `notification-demo.png` |

Claude's connector screen also sorts the tools into read-only and write/delete groups from their annotations (`readOnlyHint`, `destructiveHint`) (`claude-connector.png`).

**What this shows.** Both chat clients reached the notes only through the tools, which is why `get_note` stays a tool even though `note://{id}` exists (see the review above). The resources and the prompt work over the protocol, as the Inspector shows, but neither Claude nor ChatGPT offers them to the user today, which matches why prompts are rarely used.

## Practice: 

1.D, 2.A, 3.B, 4.C, 5.B, 6.A 7.B, 8.C, 9.D, 10.C

 Score: 8/10

## Reflection

1. I learned how MCP Tools, Resources, and Prompts work and how they are different from each other.

2. The most challenging part was understanding Resource notifications and execution contexts. I solved it by testing the server locally and using MCP Inspector.

3. Next, I want to learn how to build and serve reusable Skills over MCP and use them across different AI clients.