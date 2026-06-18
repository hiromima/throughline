import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { StreamEvent } from "./types.js";

export interface CursorState {
  watermark: string;
  seen: string[];
}

const MAX_SEEN = 5_000;

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, val]) => [key, stable(val)]),
    );
  }
  return value;
}

function eventKey(e: StreamEvent): string {
  return createHash("sha256")
    .update(JSON.stringify(stable(e)))
    .digest("base64url");
}

/**
 * A per-reader cursor: the last watermark plus recently seen event fingerprints.
 *
 * Each AI keeps its OWN cursor file. Sharing a cursor between tools causes one
 * to mark events read and the other to miss them — the single most important
 * operational rule of the protocol.
 *
 * Legacy cursor files that contain only an ISO timestamp still read correctly.
 */
export class Cursor {
  constructor(private readonly path: string) {}

  read(): string {
    return this.readState().watermark;
  }

  readState(): CursorState {
    try {
      const raw = readFileSync(this.path, "utf8").trim();
      if (!raw) return { watermark: "", seen: [] };
      if (!raw.startsWith("{")) return { watermark: raw, seen: [] };
      const parsed = JSON.parse(raw) as Partial<CursorState>;
      return {
        watermark: typeof parsed.watermark === "string" ? parsed.watermark : "",
        seen: Array.isArray(parsed.seen)
          ? parsed.seen.filter((s): s is string => typeof s === "string")
          : [],
      };
    } catch {
      return { watermark: "", seen: [] };
    }
  }

  write(ts: string): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, ts);
  }

  writeState(state: CursorState): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, `${JSON.stringify(state)}\n`);
  }

  unread(events: StreamEvent[]): StreamEvent[] {
    const state = this.readState();
    if (state.seen.length === 0 && state.watermark) {
      return events.filter((e) => (e.ts ?? "") > state.watermark);
    }
    const seen = new Set(state.seen);
    return events.filter((e) => !seen.has(eventKey(e)));
  }

  checkpoint(events: StreamEvent[]): void {
    if (events.length === 0) return;
    const state = this.readState();
    const seen = new Set(state.seen);
    let watermark = state.watermark;
    for (const e of events) {
      seen.add(eventKey(e));
      if ((e.ts ?? "") > watermark) watermark = e.ts;
    }
    this.writeState({
      watermark,
      seen: Array.from(seen).slice(-MAX_SEEN),
    });
  }
}
