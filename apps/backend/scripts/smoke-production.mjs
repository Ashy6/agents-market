const baseUrl = (process.env.AGENTS_MARKET_API_URL || "https://api.market.twin-ai.online/api").replace(/\/$/, "");
const requestTimeoutMs = Number(process.env.AGENTS_MARKET_SMOKE_TIMEOUT_MS || 15_000);

if (typeof fetch !== "function") {
  console.error("Production smoke tests require Node.js 20 or newer.");
  process.exit(1);
}

const checks = [
  ["health", "/health", (body) => body?.ok === true],
  ["healthcheck", "/healthcheck", (body) => body?.status === "ok"],
  ["agents", "/agents", (body) => Array.isArray(body?.items) && body.items.length > 0],
  ["models", "/models", (body) => Array.isArray(body?.items) && body.items.length > 0],
  ["projects", "/projects", (body) => Array.isArray(body?.items)],
];

let failed = false;
for (const [name, path, validate] of checks) {
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    const body = await response.json();
    const ok = response.ok && validate(body);
    console.log(`${ok ? "PASS" : "FAIL"} ${name} ${response.status}`);
    if (!ok) failed = true;
  } catch (error) {
    failed = true;
    console.error(`FAIL ${name} ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (failed) process.exitCode = 1;
