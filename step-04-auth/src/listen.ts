import type { AuthInfo } from "@modelcontextprotocol/server";
import type { NoteOwner } from "./notes";

// List-changed notifications, scoped to the note owner.
//
// A client opens a subscriptions/listen stream to hear when its note://
// resource list changes. A handler's notify sends to every stream open on
// that handler, so if all users shared one handler, Ayesha creating a note
// would tell Bilal and Chen that "the list changed". That's only a hint with
// no note data, but it still shows when someone else is active.
//
// So each owner (company + user) with a listen stream open gets a handler of
// their own, and create_note and delete_note notify only the owner's handler.
// An owner's entry is removed when their last stream closes, so the map only
// holds people who are listening right now.
//
// The streams live in this Worker copy's memory, so a notification only
// reaches streams open on the same copy that ran the tool. That's fine here:
// lists are never cached (ttlMs 0), so every client still sees fresh notes on
// its next resources/list, and the notification is only a hint to ask again.

// The two things we use from a handler made by createMcpHandler.
interface ListenHandler {
  fetch(request: Request, options: { authInfo: AuthInfo }): Promise<Response>;
  notify: { resourcesChanged(): void };
}

const handlers = new Map<string, { handler: ListenHandler; open: number }>();

function ownerKey(owner: NoteOwner): string {
  return `org:${owner.orgId}:user:${owner.userId}`;
}

// Tells the owner's own listen streams, and nobody else's, that their list of
// notes changed. Does nothing if the owner isn't listening on this copy.
export function notifyNotesChanged(owner: NoteOwner): void {
  handlers.get(ownerKey(owner))?.handler.notify.resourcesChanged();
}

// How many owners have a listen stream open on this Worker copy. For tests.
export function listeningOwnerCount(): number {
  return handlers.size;
}

// Serves one subscriptions/listen request on the owner's own handler
// (making it with newHandler if they have none yet), and lets the handler go
// when the stream ends or the client goes away.
export async function serveListen(
  owner: NoteOwner,
  request: Request,
  options: { authInfo: AuthInfo },
  newHandler: () => ListenHandler,
): Promise<Response> {
  const key = ownerKey(owner);
  let entry = handlers.get(key);
  if (!entry) {
    entry = { handler: newHandler(), open: 0 };
    handlers.set(key, entry);
  }
  const current = entry;
  current.open += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    current.open -= 1;
    if (current.open === 0 && handlers.get(key) === current) handlers.delete(key);
  };

  let response: Response;
  try {
    response = await current.handler.fetch(request, options);
  } catch (error) {
    release();
    throw error;
  }
  if (!response.body) {
    release();
    return response;
  }

  // Pass the stream through unchanged, and notice when it ends.
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    cancel(reason) {
      release();
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
