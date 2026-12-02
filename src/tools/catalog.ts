import pg from "pg";
import { config } from "../config.js";

// T3 lives here: the service catalog and deploy history in Postgres.
// Swap DATABASE_URL for a Meko AMP endpoint (Postgres inside the datapack) and nothing else changes.
let pool: pg.Pool | undefined;
function db() { return (pool ??= new pg.Pool({ connectionString: config.databaseUrl, max: 3 })); }

export async function deployHistory(service?: string, limit = 10) {
  const { rows } = await db().query(
    `select service, version, deployed_at, author, change_summary,
            round(extract(epoch from (now() - deployed_at))/60)::int as minutes_ago
       from deploy_history ${service ? "where service = $2" : ""}
      order by deployed_at desc limit $1`,
    service ? [limit, service] : [limit],
  );
  return rows;
}

export async function serviceCatalog(service?: string) {
  const { rows } = await db().query(
    `select name, owner_team, port, upstreams, slo_availability, slo_p95_ms, runbook_url
       from service_catalog ${service ? "where name = $1" : ""} order by name`,
    service ? [service] : [],
  );
  return rows;
}

/** Read-only SQL for the agent. Only SELECT is allowed. */
export async function catalogSql(sql: string) {
  if (!/^\s*select\b/i.test(sql) || /;\s*\S/.test(sql)) throw new Error("only a single SELECT statement is allowed");
  const { rows } = await db().query({ text: sql, rowMode: "array" });
  return rows.slice(0, 50);
}

export async function recordTicket(t: { id: string; opened_at: string; service: string; title: string; symptom: string; fault_class: string }) {
  await db().query(
    `insert into incident_tickets (id, opened_at, service, title, symptom, fault_class) values ($1,$2,$3,$4,$5,$6)
     on conflict (id) do nothing`,
    [t.id, t.opened_at, t.service, t.title, t.symptom, t.fault_class],
  );
}

export async function resolveTicket(id: string, root_cause: string, fix: string) {
  await db().query(`update incident_tickets set resolved = true, root_cause = $2, fix = $3 where id = $1`, [id, root_cause, fix]);
}

export async function closeDb() { await pool?.end(); pool = undefined; }
