import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { configSchema, type CalmeshConfig } from "./schema.js";

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly issues: string[] = [],
  ) {
    super(issues.length ? `${message}\n  - ${issues.join("\n  - ")}` : message);
    this.name = "ConfigError";
  }
}

/** Validate an already-parsed config object. */
export function parseConfig(raw: unknown): CalmeshConfig {
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map(
      (i) => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`,
    );
    throw new ConfigError("Invalid CalMesh config", issues);
  }
  return result.data;
}

/** Read and validate a YAML config file. */
export async function loadConfig(path: string): Promise<CalmeshConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new ConfigError(
      code === "ENOENT"
        ? `Config file not found: ${path} (copy config/calmesh.config.example.yaml to start)`
        : `Could not read config file ${path}: ${String(err)}`,
    );
  }

  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new ConfigError(`Config file ${path} is not valid YAML: ${(err as Error).message}`);
  }
  return parseConfig(raw);
}
