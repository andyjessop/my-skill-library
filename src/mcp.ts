import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  fileInput,
  prepareSkill,
  revisionNumber,
  SkillError,
  skillName,
} from "./skill-format.ts";
import type { Store } from "./store.ts";

const revision = revisionNumber
  .optional()
  .describe("Snapshot to read. Omit for the latest.");
const expected_revision = revisionNumber.describe(
  "Current revision from list_skills. A stale value returns conflict.",
);
const reason = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .describe("Short explanation to keep in version history.");
const limit = z.number().int().min(1).max(100).default(25);
const readOnly = { readOnlyHint: true, openWorldHint: false };

async function reply(run: () => object | Promise<object>) {
  try {
    const data = await run();
    return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
  } catch (error) {
    const problem =
      error instanceof SkillError
        ? { error: error.code, message: error.message, ...error.details }
        : {
            error: "internal_error",
            message: "The server could not complete this operation.",
          };
    if (!(error instanceof SkillError))
      console.error(
        "Skill operation failed",
        error instanceof Error ? error.name : "UnknownError",
      );
    return {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify(problem) }],
    };
  }
}

function createServer(store: Store) {
  const server = new McpServer(
    { name: "my-skill-library", version: "0.1.0" },
    {
      instructions:
        "Search or list to get a revision. Follow the returned file URIs to stay at that snapshot. To edit, read every file with for_use set to false, then send the complete folder and the expected revision. If another client wrote first, inspect list_changes before retrying.",
    },
  );
  server.registerTool(
    "list_skills",
    {
      description:
        "List every active skill and its entry URI at a snapshot. An empty collection starts at revision 0.",
      inputSchema: z.strictObject({ revision }),
      annotations: readOnly,
    },
    (args) => reply(() => store.list(args.revision)),
  );
  server.registerTool(
    "search_skills",
    {
      description:
        "Find skills by words in their names and descriptions. Name matches carry more weight.",
      inputSchema: z.strictObject({
        query: z.string().trim().min(1).max(1024),
        revision,
        limit,
      }),
      annotations: readOnly,
    },
    (args) => reply(() => store.search(args.query, args.limit, args.revision)),
  );
  server.registerTool(
    "read_skill",
    {
      description:
        "Read a skill entry or a supporting file by URI. SKILL.md includes the complete file list. Markdown links follow the same revision. Pass for_use: false for exact stored text. Binary files return content_base64.",
      inputSchema: z.strictObject({
        uri: z.string().min(1),
        revision,
        for_use: z.boolean().default(true),
      }),
      annotations: readOnly,
    },
    (args) => reply(() => store.read(args.uri, args.revision, args.for_use)),
  );
  server.registerTool(
    "list_links",
    {
      description:
        "List the cross-skill references written in Markdown, in both directions, at a snapshot.",
      inputSchema: z.strictObject({ name: skillName, revision }),
      annotations: readOnly,
    },
    (args) => reply(() => store.links(args.name, args.revision)),
  );
  server.registerTool(
    "list_versions",
    {
      description:
        "Browse changes newest first, optionally for one skill. Pass next_before as before to continue.",
      inputSchema: z.strictObject({
        name: skillName.optional(),
        before: revisionNumber.optional(),
        limit,
      }),
      annotations: readOnly,
    },
    (args) => reply(() => store.history(args.name, args.limit, args.before)),
  );
  server.registerTool(
    "list_changes",
    {
      description:
        "Compare two snapshots and report net added, modified and removed skills.",
      inputSchema: z.strictObject({ since: revisionNumber, revision }),
      annotations: readOnly,
    },
    (args) => reply(() => store.changes(args.since, args.revision)),
  );
  server.registerTool(
    "write_skill",
    {
      description:
        "Create or replace a skill. Send SKILL.md with matching name and description in YAML frontmatter, and every supporting file. An omitted file is removed. Use content for text or content_base64 for binary.",
      inputSchema: z.strictObject({
        name: skillName,
        files: z.array(fileInput).min(1).max(512),
        expected_revision,
        reason,
      }),
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    (args) =>
      reply(async () =>
        store.write(
          await prepareSkill(args.name, args.files),
          args.expected_revision,
          args.reason,
        ),
      ),
  );
  server.registerTool(
    "delete_skill",
    {
      description:
        "Remove a skill from the current snapshot. Its earlier versions stay readable.",
      inputSchema: z.strictObject({
        name: skillName,
        expected_revision,
        reason,
      }),
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    (args) =>
      reply(() => store.remove(args.name, args.expected_revision, args.reason)),
  );
  server.registerTool(
    "restore_skill",
    {
      description:
        "Copy a skill from source_revision to a new current revision, including all its files. Works after deletion.",
      inputSchema: z.strictObject({
        name: skillName,
        source_revision: revisionNumber,
        expected_revision,
        reason,
      }),
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    (args) =>
      reply(() =>
        store.restore(
          args.name,
          args.source_revision,
          args.expected_revision,
          args.reason,
        ),
      ),
  );
  return server;
}

export function handleMcp(request: Request, store: Store) {
  return createMcpHandler(() => createServer(store), {
    maxRequestBodySize: 4 * 1024 * 1024,
  }).fetch(request);
}
