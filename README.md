# my-skill-library

A private MCP server for one person’s versioned skills. Each skill is a folder with a `SKILL.md` entry and any supporting files. You can ask your MCP client to save a procedure, find it again, follow a link to another skill or restore an earlier version.

The server runs in your Cloudflare account. One Worker receives requests at `/mcp`. It checks an owner token and sends authorised requests to one SQLite-backed Durable Object, which holds the files and their history. Wrangler provisions both together.

## Deploy to your own account

Use Node.js 22.12 or later and npm. From this directory, install the pinned dependencies and sign in to the Cloudflare account where you want to keep your skills.

```sh
npm ci
npx wrangler login
```

Publish with one command.

```sh
npm run deploy
```

On your first deployment, Wrangler may ask you to choose the account’s `workers.dev` subdomain. Copy the Worker URL it prints and append `/mcp`. It will look like `https://my-skill-library.YOUR-SUBDOMAIN.workers.dev/mcp`. [Cloudflare’s workers.dev guide](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)

The deploy command generates a random 256-bit owner token, saves it in `.owner-token` with owner-only permissions and sends it to Cloudflare as the Worker secret `SKILL_LIBRARY_TOKEN`. The Worker refuses requests until that secret is set. Git ignores the local token. Keep a copy in your password manager. Anyone with it can change your current skills and read their earlier versions.

Run `npm run deploy` again to publish code changes. It checks which secret names already exist and keeps the existing token, including when you deploy from a fresh checkout. A fresh checkout therefore needs your saved token to connect a client. The skills live in the Durable Object and survive redeployment. [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/) · [Durable Object storage](https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/)

## Connect your MCP client

On the machine that performed the first deployment, run the following from the repository directory. Replace the example URL with the one Wrangler printed. On another machine, load the same token from your password manager into `SKILL_LIBRARY_TOKEN`.

```sh
export MCP_URL='https://my-skill-library.YOUR-SUBDOMAIN.workers.dev/mcp'
export SKILL_LIBRARY_TOKEN="$(cat .owner-token)"
```

**Codex**

```sh
codex mcp add my-skill-library --url "$MCP_URL" --bearer-token-env-var SKILL_LIBRARY_TOKEN
```

**Claude Code**

```sh
claude mcp add --transport http --scope user my-skill-library "$MCP_URL" \
  --header 'Authorization: Bearer ${SKILL_LIBRARY_TOKEN}'
```

Keep the single quotes in the Claude Code command so the configuration holds the variable name. Start the client with `SKILL_LIBRARY_TOKEN` in its environment, including on subsequent launches. [Claude Code’s MCP configuration](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcpjson)

For another client, select **Streamable HTTP**, use the same `/mcp` URL and send `Authorization: Bearer <your token>` with each request. The token grants access directly. Wrangler’s browser login is only for deploying. [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#streamable-http)

To check the connection, ask your client to **use my-skill-library to list my skills**. A new server returns `{"revision":0,"skills":[]}`.

## Manage skills remotely

Try these requests in your connected client.

- “Save my release checklist as a skill called `release`. Put the smoke tests in a supporting file.”
- “Find my release skill, open its checklist and show me the smoke tests.”
- “Add a step to the smoke tests and keep the other files.”
- “Show me what changed in `release`, then restore the version from before that edit.”

The tools work directly against the remote server.

| Tool | What it does |
| --- | --- |
| `list_skills` | Lists active skills and their entry URIs at the current or a chosen revision. |
| `search_skills` | Matches words in skill names and descriptions, giving name matches more weight. |
| `read_skill` | Reads a file by URI. Reading `SKILL.md` also returns every file’s path, size, encoding and pinned URI. |
| `list_links` | Shows cross-skill references written in Markdown, both to and from a skill. |
| `write_skill` | Creates a skill or replaces its complete folder in one write. |
| `list_versions` | Shows the revision, time and reason for each change. Filter by skill name or page through older results. |
| `list_changes` | Compares two snapshots and lists the skills added, modified and removed. |
| `delete_skill` | Removes a skill from the current collection. Earlier snapshots remain readable. |
| `restore_skill` | Copies all of a skill’s files from a chosen snapshot into a new revision. |

For a concrete first write, call `list_skills` to get the current revision, then give `write_skill` the following arguments. The `0` assumes an empty collection.

```json
{
  "name": "release",
  "expected_revision": 0,
  "reason": "Save my release checklist and smoke tests.",
  "files": [
    {
      "path": "SKILL.md",
      "content": "---\nname: release\ndescription: Check a release before publishing it.\n---\nRun the [smoke tests](checks/smoke.md).\n"
    },
    { "path": "checks/smoke.md", "content": "Check the health endpoint.\n" }
  ]
}
```

Send text in `content` or binary data in `content_base64`. A call can carry up to 512 files within a 4 MiB request, including JSON and base64. Names use lowercase letters, digits and single hyphens. The `name` inside `SKILL.md` must match the folder name.

### Revisions, links and edits

A revision identifies the **whole collection**. The first write above returns revision `1`. Reading `skill://global/release/SKILL.md?revision=1` gives you that snapshot, including a link to `checks/smoke.md` pinned to revision `1`. Write references to other skills as `skill://global/<name>/SKILL.md`. The server pins those too when it serves the Markdown. It preserves any revision you explicitly put in a link. You can write a reference before creating its target. It will open in snapshots that contain the target.

When editing an existing skill, start with `list_skills` and read its entry and supporting files at that revision with `for_use: false`. This gives you the original text to edit. Send the **whole folder** to `write_skill`. Leaving a file out removes it from the new version. Sending identical files in a different order leaves the revision unchanged.

Pass the revision you started from as `expected_revision` on every write, delete or restore. If another client wrote first, the server returns `conflict` and `current_revision`. Call `list_changes` with your original revision as `since`, read the current files, then reapply your edit. To undo a mistaken edit or deletion, choose an earlier revision from `list_versions` and pass it to `restore_skill` as `source_revision`.

## Run locally

For a separate local collection, generate a development token in this directory.

```sh
export SKILL_LIBRARY_TOKEN="$(openssl rand -hex 32)"
(umask 077 && printf 'SKILL_LIBRARY_TOKEN=%s\n' "$SKILL_LIBRARY_TOKEN" > .dev.vars)
npm run dev
```

Connect to `http://127.0.0.1:8787/mcp` with that token. Wrangler keeps the local skills under `.wrangler/state`. To run the checks, use `npm run check`. The tests start their own Wrangler processes, connect an MCP client and exercise edits, historical reads, links, conflicts, deletion and recovery after a restart. `npm run build` performs a Wrangler deployment dry run.

If you lose a deployed token, generate a replacement in your password manager and set it with `npx wrangler secret put SKILL_LIBRARY_TOKEN`. Use 64 hexadecimal characters, as the first deployment does. Update your clients and your local `.owner-token` copy with the replacement.
