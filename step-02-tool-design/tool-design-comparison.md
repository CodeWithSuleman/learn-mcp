# Step 02: a bad tool vs a good tool

The model never reads our code. It picks and calls a tool only from what `tools/list` shows it: the name, the title, the description, the input schema and the annotations. This page compares a deliberately bad version of `create_note` (in [`src/bad-create-note.ts`](src/bad-create-note.ts), never registered on the server) with the real one in [`src/index.ts`](src/index.ts).

## Side by side

| | Bad: `save` | Good: `create_note` |
|---|---|---|
| Name | `save`: save what, where? | `create_note`: the verb and the thing, in the user's words |
| Title and description | None | "Saves a new note with a short title, the note text and a category, and returns the new note's id. Use it when the user asks you to write down, save or remember something… It always adds a new note and never changes an existing one." |
| Input schema | `{ data: any }` | `title` (1 to 100 characters), `body` (1 to 2,000 characters), `category` (`call`, `meeting`, `follow_up` or `general`, default `general`), each with a `.describe()` |
| Annotations | None, so the host assumes it may delete data and reach the internet | Not read only, not destructive, not idempotent, closed world |
| Result | `"ok"` | Text summary with the new id, plus `structuredContent` matching an `outputSchema` |
| Bad input | Throws `bad input` | Returns `isError: true` with a message naming the field, such as "title must be 100 characters or fewer" |

## Why the good version gets called correctly more often

- **Being found.** Some clients, claude.ai among them, search a connector's tools for words from the user's request and show the model only the matches. "Make a note that…" matches `create_note`. It may never surface `save`.
- **Being chosen.** With no description, the model guesses from one word. `save` could mean save a file, a setting or a draft, so the model may skip it when it should call it, or call it when it shouldn't. The good description says when to use it, what it returns and what it never does (change an existing note), which also keeps it apart from its siblings.
- **Sending the right arguments.** `{ data: any }` tells the model nothing, so each call invents a shape: `{ "data": "Ali wants a price list" }` one time, `{ "data": { "note": "…" } }` the next. The good schema names every field, gives limits and lists the allowed categories, so the model fills them in the same way every time, and a wrong call fails early.
- **Recovering from a mistake.** The bad tool throws, and the model sees an opaque failure that looks like "the server is broken". The good tool's error names the field and the rule, so the model fixes the arguments and tries again.
- **The next step.** After `"ok"`, the model has no id, so "now delete that note" or "show it to me" needs another search. `create_note` returns the id in both the text and the structured content, ready for `get_note` or `delete_note`.
- **Safe permissions.** Without annotations, Claude and ChatGPT must treat `save` as a possibly destructive, open-world tool and ask more often. The good tool's hints let the host make the right choice: the read tools can run without asking, and `delete_note` always asks.

## One request, two outcomes

The user says: *"Note that Ali at Karachi Foods wants a price list on Friday."*

- **Bad:** the model may not find `save` at all. If it does, it might send `{ "data": "Ali at Karachi Foods wants a price list on Friday" }`, which throws `bad input` because the tool expects an object. Or it sends an object whose keys the tool doesn't expect, and the note is saved as "untitled". Either way the model only gets `"ok"` or an error it can't act on.
- **Good:** the model calls `create_note` with `{ "title": "Ali at Karachi Foods: price list", "body": "Wants a price list on Friday.", "category": "follow_up" }`, gets back `Created note n_… "Ali at Karachi Foods: price list".`, and can confirm it to the user with the id in hand.
