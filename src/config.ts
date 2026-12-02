import fs from "node:fs";
import path from "node:path";

// Minimal .env loader (no dotenv dependency). Never logs values.
const envPath = path.resolve(process.cwd(), ".env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
  }
}

export const config = {
  engineer: process.env.MEMORYSRE_ENGINEER || "engineer-a",
  databaseUrl: process.env.DATABASE_URL || "postgres://memorysre:memorysre@localhost:5433/memorysre",
  gatewayUrl: process.env.GATEWAY_URL || "http://localhost:8081",
  logDir: process.env.LOG_DIR || path.resolve(process.cwd(), "logs"),
  services: {
    gateway: process.env.GATEWAY_URL || "http://localhost:8081",
    checkout: process.env.CHECKOUT_URL || "http://localhost:8082",
    payments: process.env.PAYMENTS_URL || "http://localhost:8083",
  } as Record<string, string>,
  meko: {
    url: process.env.MEKO_MCP_URL || "https://mcp.mekodata.ai/mcp",
    apiKey: process.env.MEKO_API_KEY || "",
    datapackId: process.env.MEKO_DATAPACK_ID || "",
  },
  model: process.env.MEMORYSRE_MODEL || "claude-opus-5-5",
};

export function requireMeko(): void {
  if (!config.meko.apiKey) throw new Error("MEKO_API_KEY is not set (put it in .env)");
}
