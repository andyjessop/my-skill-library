import { parse as parseYaml } from "yaml";
import { z } from "zod";

export class SkillError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const skillName = z
  .string()
  .max(64)
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    "Use lowercase letters, digits and single hyphens.",
  );
export const revisionNumber = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);
const relativePath = z
  .string()
  .min(1)
  .max(1024)
  .refine(isFilePath, "Use a relative path inside the skill folder.");
export const fileInput = z.union([
  z.strictObject({ path: relativePath, content: z.string() }),
  z.strictObject({ path: relativePath, content_base64: z.string() }),
]);
type FileInput = z.infer<typeof fileInput>;

export function isFilePath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 1024 &&
    !path.includes("\\") &&
    !/[\uD800-\uDFFF]/u.test(path) &&
    !Array.from(path).some(
      (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
    ) &&
    path
      .split("/")
      .every(
        (part) =>
          part &&
          part !== "." &&
          part !== ".." &&
          part.toLowerCase() !== ".git",
      )
  );
}

const encoder = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function decodeText(bytes: Uint8Array): string {
  return utf8.decode(bytes);
}

export function asBase64(bytes: Uint8Array): string {
  let chars = "";
  for (let i = 0; i < bytes.length; i += 32768) {
    chars += String.fromCharCode(...bytes.subarray(i, i + 32768));
  }
  return btoa(chars);
}

async function digest(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

function decodeFile(file: FileInput) {
  if ("content" in file) {
    return { bytes: encoder.encode(file.content), text: file.content };
  }
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(file.content_base64), (c) => c.charCodeAt(0));
  } catch {
    throw new SkillError("invalid_file", `Invalid base64 for ${file.path}.`);
  }
  if (!isMarkdown(file.path)) return { bytes, text: null };
  try {
    return { bytes, text: decodeText(bytes) };
  } catch {
    throw new SkillError(
      "invalid_file",
      `${file.path} must contain UTF-8 Markdown.`,
    );
  }
}

export const isMarkdown = (path: string) => /\.md$/i.test(path);

function readDescription(name: string, markdown: string): string {
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!header)
    throw new SkillError(
      "invalid_skill",
      "Start SKILL.md with YAML frontmatter between two --- lines.",
    );
  let yaml: unknown;
  try {
    yaml = parseYaml(header[1], { maxAliasCount: 20 });
  } catch {
    throw new SkillError(
      "invalid_skill",
      "The frontmatter in SKILL.md is not valid YAML.",
    );
  }
  const parsed = z
    .object({
      name: z.literal(name),
      description: z.string().trim().min(1).max(1024),
    })
    .safeParse(yaml);
  if (!parsed.success)
    throw new SkillError(
      "invalid_skill",
      "SKILL.md needs a matching name and a description of 1 to 1024 characters.",
    );
  return parsed.data.description;
}

function checkPaths(files: FileInput[]) {
  const paths = new Set(files.map((file) => file.path));
  if (paths.size !== files.length)
    throw new SkillError(
      "invalid_file",
      "Each file path must appear only once.",
    );
  for (const path of paths) {
    let slash = path.indexOf("/");
    while (slash !== -1) {
      if (paths.has(path.slice(0, slash)))
        throw new SkillError(
          "invalid_file",
          `A file is also used as a directory in ${path}.`,
        );
      slash = path.indexOf("/", slash + 1);
    }
  }
}

export async function prepareSkill(name: string, inputs: FileInput[]) {
  checkPaths(inputs);
  const files = await Promise.all(
    inputs.map(async (input) => {
      const { bytes, text } = decodeFile(input);
      return {
        path: input.path,
        bytes,
        text,
        encoding: text === null ? "base64" : "text",
        hash: await digest(bytes),
      };
    }),
  );
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const entry = files.find((file) => file.path === "SKILL.md");
  if (entry?.text == null)
    throw new SkillError(
      "invalid_skill",
      "Include SKILL.md at the root of the folder.",
    );
  const description = readDescription(name, entry.text);
  const manifest = files.map((file) => [file.path, file.hash, file.encoding]);
  return {
    name,
    description,
    files,
    digest: await digest(encoder.encode(JSON.stringify(manifest))),
  };
}
export type PreparedSkill = Awaited<ReturnType<typeof prepareSkill>>;
