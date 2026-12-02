// Generates the synthetic incident ticket set (Theme 02 asks for 30+ tickets with repeated issues).
// Everything here is GENERATED demo data and labelled as such in tickets/tickets.json.
import fs from "node:fs";
import path from "node:path";

type FaultClass = "pool_exhausted" | "bad_deploy" | "upstream_latency" | "disk_full" | "cache_stale";
interface Fault { service: "checkout" | "payments"; name: FaultClass }
export interface Ticket { id: string; opened_at: string; service: string; title: string; symptom: string; fault_class: FaultClass; inject: Fault; variant: boolean; generated: true }

// The fault is injected on `inject.service`; the ticket reports what the on-call engineer sees at the edge.
const CLASSES: Array<{ fault_class: FaultClass; inject: Fault; titles: string[]; symptoms: string[]; variant?: Fault }> = [
  { fault_class: "pool_exhausted", inject: { service: "payments", name: "pool_exhausted" },
    titles: ["Checkout 502s spiking", "Payments returning 503", "Orders failing at payment step"],
    symptoms: ["checkout is failing for about a third of customers with 502", "gateway shows 502s, payments error rate climbing", "customers can add to cart but payment never completes"],
    variant: { service: "checkout", name: "pool_exhausted" } },
  { fault_class: "bad_deploy", inject: { service: "checkout", name: "bad_deploy" },
    titles: ["Every checkout request returns 500", "Checkout down after lunch", "TypeError in checkout"],
    symptoms: ["all checkout calls fail with 500 since about 20 minutes ago", "checkout is hard down, 100% errors", "gateway reports upstream 500 TypeError from checkout"] },
  { fault_class: "upstream_latency", inject: { service: "payments", name: "upstream_latency" },
    titles: ["Checkout timing out", "Gateway 504s", "Slow payments"],
    symptoms: ["checkout requests hang then fail with 504", "gateway timing out at 2s on every checkout", "payments p95 latency is way above SLO"] },
  { fault_class: "disk_full", inject: { service: "checkout", name: "disk_full" },
    titles: ["Checkout logs stopped", "No logs from checkout", "ENOSPC on checkout host"],
    symptoms: ["checkout stopped emitting logs and dashboards went blank", "log volume alerts firing for checkout", "checkout seems fine on metrics but logs are empty"] },
  { fault_class: "cache_stale", inject: { service: "checkout", name: "cache_stale" },
    titles: ["Total mismatch errors", "Orders charged wrong amount", "Checkout 500 total mismatch"],
    symptoms: ["customers see 'total mismatch' errors on checkout", "checkout failing with price mismatch between order and charge", "sku-2 orders fail with total mismatch"] },
];

export function generateTickets(count = 36, seed = 7): Ticket[] {
  let s = seed;
  const rnd = () => (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)];
  const out: Ticket[] = [];
  const start = Date.parse("2026-11-01T00:00:00Z");
  for (let i = 0; i < count; i++) {
    const c = CLASSES[i % CLASSES.length];
    const variant = Boolean(c.variant) && i >= CLASSES.length * 3 && rnd() < 0.5; // variants only appear after the base fault has recurred
    const inject = variant ? c.variant! : c.inject;
    out.push({
      id: `INC-${String(1001 + i)}`, opened_at: new Date(start + i * 19 * 3600_000 + rnd() * 3600_000).toISOString(),
      service: inject.service, title: pick(c.titles), symptom: pick(c.symptoms) + (variant ? " (different service than last time)" : ""),
      fault_class: c.fault_class, inject, variant, generated: true,
    });
  }
  return out.sort((a, b) => a.opened_at.localeCompare(b.opened_at));
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const tickets = generateTickets();
  const file = path.resolve("tickets/tickets.json");
  fs.writeFileSync(file, JSON.stringify({ _note: "GENERATED synthetic incident tickets for the MemorySRE demo. Not real incidents.", tickets }, null, 2));
  const byClass = tickets.reduce<Record<string, number>>((m, t) => ((m[t.fault_class] = (m[t.fault_class] ?? 0) + 1), m), {});
  console.log(`${tickets.length} tickets -> ${file}`, byClass, `variants: ${tickets.filter((t) => t.variant).length}`);
}
