// Storage for the notes, in Workers KV. Every copy of the Worker reads the
// same KV namespace, so a note saved by one copy is found by the next call,
// whichever copy answers it. Nothing is kept in the Worker's memory.
//
// Keys:
//   note:<id>             the full note as JSON, with a short summary as metadata
//   category:<cat>:<id>   an empty value with the same summary as metadata, so
//                         list_notes can filter by category with one KV list call
//
// KV lists keys in sorted order. The id starts with a "countdown" timestamp
// (smaller for newer notes), so a list returns the newest notes first.

export const CATEGORIES = ["call", "meeting", "follow_up", "general"] as const;
export type Category = (typeof CATEGORIES)[number];

export interface Note {
  id: string;
  title: string;
  body: string;
  category: Category;
  createdAt: string;
}

// What list_notes returns for each note: everything except the body.
export type NoteSummary = Omit<Note, "body">;

// Thrown by this module when KV fails, so the tools can turn it into a
// clear, recoverable message. The real error is logged, never shown to the model.
export class NotesStorageError extends Error {
  constructor(
    readonly kind: "bad_cursor" | "unavailable",
    cause: unknown,
  ) {
    super(kind === "bad_cursor" ? "invalid list cursor" : "notes storage unavailable", { cause });
    this.name = "NotesStorageError";
  }
}

// Runs one KV operation. Any failure is logged (it shows in Cloudflare's
// Workers logs) and rethrown as a NotesStorageError the tools understand.
async function withKv<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    console.error(`KV ${operation} failed`, error);
    throw new NotesStorageError("unavailable", error);
  }
}

export interface NotePage {
  notes: NoteSummary[];
  // Pass back to list_notes to get the next page. Absent on the last page.
  nextCursor?: string;
}

// "n_" + 13 digits + 8 hex characters, for example n_8203519999123a1b2c3d4.
export const NOTE_ID_PATTERN = /^n_[0-9]{13}[0-9a-f]{8}$/;

// Larger than any millisecond timestamp until the year 2286.
const COUNTDOWN_FROM = 9_999_999_999_999;

function newNoteId(now: Date): string {
  const countdown = String(COUNTDOWN_FROM - now.getTime()).padStart(13, "0");
  // Random suffix, so two notes made in the same millisecond never collide.
  const random = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  return `n_${countdown}${random}`;
}

function noteKey(id: string): string {
  return `note:${id}`;
}

function categoryKey(category: Category, id: string): string {
  return `category:${category}:${id}`;
}

function summaryOf(note: Note): NoteSummary {
  return { id: note.id, title: note.title, category: note.category, createdAt: note.createdAt };
}

export async function createNote(
  kv: KVNamespace,
  input: { title: string; body: string; category: Category },
): Promise<Note> {
  const now = new Date();
  const note: Note = { id: newNoteId(now), ...input, createdAt: now.toISOString() };
  const metadata = summaryOf(note);
  // Two writes: the note itself and its category index entry.
  try {
    await withKv("put", () =>
      Promise.all([
        kv.put(noteKey(note.id), JSON.stringify(note), { metadata }),
        kv.put(categoryKey(note.category, note.id), "", { metadata }),
      ]),
    );
  } catch (error) {
    // If only one write landed, remove it, so a retry after "try again"
    // doesn't leave a half-saved note or a duplicate behind.
    await Promise.allSettled([kv.delete(noteKey(note.id)), kv.delete(categoryKey(note.category, note.id))]);
    throw error;
  }
  return note;
}

export async function getNote(kv: KVNamespace, id: string): Promise<Note | null> {
  return withKv("get", () => kv.get<Note>(noteKey(id), "json"));
}

// Returns true if the note existed and was deleted, false if it was not found.
export async function deleteNote(kv: KVNamespace, id: string): Promise<boolean> {
  const note = await getNote(kv, id);
  if (!note) return false;
  await withKv("delete", () =>
    Promise.all([kv.delete(noteKey(id)), kv.delete(categoryKey(note.category, id))]),
  );
  return true;
}

// list_notes hands out its own cursor, not KV's raw one. It wraps KV's cursor
// together with the list it belongs to (all notes, or one category), encoded
// as base64url JSON. Local KV silently returns an empty page for a made-up
// cursor, so checking the wrapper ourselves catches a bad cursor the same way
// everywhere: made up, cut short, or reused with a different category filter.
interface WrappedCursor {
  v: 1;
  prefix: string;
  kv: string;
}

function encodeCursor(prefix: string, kv: string): string {
  const wrapped: WrappedCursor = { v: 1, prefix, kv };
  return btoa(JSON.stringify(wrapped)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

// Returns KV's cursor, or null if this cursor wasn't made by encodeCursor for this list.
function decodeCursor(cursor: string, prefix: string): string | null {
  try {
    const base64 = cursor.replaceAll("-", "+").replaceAll("_", "/");
    const parsed = JSON.parse(atob(base64)) as Partial<WrappedCursor>;
    if (parsed.v !== 1 || parsed.prefix !== prefix || typeof parsed.kv !== "string") return null;
    return parsed.kv;
  } catch {
    return null;
  }
}

export async function listNotes(
  kv: KVNamespace,
  options: { category?: Category; limit: number; cursor?: string },
): Promise<NotePage> {
  const prefix = options.category ? `category:${options.category}:` : "note:";

  let kvCursor: string | undefined;
  if (options.cursor !== undefined) {
    const decoded = decodeCursor(options.cursor, prefix);
    if (decoded === null) throw new NotesStorageError("bad_cursor", new Error("cursor failed its check"));
    kvCursor = decoded;
  }

  let page: KVNamespaceListResult<NoteSummary, string>;
  try {
    page = await kv.list<NoteSummary>({ prefix, limit: options.limit, cursor: kvCursor });
  } catch (error) {
    console.error("KV list failed", error);
    // A cursor that passed our check can still have expired in KV.
    // Without one, KV itself failed.
    throw new NotesStorageError(kvCursor ? "bad_cursor" : "unavailable", error);
  }
  // The summaries come from the metadata, so listing needs no extra reads.
  const notes = page.keys.flatMap((key) => (key.metadata ? [key.metadata] : []));
  return page.list_complete ? { notes } : { notes, nextCursor: encodeCursor(prefix, page.cursor) };
}
