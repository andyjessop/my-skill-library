import { isFilePath, SkillError, skillName } from "./skill-format.ts";

type Address = {
  name: string;
  path: string;
  revision?: number;
  fragment?: string;
};

function encodePart(part: string) {
  return encodeURIComponent(part).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function skillUri(name: string, path = "SKILL.md", revision?: number) {
  const base = `skill://global/${name}/${path.split("/").map(encodePart).join("/")}`;
  return revision === undefined ? base : `${base}?revision=${revision}`;
}

function decodedParts(path: string): string[] | undefined {
  try {
    const parts = path.split("/").map(decodeURIComponent);
    if (parts.every((part) => !part.includes("/") && !part.includes("\\")))
      return parts;
  } catch {
    /* An incomplete percent escape is not a file name. */
  }
}

function addressOrUndefined(uri: string): Address | undefined {
  const match =
    /^skill:\/\/([^/?#]+)\/([^?#]+)(?:\?revision=(0|[1-9]\d*))?(#[^\s]*)?$/.exec(
      uri,
    );
  if (!match) return;
  const parts = decodedParts(match[2]);
  if (!parts) return;
  const name = match[1] === "global" ? parts.shift() : match[1];
  const path = parts.join("/");
  const revision = match[3] === undefined ? undefined : Number(match[3]);
  if (!name || !skillName.safeParse(name).success || !isFilePath(path)) return;
  if (revision !== undefined && !Number.isSafeInteger(revision)) return;
  return { name, path, revision, fragment: match[4] };
}

export function readAddress(uri: string): Address {
  const address = addressOrUndefined(uri);
  if (!address)
    throw new SkillError(
      "invalid_uri",
      "Use a skill URI returned by list_skills or read_skill.",
    );
  return address;
}

// Match a URI in prose, a Markdown destination or inline code. Sentence-ending
// punctuation stays with the surrounding text. Encoded path segments round-trip.
const EXPLICIT = /(?<![\w:/-])skill:\/\/[^\s<>"'`()[\]{},;]+/g;

function visitAddresses(text: string, visit: (target: Address) => string) {
  return text.replace(EXPLICIT, (original) => {
    const uri = original.replace(/[.!:]+$/, "");
    const target = addressOrUndefined(uri);
    return target ? visit(target) + original.slice(uri.length) : original;
  });
}

export function references(text: string): { name: string; uri: string }[] {
  const found = new Map<string, string>();
  visitAddresses(text, (target) => {
    const uri = skillUri(target.name, target.path, target.revision);
    found.set(uri, target.name);
    return uri;
  });
  return Array.from(found, ([uri, name]) => ({ uri, name }));
}

function relativeTarget(
  from: string,
  destination: string,
  paths: ReadonlySet<string>,
) {
  const [raw, fragment] = destination.split(/#(.*)/s);
  if (!raw || /^[a-z][a-z0-9+.-]*:|^\/|\?/i.test(raw)) return;
  const segments = decodedParts(raw);
  if (!segments) return;
  const base = from.split("/").slice(0, -1);
  for (const part of segments) {
    if (part === ".") continue;
    if (part === "..") {
      if (!base.length) return;
      base.pop();
    } else base.push(part);
  }
  const path = base.join("/");
  if (paths.has(path))
    return { path, fragment: fragment === undefined ? "" : `#${fragment}` };
}

// Resolve ordinary inline Markdown destinations against the file containing
// them. The file manifest also gives every supporting file its exact URI.
const INLINE_DESTINATION =
  /(!?\[[^[\]\n]*\]\(\s*)(?:<([^>\n]+)>|([^\s()<>]+))(?=\s|\))/g;

export function forReading(
  text: string,
  name: string,
  from: string,
  paths: ReadonlySet<string>,
  revision: number,
): string {
  const pinned = visitAddresses(
    text,
    (target) =>
      skillUri(target.name, target.path, target.revision ?? revision) +
      (target.fragment ?? ""),
  );
  return pinned.replace(
    INLINE_DESTINATION,
    (
      original,
      start: string,
      angle: string | undefined,
      plain: string | undefined,
    ) => {
      const target = relativeTarget(from, angle ?? plain ?? "", paths);
      return target
        ? start + skillUri(name, target.path, revision) + target.fragment
        : original;
    },
  );
}
