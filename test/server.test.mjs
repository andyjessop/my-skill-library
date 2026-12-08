import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

const cli = fileURLToPath(
  new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url),
);
const root = fileURLToPath(new URL("../", import.meta.url));
const token = randomBytes(32).toString("hex");

async function startWorker(directory, secret = token) {
  const child = fork(
    cli,
    [
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      "0",
      "--inspector-port",
      "0",
      "--persist-to",
      directory,
      "--var",
      `SKILL_LIBRARY_TOKEN:${secret}`,
      "--show-interactive-dev-session=false",
    ],
    {
      cwd: root,
      silent: true,
      execArgv: [],
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_LOG_PATH: join(directory, "logs"),
      },
    },
  );
  let log = "";
  const collect = (chunk) => {
    log = (log + chunk).slice(-6000);
  };
  child.stderr.on("data", collect);
  child.stdout.on("data", collect);
  const closed = once(child, "exit");
  const stop = async () => {
    child.kill("SIGTERM");
    await closed;
  };
  const ready = new Promise((resolve, reject) => {
    child.on("message", (data) => {
      const event = typeof data === "string" ? JSON.parse(data) : data;
      if (event.event === "DEV_SERVER_READY")
        resolve(new URL(`http://127.0.0.1:${event.port}/mcp`));
    });
    child.once("error", reject);
    child.once("exit", () =>
      reject(
        new Error(
          "Wrangler stopped before startup.\n" +
            (secret ? log.replaceAll(secret, "[redacted]") : log),
        ),
      ),
    );
  });
  const timer = setTimeout(() => child.kill("SIGTERM"), 30_000);
  try {
    return { url: await ready, stop };
  } finally {
    clearTimeout(timer);
  }
}

async function connect(url) {
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, `${name}: ${JSON.stringify(result.content)}`);
  return JSON.parse(result.content[0].text);
}

async function failure(client, name, args, expected) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true);
  const problem = JSON.parse(result.content[0].text);
  assert.equal(problem.error, expected);
  return problem;
}

function entry(name, description, body) {
  return {
    path: "SKILL.md",
    content: `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`,
  };
}

