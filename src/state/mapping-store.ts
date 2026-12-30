import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { CopyMapping } from "../core/reconcile.js";

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const time = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const origin = z.strictObject({ route: hash, source: hash, start: time, end: time });
const snapshotSchema = z
  .strictObject({
    version: z.literal(2),
    revision: z.string().uuid(),
    mappings: z.array(
      z.strictObject({ key: hash, digest: hash, targetId: z.string().min(1), origin }),
    ),
  })
  .refine(({ mappings }) => new Set(mappings.map(({ key }) => key)).size === mappings.length);

export interface MappingSnapshot {
  revision: string | null;
  mappings: readonly CopyMapping[];
}

export interface MappingStore {
  load(): Promise<MappingSnapshot>;
  save(snapshot: MappingSnapshot): Promise<MappingSnapshot>;
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export class FileMappingStore implements MappingStore {
  constructor(private readonly path = "state/mappings.json") {}

  async load(): Promise<MappingSnapshot> {
    let content: string;
    try {
      content = await readFile(this.path, "utf8");
    } catch (error) {
      if (hasCode(error, "ENOENT")) return { revision: null, mappings: [] };
      throw error;
    }

    try {
      const { revision, mappings } = snapshotSchema.parse(JSON.parse(content));
      return { revision, mappings };
    } catch {
      throw new Error("Invalid CalMesh mapping file");
    }
  }

  /** Saves mappings after confirmed destination writes using the revision returned by load. */
  async save(snapshot: MappingSnapshot): Promise<MappingSnapshot> {
    const next = snapshotSchema.safeParse({
      version: 2,
      revision: randomUUID(),
      mappings: snapshot.mappings,
    });
    if (!next.success) throw new Error("Invalid CalMesh mapping snapshot");

    await mkdir(dirname(this.path), { recursive: true });
    const lockPath = this.path + ".lock";
    const lock = await open(lockPath, "wx", 0o600).catch((error: unknown) => {
      if (hasCode(error, "EEXIST")) throw new Error("CalMesh mapping file is locked");
      throw error;
    });

    try {
      const current = await this.load();
      if (current.revision !== snapshot.revision)
        throw new Error("CalMesh mapping revision changed");

      const tempPath = this.path + "." + next.data.revision + ".tmp";
      const temp = await open(tempPath, "wx", 0o600);
      try {
        try {
          await temp.writeFile(JSON.stringify(next.data) + "\n", "utf8");
          await temp.sync();
        } finally {
          await temp.close();
        }
        await rename(tempPath, this.path);
      } finally {
        await rm(tempPath, { force: true });
      }

      return { revision: next.data.revision, mappings: next.data.mappings };
    } finally {
      await lock.close();
      await rm(lockPath);
    }
  }
}
