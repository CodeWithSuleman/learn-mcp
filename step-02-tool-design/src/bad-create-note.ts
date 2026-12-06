// A DELIBERATELY BAD version of create_note, kept only to compare with the
// good one (see tool-design-comparison.md). It is never imported by index.ts,
// so the deployed server does not offer it. Typecheck still covers this file,
// so the example keeps compiling as the code around it changes.
//
// Everything below is a mistake on purpose. Don't copy it.

import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createNote } from "./notes";

export function registerBadSaveTool(server: McpServer): void {
  server.registerTool(
    // Mistake: a vague name. Save what, where? Clients that search tools by
    // the user's words ("note") may never find it.
    "save",
    {
      // Mistake: no title and no description, so the model has to guess when
      // to call it and what it does.
      //
      // Mistake: a loose schema. One field that accepts anything: no required
      // title, no length limits, no category enum, no .describe() text.
      // `any` is deliberate here, to show what a loose schema looks like.
      inputSchema: z.object({ data: z.any() }),
      // Mistake: no annotations, so hosts must assume the worst (it may
      // delete data and reach the internet) and can't treat it safely.
    },
    async ({ data }) => {
      // Mistake: throws on bad input instead of returning an isError result
      // the model can read and fix.
      if (typeof data !== "object" || data === null) throw new Error("bad input");
      const note = await createNote(env.NOTES, {
        title: String(data.title ?? data.name ?? "untitled"),
        body: String(data.body ?? data.text ?? JSON.stringify(data)),
        category: "general",
      });
      // Mistake: a bare "ok". No id, no structured content, so the model
      // can't refer to the note it just made. (`note` is thrown away.)
      void note;
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
