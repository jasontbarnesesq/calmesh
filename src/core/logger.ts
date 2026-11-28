import { pino, type DestinationStream, type Logger } from "pino";
import { redact, scrubString } from "./redact.js";

export type { Logger };

export interface LoggerOptions {
  level?: string;
  /** Output stream; defaults to stdout. Tests pass a capture stream. */
  destination?: DestinationStream;
}

/**
 * Structured JSON logger that redacts every log object and scrubs the message.
 * Use this logger instead of console.*. Lint enforces it outside the CLI.
 */
export function createLogger(opts: LoggerOptions = {}): Logger {
  return pino(
    {
      level: opts.level ?? process.env.CALMESH_LOG_LEVEL ?? "info",
      base: null,
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        level: (label) => ({ level: label }),
        log: (obj) => redact(obj),
      },
      hooks: {
        logMethod(args, method) {
          const scrubbed = args.map((a) => (typeof a === "string" ? scrubString(a) : a));
          method.apply(this, scrubbed as Parameters<typeof method>);
        },
      },
    },
    opts.destination,
  );
}
