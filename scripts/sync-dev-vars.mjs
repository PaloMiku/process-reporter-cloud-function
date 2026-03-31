import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

const cwd = process.cwd();
const envPath = path.join(cwd, ".env");
const outputPath = path.join(cwd, ".dev.vars");

if (!fs.existsSync(envPath)) {
  console.error("[env:sync] Missing .env file. Copy .env.example to .env first.");
  process.exit(1);
}

const raw = fs.readFileSync(envPath, "utf8");
const parsed = dotenv.parse(raw);

const allowList = [
  "REPORT_TOKEN",
  "REPORT_PATH",
  "REPORT_LATEST_PATH",
  "REQUIRE_READ_TOKEN",
  "PUBLIC_CACHE_SECONDS",
  "RATE_LIMIT_PER_MINUTE",
  "ALLOW_ORIGIN",
  "ALLOW_ORIGINS",
];

const lines = [
  "# Auto-generated from .env by pnpm run env:sync",
  "# Do not edit manually; edit .env instead.",
  "",
];

for (const key of allowList) {
  if (!(key in parsed)) {
    continue;
  }

  const value = String(parsed[key] ?? "");
  lines.push(`${key}=${JSON.stringify(value)}`);
}

fs.writeFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
console.log(`[env:sync] Wrote ${outputPath}`);
