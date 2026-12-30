import type { MappingStore } from "../state/mapping-store.js";
import type { CopyMapping, CopyOperation, EventCopy } from "./reconcile.js";

/** Destination calendar that can hold CalMesh copies. All methods must be safe to repeat. */
export interface CopyWriter {
  /** Creates the copy, or takes over an identical-key copy left by an interrupted run. */
  create(key: string, event: EventCopy): Promise<{ targetId: string }>;
  /** Replaces the copy, recreating it if it was removed at the destination. */
  update(key: string, targetId: string, event: EventCopy): Promise<{ targetId: string }>;
  /** Removes the copy; already gone counts as success. */
  delete(key: string, targetId: string): Promise<void>;
}

export interface ApplyResult {
  create: number;
  update: number;
  delete: number;
  failed: number;
  /** Operations not attempted because the run stopped early. */
  notAttempted: number;
  /** First failure, for reporting. */
  error?: unknown;
}

const SAVE_EVERY = 25;
const MAX_CONSECUTIVE_FAILURES = 5;

/**
 * Applies planned operations one at a time, recording each only after the destination
 * confirms it. One failed event doesn't block the others, but a run of failures (or a
 * fatal one, such as rejected credentials) stops the run. Failed operations have no
 * recorded change, so the next run plans them again.
 */
export async function applyOperations(input: {
  operations: readonly CopyOperation[];
  store: MappingStore;
  writer: CopyWriter;
  isFatal?: (error: unknown) => boolean;
}): Promise<ApplyResult> {
  const { operations, store, writer } = input;
  const result: ApplyResult = { create: 0, update: 0, delete: 0, failed: 0, notAttempted: 0 };
  let snapshot = await store.load();
  const mappings = new Map<string, CopyMapping>(snapshot.mappings.map((m) => [m.key, m]));
  let unsaved = 0;
  const save = async () => {
    if (!unsaved) return;
    snapshot = await store.save({ revision: snapshot.revision, mappings: [...mappings.values()] });
    unsaved = 0;
  };

  let consecutive = 0;
  for (const [index, op] of operations.entries()) {
    try {
      if (op.kind === "delete") {
        await writer.delete(op.key, op.targetId);
        mappings.delete(op.key);
      } else {
        const { targetId } =
          op.kind === "create"
            ? await writer.create(op.key, op.event)
            : await writer.update(op.key, op.targetId, op.event);
        mappings.set(op.key, {
          key: op.key,
          targetId,
          digest: op.digest,
          origin: op.origin,
        });
      }
    } catch (error) {
      result.failed++;
      result.error ??= error;
      if (input.isFatal?.(error) || ++consecutive >= MAX_CONSECUTIVE_FAILURES) {
        result.notAttempted = operations.length - index - 1;
        break;
      }
      continue;
    }
    consecutive = 0;
    result[op.kind]++;
    if (++unsaved >= SAVE_EVERY) await save();
  }
  await save();
  return result;
}
