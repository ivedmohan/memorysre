-- Service catalog, deploy history and incident tickets. Seed data is GENERATED for the demo.
CREATE TABLE service_catalog (
  name text PRIMARY KEY,
  owner_team text NOT NULL,
  port int NOT NULL,
  upstreams text[] NOT NULL DEFAULT '{}',
  slo_availability numeric NOT NULL,
  slo_p95_ms int NOT NULL,
  runbook_url text
);
INSERT INTO service_catalog VALUES
 ('gateway',  'edge',     8081, '{checkout}', 99.9, 800,  'runbooks/gateway.md'),
 ('checkout', 'commerce', 8082, '{payments}', 99.9, 500,  'runbooks/checkout.md'),
 ('payments', 'payments', 8083, '{}',         99.95, 300, 'runbooks/payments.md');

CREATE TABLE deploy_history (
  id serial PRIMARY KEY,
  service text NOT NULL REFERENCES service_catalog(name),
  version text NOT NULL,
  deployed_at timestamptz NOT NULL,
  author text NOT NULL,
  change_summary text NOT NULL
);
INSERT INTO deploy_history (service, version, deployed_at, author, change_summary) VALUES
 ('payments', '3.8.1', now() - interval '9 days', 'priya',  'bump pg driver to 8.13'),
 ('payments', '3.8.2', now() - interval '6 days', 'arjun',  'add idempotency keys on /charge'),
 ('checkout', '5.11.4', now() - interval '5 days', 'meera', 'price cache TTL 60s -> 300s'),
 ('gateway',  '2.4.1', now() - interval '3 days', 'dev',    'tighten upstream timeout to 2000ms'),
 ('checkout', '5.12.0', now() - interval '20 minutes', 'arjun', 'read payment timeouts from config.payments (new config block)');

CREATE TABLE incident_tickets (
  id text PRIMARY KEY,
  opened_at timestamptz NOT NULL,
  service text NOT NULL,
  title text NOT NULL,
  symptom text NOT NULL,
  fault_class text NOT NULL,
  resolved boolean NOT NULL DEFAULT false,
  root_cause text,
  fix text
);
