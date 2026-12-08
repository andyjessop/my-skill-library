import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const script = new URL("../scripts/deploy.mjs", import.meta.url);

// Only the Cloudflare control plane is substituted. Run the actual deployment
// entry point and exercise its files, permissions, CLI arguments and secret stdin.
const standIn = `
const fs = require("node:fs");
const state = process.env.TEST_REMOTE;
const args = process.argv.slice(2).join(" ");
if (args === "deploy") process.exit(0);
if (args === "secret list --format json") {
  console.log(JSON.stringify(fs.existsSync(state) ? [{name: "SKILL_LIBRARY_TOKEN"}] : []));
} else if (args === "secret put SKILL_LIBRARY_TOKEN") {
  if (process.env.TEST_PUT_FAILURE) process.exit(2);
  fs.writeFileSync(state, fs.readFileSync(0, "utf8").trim());
} else process.exit(3);
`;

test("deployment can resume first setup and preserves the installed token on subsequent deploys", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "my-skill-library-deploy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bin = join(directory, "node_modules/wrangler/bin");
  await mkdir(bin, { recursive: true });
  await mkdir(join(directory, "scripts"));
  await copyFile(script, join(directory, "scripts/deploy.mjs"));
  await writeFile(join(bin, "wrangler.js"), standIn);
  const remote = join(directory, "remote");
  const ownerFile = join(directory, ".owner-token");
  const run = (extra = {}) =>
    spawnSync(process.execPath, ["scripts/deploy.mjs"], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, TEST_REMOTE: remote, ...extra },
    });

  assert.equal(run({ TEST_PUT_FAILURE: "1" }).status, 2);
  const token = (await readFile(ownerFile, "utf8")).trim();
  assert.match(token, /^[0-9a-f]{64}$/);
  if (process.platform !== "win32")
    assert.equal((await stat(ownerFile)).mode & 0o777, 0o600);
  const retry = run();
  assert.equal(retry.status, 0, retry.stderr);
  assert.ok(!retry.stdout.includes(token));
  assert.equal(await readFile(remote, "utf8"), token);

  // A fresh checkout has no token file.
  await rm(ownerFile);
  const redeploy = run();
  assert.equal(redeploy.status, 0, redeploy.stderr);
  assert.equal(await readFile(remote, "utf8"), token);
  await assert.rejects(readFile(ownerFile), { code: "ENOENT" });
});
