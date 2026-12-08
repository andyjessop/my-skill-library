import { forReading, readAddress, references, skillUri } from "./links.ts";
import {
  asBase64,
  decodeText,
  isMarkdown,
  type PreparedSkill,
  SkillError,
} from "./skill-format.ts";

type Version = {
  name: string;
  revision: number;
  digest: string | null;
  description: string;
};
type FileRow = {
  path: string;
  hash: string;
  encoding: "text" | "base64";
  size: number;
};
type Edge = { name: string; path: string; target: string };

const snapshot = `WITH latest AS (
  SELECT name, max(revision) AS revision FROM versions WHERE revision <= ? GROUP BY name
)`;

function card(row: Version, revision: number) {
  return {
    name: row.name,
    description: row.description,
    uri: skillUri(row.name, "SKILL.md", revision),
    changed_at_revision: row.revision,
  };
}

function words(text: string) {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

const commonWords = new Set(
  "a an the and or of to for in on with from by is are be as at it its this that my me we please can could would you your do does how what when where why".split(
    " ",
  ),
);

function keywordScore(row: Version, terms: string[]) {
  const name = new Set(words(row.name));
  const description = new Set(words(row.description));
  return terms.reduce(
    (score, term) =>
      score + (name.has(term) ? 3 : 0) + (description.has(term) ? 1 : 0),
    0,
  );
}

export class Store {
  private readonly sql: SqlStorage;

  constructor(private readonly storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS versions (
        revision INTEGER PRIMARY KEY, name TEXT NOT NULL, digest TEXT, description TEXT NOT NULL,
        action TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS versions_by_name ON versions(name, revision);
      CREATE TABLE IF NOT EXISTS files (
        revision INTEGER NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL,
        encoding TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (revision, path)
      );
      CREATE TABLE IF NOT EXISTS blobs (
        hash TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (hash, part)
      );
      CREATE TABLE IF NOT EXISTS links (
        revision INTEGER NOT NULL, path TEXT NOT NULL, target_name TEXT NOT NULL, target TEXT NOT NULL,
        PRIMARY KEY (revision, path, target)
      );
      CREATE INDEX IF NOT EXISTS links_to ON links(target_name, revision);
    `);
  }

  private head() {
    return this.sql
      .exec<{ head: number }>(
        "SELECT coalesce(max(revision), 0) AS head FROM versions",
      )
      .one().head;
  }

  private selectRevision(requested?: number) {
    const current = this.head();
    if (requested !== undefined && requested > current)
      throw new SkillError(
        "revision_not_found",
        "That revision does not exist.",
        { current_revision: current },
      );
    return requested ?? current;
  }

  private checkExpected(expected: number) {
    const current = this.head();
    if (expected !== current)
      throw new SkillError(
        "conflict",
        "Another edit changed the collection. Inspect list_changes before retrying.",
        { current_revision: current },
      );
  }

  private version(name: string, revision: number) {
    return this.sql
      .exec<Version>(
        "SELECT name, revision, digest, description FROM versions WHERE name = ? AND revision <= ? ORDER BY revision DESC LIMIT 1",
        name,
        revision,
      )
      .toArray()[0];
  }

  private liveVersion(name: string, revision: number) {
    const row = this.version(name, revision);
    if (!row?.digest)
      throw new SkillError(
        "skill_not_found",
        `No skill named ${name} exists at revision ${revision}.`,
      );
    return row;
  }

  private active(revision: number) {
    return this.sql
      .exec<Version>(
        snapshot +
          `
      SELECT v.name, v.revision, v.digest, v.description FROM versions v JOIN latest USING (name, revision)
      WHERE v.digest IS NOT NULL ORDER BY v.name`,
        revision,
      )
      .toArray();
  }

  list(requested?: number) {
    const revision = this.selectRevision(requested);
    return {
      revision,
      skills: this.active(revision).map((row) => card(row, revision)),
    };
  }

  search(query: string, limit: number, requested?: number) {
    const revision = this.selectRevision(requested);
    const terms = [...new Set(words(query))].filter(
      (term) => !commonWords.has(term),
    );
    const results = this.active(revision)
      .map((row) => ({ row, score: keywordScore(row, terms) }))
      .filter((match) => match.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((match) => card(match.row, revision));
    return { revision, results };
  }

  read(uri: string, requested: number | undefined, forUse: boolean) {
    const target = readAddress(uri);
    if (
      requested !== undefined &&
      target.revision !== undefined &&
      requested !== target.revision
    ) {
      throw new SkillError(
        "revision_mismatch",
        "The URI and revision argument specify different snapshots.",
      );
    }
    const revision = this.selectRevision(requested ?? target.revision);
    const version = this.liveVersion(target.name, revision);
    const files = this.sql
      .exec<FileRow>(
        "SELECT path, hash, encoding, size FROM files WHERE revision = ? ORDER BY path",
        version.revision,
      )
      .toArray();
    const file = files.find((item) => item.path === target.path);
    if (!file)
      throw new SkillError(
        "file_not_found",
        `No file named ${target.path} exists in this skill at revision ${revision}.`,
      );
    const bytes = new Uint8Array(file.size);
    let offset = 0;
    for (const { bytes: chunk } of this.sql.exec<{ bytes: ArrayBuffer }>(
      "SELECT bytes FROM blobs WHERE hash = ? ORDER BY part",
      file.hash,
    )) {
      bytes.set(new Uint8Array(chunk), offset);
      offset += chunk.byteLength;
    }
    if (offset !== file.size) throw new Error("Stored file is incomplete");
    const result = {
      revision,
      name: target.name,
      path: file.path,
      uri: skillUri(target.name, file.path, revision),
      ...(file.path === "SKILL.md"
        ? {
            files: files.map(({ path, size, encoding }) => ({
              path,
              size,
              encoding,
              uri: skillUri(target.name, path, revision),
            })),
          }
        : {}),
    };
    if (file.encoding === "base64")
      return { ...result, content_base64: asBase64(bytes) };
    const text = decodeText(bytes);
    return {
      ...result,
      content:
        forUse && isMarkdown(file.path)
          ? forReading(
              text,
              target.name,
              file.path,
              new Set(files.map((item) => item.path)),
              revision,
            )
          : text,
    };
  }

  history(name: string | undefined, limit: number, before?: number) {
    const revision = this.head();
    const where = name === undefined ? "" : " AND name = ?";
    const args = name === undefined ? [] : [name];
    const rows = this.sql
      .exec<{
        revision: number;
        name: string;
        action: string;
        reason: string;
        created_at: string;
      }>(
        "SELECT revision, name, action, reason, created_at FROM versions WHERE revision < ?" +
          where +
          " ORDER BY revision DESC LIMIT ?",
        before ?? revision + 1,
        ...args,
        limit + 1,
      )
      .toArray();
    const versions = rows.slice(0, limit);
    return {
      revision,
      versions,
      next_before: rows.length > limit ? versions[limit - 1].revision : null,
    };
  }

  changes(since: number, requested?: number) {
    const revision = this.selectRevision(requested);
    if (since > revision)
      throw new SkillError(
        "invalid_range",
        "since must be at or before the ending revision.",
      );
    const before = new Map(
      this.active(since).map((row) => [row.name, row.digest]),
    );
    const added: string[] = [];
    const modified: string[] = [];
    for (const row of this.active(revision)) {
      if (!before.has(row.name)) added.push(row.name);
      else if (before.get(row.name) !== row.digest) modified.push(row.name);
      before.delete(row.name);
    }
    return { since, revision, added, modified, removed: [...before.keys()] };
  }

  links(name: string, requested?: number) {
    const revision = this.selectRevision(requested);
    const own = this.liveVersion(name, revision);
    const edge = (row: Edge) => {
      const target = readAddress(row.target);
      return {
        from: skillUri(row.name, row.path, revision),
        to: skillUri(target.name, target.path, target.revision ?? revision),
      };
    };
    const outgoing = this.sql
      .exec<Edge>(
        "SELECT ? AS name, path, target FROM links WHERE revision = ? ORDER BY path, target",
        name,
        own.revision,
      )
      .toArray()
      .map(edge);
    const incoming = this.sql
      .exec<Edge>(
        snapshot +
          `
      SELECT latest.name, l.path, l.target FROM latest JOIN links l ON latest.revision = l.revision
      WHERE l.target_name = ? ORDER BY latest.name, l.path, l.target`,
        revision,
        name,
      )
      .toArray()
      .map(edge);
    return { revision, incoming, outgoing };
  }

  private record(
    name: string,
    digest: string | null,
    description: string,
    action: string,
    reason: string,
  ) {
    return this.sql
      .exec<{ revision: number }>(
        "INSERT INTO versions(name, digest, description, action, reason, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING revision",
        name,
        digest,
        description,
        action,
        reason,
        new Date().toISOString(),
      )
      .one().revision;
  }

  write(skill: PreparedSkill, expected: number, reason: string) {
    return this.storage.transactionSync(() => {
      this.checkExpected(expected);
      const old = this.version(skill.name, expected);
      if (old?.digest === skill.digest)
        return { status: "unchanged", revision: expected, name: skill.name };
      const status = old?.digest ? "updated" : "created";
      const revision = this.record(
        skill.name,
        skill.digest,
        skill.description,
        status,
        reason,
      );
      for (const file of skill.files) {
        this.sql.exec(
          "INSERT INTO files VALUES (?, ?, ?, ?, ?)",
          revision,
          file.path,
          file.hash,
          file.encoding,
          file.bytes.byteLength,
        );
        // Keep each blob row below the SQLite row limit, even for large attachments.
        const chunkSize = 512 * 1024;
        for (let offset = 0; offset < file.bytes.length; offset += chunkSize) {
          this.sql.exec(
            "INSERT OR IGNORE INTO blobs VALUES (?, ?, ?)",
            file.hash,
            offset / chunkSize,
            file.bytes.slice(offset, offset + chunkSize).buffer,
          );
        }
        if (file.text !== null && isMarkdown(file.path)) {
          for (const target of references(file.text)) {
            if (target.name !== skill.name)
              this.sql.exec(
                "INSERT INTO links VALUES (?, ?, ?, ?)",
                revision,
                file.path,
                target.name,
                target.uri,
              );
          }
        }
      }
      return {
        status,
        revision,
        name: skill.name,
        uri: skillUri(skill.name, "SKILL.md", revision),
      };
    });
  }

  remove(name: string, expected: number, reason: string) {
    return this.storage.transactionSync(() => {
      this.checkExpected(expected);
      this.liveVersion(name, expected);
      return {
        status: "deleted",
        name,
        revision: this.record(name, null, "", "deleted", reason),
      };
    });
  }

  restore(name: string, source: number, expected: number, reason: string) {
    return this.storage.transactionSync(() => {
      this.checkExpected(expected);
      const saved = this.liveVersion(name, this.selectRevision(source));
      if (this.version(name, expected)?.digest === saved.digest)
        return { status: "unchanged", revision: expected, name };
      const revision = this.record(
        name,
        saved.digest,
        saved.description,
        "restored",
        reason,
      );
      this.sql.exec(
        "INSERT INTO files SELECT ?, path, hash, encoding, size FROM files WHERE revision = ?",
        revision,
        saved.revision,
      );
      this.sql.exec(
        "INSERT INTO links SELECT ?, path, target_name, target FROM links WHERE revision = ?",
        revision,
        saved.revision,
      );
      return {
        status: "restored",
        revision,
        name,
        uri: skillUri(name, "SKILL.md", revision),
      };
    });
  }
}