test("an owner manages versioned skills over HTTP", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "my-skill-library-test-"));
  let worker = await startWorker(directory, "");
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    await worker.stop();
    await rm(directory, { recursive: true, force: true });
  });

  await t.test(
    "the endpoint stays closed until an owner token is set",
    async () => {
      assert.equal((await fetch(worker.url)).status, 503);
      await worker.stop();
      worker = await startWorker(directory);
      const denied = await fetch(worker.url);
      assert.equal(denied.status, 401);
      assert.match(denied.headers.get("www-authenticate"), /^Bearer/);
      assert.equal(
        (
          await fetch(worker.url, {
            headers: { Authorization: `Bearer ${"0".repeat(64)}` },
          })
        ).status,
        401,
      );
      assert.equal(
        (
          await fetch(worker.url, {
            headers: {
              Authorization: `Bearer ${token}`,
              Origin: "https://example.net",
            },
          })
        ).status,
        403,
      );
      assert.equal((await fetch(new URL("/", worker.url))).status, 404);
    },
  );

  const client = await connect(worker.url);
  clients.push(client);
  const blob = randomBytes(650_000).toString("base64");
  const targetFiles = [
    entry("backups", "Recover the nightly archive", "Old instructions."),
    { path: "media/archive.bin", content_base64: blob },
  ];
  const release = entry(
    "release",
    "Publish a release",
    "Use [backups](skill://global/backups/SKILL.md) and [my list](refs/my%20list.md#verify).",
  );
  const put = (name, files, expected_revision) => ({
    name,
    files,
    expected_revision,
    reason: "Update the instructions",
  });
  let pinnedTarget;
  let revision;

  await t.test(
    "discover the tools, create two folders and search a snapshot",
    async () => {
      const tools = await client.listTools();
      assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
        "delete_skill",
        "list_changes",
        "list_links",
        "list_skills",
        "list_versions",
        "read_skill",
        "restore_skill",
        "search_skills",
        "write_skill",
      ]);
      assert.deepEqual(await call(client, "list_skills"), {
        revision: 0,
        skills: [],
      });
      assert.equal(
        (await call(client, "write_skill", put("backups", targetFiles, 0)))
          .revision,
        1,
      );
      const created = await call(
        client,
        "write_skill",
        put(
          "release",
          [release, { path: "refs/my list.md", content: "Check the tag." }],
          1,
        ),
      );
      revision = created.revision;
      assert.equal(revision, 2);
      const found = await call(client, "search_skills", {
        query: "nightly archive",
      });
      assert.deepEqual(
        found.results.map((hit) => hit.name),
        ["backups"],
      );
      assert.equal(
        found.results[0].uri,
        "skill://global/backups/SKILL.md?revision=2",
      );
      assert.equal(
        (await call(client, "list_skills", { revision: 1 })).skills.length,
        1,
      );
    },
  );

  await t.test(
    "read links and attachments at the same revision and recover the original Markdown for editing",
    async () => {
      const served = await call(client, "read_skill", {
        uri: "skill://global/release/SKILL.md",
      });
      assert.match(
        served.content,
        /skill:\/\/global\/release\/refs\/my%20list\.md\?revision=2#verify/,
      );
      pinnedTarget = served.content.match(/\[backups\]\(([^)]+)\)/)[1];
      assert.equal(pinnedTarget, "skill://global/backups/SKILL.md?revision=2");
      assert.equal(
        (await call(client, "read_skill", { uri: served.files[1].uri }))
          .content,
        "Check the tag.",
      );
      assert.equal(
        (await call(client, "read_skill", { uri: served.uri, for_use: false }))
          .content,
        release.content,
      );
      const target = await call(client, "read_skill", { uri: pinnedTarget });
      assert.equal(
        (await call(client, "read_skill", { uri: target.files[1].uri }))
          .content_base64,
        blob,
      );
      const links = await call(client, "list_links", { name: "backups" });
      assert.deepEqual(links.incoming, [
        { from: served.uri, to: pinnedTarget },
      ]);
      assert.deepEqual(
        (await call(client, "list_links", { name: "release" })).outgoing,
        links.incoming,
      );
      assert.equal(
        (
          await call(
            client,
            "write_skill",
            put("backups", targetFiles.toReversed(), 2),
          )
        ).status,
        "unchanged",
      );
      assert.equal((await call(client, "list_skills")).revision, 2);
    },
  );

  await t.test(
    "replace a folder, identify stale edits and follow an old link after its target changes",
    async () => {
      revision = (
        await call(
          client,
          "write_skill",
          put(
            "backups",
            [entry("backups", "Rotate magnetic tapes", "New instructions.")],
            revision,
          ),
        )
      ).revision;
      assert.equal(revision, 3);
      const stale = await failure(
        client,
        "write_skill",
        put("backups", targetFiles, 2),
        "conflict",
      );
      assert.equal(stale.current_revision, 3);
      assert.deepEqual(await call(client, "list_changes", { since: 2 }), {
        since: 2,
        revision: 3,
        added: [],
        modified: ["backups"],
        removed: [],
      });
      assert.match(
        (await call(client, "read_skill", { uri: pinnedTarget })).content,
        /Old instructions/,
      );
      assert.match(
        (await call(client, "read_skill", { uri: "skill://backups/SKILL.md" }))
          .content,
        /New instructions/,
      );
      await failure(
        client,
        "read_skill",
        { uri: "skill://backups/media/archive.bin" },
        "file_not_found",
      );
      await failure(
        client,
        "read_skill",
        { uri: pinnedTarget, revision },
        "revision_mismatch",
      );
      assert.equal(
        (await call(client, "search_skills", { query: "nightly" })).results
          .length,
        0,
      );
      assert.equal(
        (await call(client, "search_skills", { query: "nightly", revision: 2 }))
          .results.length,
        1,
      );
    },
  );

  await t.test(
    "invalid writes leave every file and the revision untouched",
    async () => {
      await failure(
        client,
        "write_skill",
        put(
          "backups",
          [{ path: "SKILL.md", content: "missing frontmatter" }],
          revision,
        ),
        "invalid_skill",
      );
      await failure(
        client,
        "write_skill",
        put("backups", [targetFiles[0], targetFiles[0]], revision),
        "invalid_file",
      );
      await failure(
        client,
        "write_skill",
        put(
          "backups",
          [targetFiles[0], { path: "img", content_base64: "!" }],
          revision,
        ),
        "invalid_file",
      );
      await failure(
        client,
        "read_skill",
        { uri: "skill://global/backups/%2e%2e/SKILL.md" },
        "invalid_uri",
      );
      assert.equal((await call(client, "list_skills")).revision, revision);
    },
  );

  await t.test(
    "concurrent clients cannot overwrite each other's changes",
    async () => {
      const second = await connect(worker.url);
      clients.push(second);
      const args = put(
        "notes",
        [entry("notes", "Write notes", "An outline.")],
        revision,
      );
      const results = await Promise.all(
        [client, second].map((c) =>
          c.callTool({ name: "write_skill", arguments: args }),
        ),
      );
      assert.equal(results.filter((r) => !r.isError).length, 1);
      assert.equal(
        JSON.parse(results.find((r) => r.isError).content[0].text).error,
        "conflict",
      );
      revision += 1;
      assert.equal((await call(client, "list_skills")).revision, revision);
    },
  );

  await t.test("delete and restore an entire folder from history", async () => {
    const deleted = await call(client, "delete_skill", {
      name: "backups",
      expected_revision: revision,
      reason: "Retire this procedure",
    });
    await failure(
      client,
      "read_skill",
      { uri: "skill://global/backups/SKILL.md" },
      "skill_not_found",
    );
    assert.match(
      (await call(client, "read_skill", { uri: pinnedTarget })).content,
      /Old instructions/,
    );
    assert.deepEqual(
      (await call(client, "list_changes", { since: revision })).removed,
      ["backups"],
    );
    const restored = await call(client, "restore_skill", {
      name: "backups",
      source_revision: 1,
      expected_revision: deleted.revision,
      reason: "Bring back the full folder",
    });
    revision = restored.revision;
    const history = await call(client, "list_versions", {
      name: "backups",
      limit: 2,
    });
    assert.deepEqual(
      history.versions.map((v) => v.action),
      ["restored", "deleted"],
    );
    const earlier = await call(client, "list_versions", {
      name: "backups",
      before: history.next_before,
    });
    assert.deepEqual(
      earlier.versions.map((v) => v.action),
      ["updated", "created"],
    );
    assert.deepEqual(
      (await call(client, "list_changes", { since: 2 })).modified,
      [],
    );
  });

  await t.test(
    "the restored attachment and earlier revisions survive a Worker restart",
    async () => {
      for (const c of clients.splice(0)) await c.close();
      await worker.stop();
      worker = await startWorker(directory);
      const reopened = await connect(worker.url);
      clients.push(reopened);
      assert.equal((await call(reopened, "list_skills")).revision, revision);
      assert.equal(
        (
          await call(reopened, "read_skill", {
            uri: "skill://global/backups/media/archive.bin",
          })
        ).content_base64,
        blob,
      );
      assert.equal(
        (await call(reopened, "read_skill", { uri: pinnedTarget })).revision,
        2,
      );
    },
  );
});
