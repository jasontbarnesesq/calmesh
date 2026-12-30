import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FileMappingStore } from "../src/state/mapping-store.js";

let directory: string;
let path: string;
let store: FileMappingStore;
const mapping = {
  key: "a".repeat(64),
  digest: "b".repeat(64),
  targetId: "test-copy",
  origin: {
    route: "c".repeat(64),
    source: "d".repeat(64),
    start: "2026-12-24",
    end: "2026-12-26",
  },
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "calmesh-test-"));
  path = join(directory, "mappings.json");
  store = new FileMappingStore(path);
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it("starts empty and persists additions, changes, and removals across instances", async () => {
  const empty = await store.load();
  expect(empty).toEqual({ revision: null, mappings: [] });
  const created = await store.save({ ...empty, mappings: [mapping] });
  const restarted = new FileMappingStore(path);
  expect(await restarted.load()).toEqual(created);
  const updated = await restarted.save({
    ...created,
    mappings: [{ ...mapping, digest: "c".repeat(64) }],
  });
  expect(updated.revision).not.toBe(created.revision);
  expect(await store.load()).toEqual(updated);
  await restarted.save({ ...updated, mappings: [] });
  expect((await store.load()).mappings).toEqual([]);
});

it("rejects stale writes and keeps the winning snapshot", async () => {
  const empty = await store.load();
  const winner = await store.save({ ...empty, mappings: [mapping] });
  await expect(new FileMappingStore(path).save(empty)).rejects.toThrow("revision changed");
  expect(await store.load()).toEqual(winner);
});

it("allows one writer for a shared revision", async () => {
  const empty = await store.load();
  const results = await Promise.allSettled([
    store.save({ ...empty, mappings: [mapping] }),
    new FileMappingStore(path).save(empty),
  ]);
  const winners = results.filter((result) => result.status === "fulfilled");
  expect(winners).toHaveLength(1);
  expect(await store.load()).toEqual(winners[0]?.value);
});

it.each(["{", '{"version":3,"mappings":[]}', '{"version":2,"mappings":[null]}'])(
  "preserves invalid mapping content %s",
  async (content) => {
    await writeFile(path, content);
    await expect(store.load()).rejects.toThrow("Invalid CalMesh mapping file");
    await expect(store.save({ revision: null, mappings: [mapping] })).rejects.toThrow(
      "Invalid CalMesh mapping file",
    );
    expect(await readFile(path, "utf8")).toBe(content);
  },
);

it("rejects duplicate mapping keys", async () => {
  await expect(store.save({ revision: null, mappings: [mapping, mapping] })).rejects.toThrow(
    "Invalid CalMesh mapping snapshot",
  );
  expect((await store.load()).revision).toBeNull();
});
