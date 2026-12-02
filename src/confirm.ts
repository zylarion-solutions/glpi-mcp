/**
 * Two-step confirmation for risky changes (configuration, bulk updates, deletes).
 *
 * The first call returns a preview and a one-time code. The code is bound to the
 * tool, the GLPI user, the exact arguments and the state the preview was computed
 * from: if any of them differs when the code comes back (someone changed the item
 * meanwhile, or the arguments were altered), the code is refused and a fresh
 * preview is needed. Codes expire after 10 minutes and work once.
 */
import { createHash, randomBytes } from "node:crypto";

const TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 2000;
/** Pending codes per user: one user cannot push out everybody else's. */
const MAX_PER_OWNER = 20;

/** JSON with sorted keys, so equal objects hash the same whatever their key order. */
export function canonical(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

export class ConfirmationStore {
  private readonly pending = new Map<string, { hash: string; expiresAt: number; owner: string }>();

  issue(binding: unknown, owner = "", now = Date.now()): string {
    this.sweep(now);
    const mine = [...this.pending].filter(([, e]) => e.owner === owner);
    if (mine.length >= MAX_PER_OWNER) this.pending.delete(mine[0][0]);
    if (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest) this.pending.delete(oldest);
    }
    const code = randomBytes(9).toString("base64url");
    this.pending.set(code, { hash: digest(binding), expiresAt: now + TTL_MS, owner });
    return code;
  }

  /** True once for a valid code whose binding matches; the code is spent either way. */
  consume(code: string, binding: unknown, now = Date.now()): boolean {
    const entry = this.pending.get(code);
    if (!entry) return false;
    this.pending.delete(code);
    return entry.expiresAt > now && entry.hash === digest(binding);
  }

  sweep(now = Date.now()) {
    for (const [code, e] of this.pending) if (e.expiresAt <= now) this.pending.delete(code);
  }

  get size() {
    return this.pending.size;
  }
}

/** One store per process: HTTP mode builds an MCP server per request, so it cannot live there. */
export const confirmations = new ConfirmationStore();

export const CONFIRMATION_TTL_SECONDS = TTL_MS / 1000;
