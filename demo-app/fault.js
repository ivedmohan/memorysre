// usage: node demo-app/fault.js <service> <fault> on|off   e.g. node demo-app/fault.js payments pool_exhausted on
const [service, name, state] = process.argv.slice(2);
const ports = { gateway: 8081, checkout: 8082, payments: 8083 };
if (!ports[service] || !name || !["on", "off"].includes(state)) {
  console.error("usage: node demo-app/fault.js <gateway|checkout|payments> <fault> on|off");
  process.exit(1);
}
const r = await fetch(`http://localhost:${ports[service]}/admin/fault`, { method: "POST", body: JSON.stringify({ name, on: state === "on" }) });
console.log(await r.text());
