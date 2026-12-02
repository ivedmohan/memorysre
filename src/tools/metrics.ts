import { config } from "../config.js";

export interface ServiceMetrics {
  service: string; version: string; uptime_s: number; requests_total: number; errors_total: number;
  error_rate: number; latency_p50_ms: number; latency_p95_ms: number; latency_p99_ms: number;
  pool_in_use: number; pool_max: number; active_faults?: string[];
}

/** Current metrics snapshot for one or all services. active_faults is stripped: the agent must find the cause itself. */
export async function metricsQuery(service?: string): Promise<ServiceMetrics[]> {
  const names = service ? [service] : Object.keys(config.services);
  const out: ServiceMetrics[] = [];
  for (const n of names) {
    const base = config.services[n];
    if (!base) throw new Error(`unknown service ${n}; known: ${Object.keys(config.services).join(", ")}`);
    try {
      const r = await fetch(`${base}/metrics.json`, { signal: AbortSignal.timeout(3000) });
      const m = (await r.json()) as ServiceMetrics;
      delete m.active_faults;
      out.push(m);
    } catch (e) {
      out.push({ service: n, version: "?", uptime_s: 0, requests_total: 0, errors_total: 0, error_rate: 1, latency_p50_ms: 0, latency_p95_ms: 0, latency_p99_ms: 0, pool_in_use: 0, pool_max: 0, active_faults: undefined, ...({ unreachable: String(e) } as object) });
    }
  }
  return out;
}
