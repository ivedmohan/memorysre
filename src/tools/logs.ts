import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";

export interface LogLine { ts: string; service: string; version?: string; level: string; msg: string; [k: string]: unknown }

export interface LogSearchInput { service?: string; level?: "error" | "warn" | "info"; contains?: string; sinceMinutes?: number; limit?: number }

/** Search the JSON logs each service writes to the shared log volume. */
export function logSearch(input: LogSearchInput): { matched: number; lines: LogLine[] } {
  const services = input.service ? [input.service] : Object.keys(config.services);
  const since = Date.now() - (input.sinceMinutes ?? 15) * 60_000;
  const limit = input.limit ?? 20;
  const out: LogLine[] = [];
  let matched = 0;
  for (const svc of services) {
    const file = path.join(config.logDir, `${svc}.log`);
    if (!fs.existsSync(file)) continue;
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      let obj: LogLine;
      try { obj = JSON.parse(lines[i]); } catch { continue; }
      if (new Date(obj.ts).getTime() < since) break;
      if (input.level && obj.level !== input.level) continue;
      if (input.contains && !JSON.stringify(obj).toLowerCase().includes(input.contains.toLowerCase())) continue;
      matched++;
      if (out.length < limit) out.push(obj);
    }
  }
  out.sort((a, b) => b.ts.localeCompare(a.ts));
  return { matched, lines: out.slice(0, limit) };
}
