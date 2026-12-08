import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const cli = fileURLToPath(
  new URL("node_modules/wrangler/bin/wrangler.js", root),
);
const tokenFile = new URL(".owner-token", root);

function wrangler(args, { capture = false, input } = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: fileURLToPath(root),
    encoding: "utf8",
    input,
    stdio: [
      input === undefined ? "inherit" : "pipe",
      capture ? "pipe" : "inherit",
      "inherit",
    ],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  return result.stdout;
}

function firstToken() {
  try {
    writeFileSync(tokenFile, `${randomBytes(32).toString("hex")}\n`, {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const token = readFileSync(tokenFile, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(token))
    throw new Error(
      "Expected a 64-character hexadecimal token in .owner-token.",
    );
  return token;
}

wrangler(["deploy"]);
// An unconfigured Worker refuses every MCP request. Listing only the secret
// names also lets a fresh checkout redeploy without replacing Dennis's token.
const secrets = JSON.parse(
  wrangler(["secret", "list", "--format", "json"], { capture: true }),
);
if (secrets.some((secret) => secret.name === "SKILL_LIBRARY_TOKEN")) {
  console.log(
    "The existing owner token is still active. Connect to the Worker URL above with /mcp appended.",
  );
} else {
  const token = firstToken();
  wrangler(["secret", "put", "SKILL_LIBRARY_TOKEN"], { input: `${token}\n` });
  console.log(
    "Owner token saved to .owner-token. Connect to the Worker URL above with /mcp appended.",
  );
}
