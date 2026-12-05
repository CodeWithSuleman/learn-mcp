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
  await Promise.all([
    kv.put(noteKey(note.id), JSON.stringify(note), { metadata }),
    kv.put(categoryKey(note.category, note.id), "", { metadata }),
  ]);
  return note;
}

export async function getNote(kv: KVNamespace, id: string): Promise<Note | null> {
  return kv.get<Note>(noteKey(id), "json");
}

// Returns true if the note existed and was deleted, false if it was not found.
export async function deleteNote(kv: KVNamespace, id: string): Promise<boolean> {
  const note = await getNote(kv, id);
  if (!note) return false;
  await Promise.all([kv.delete(noteKey(id)), kv.delete(categoryKey(note.category, id))]);
  return true;
}

export async function listNotes(
  kv: KVNamespace,
  options: { category?: Category; limit: number; cursor?: string },
): Promise<NotePage> {
  const prefix = options.category ? `category:${options.category}:` : "note:";
  const page = await kv.list<NoteSummary>({ prefix, limit: options.limit, cursor: options.cursor });
  // The summaries come from the metadata, so listing needs no extra reads.
  const notes = page.keys.flatMap((key) => (key.metadata ? [key.metadata] : []));
  return page.list_complete ? { notes } : { notes, nextCursor: page.cursor };
}
