import crypto from "node:crypto";
import { config, validateConfig } from "./config.js";

if (!config.isProd) {
  // Dev convenience: ephemeral secrets so `npm run dev` works with only DATABASE_URL.
  config.jwtSecret ||= crypto.randomBytes(32).toString("hex");
  config.encryptionKey ||= "dev-only-key-" + "x".repeat(32);
}
const problems = validateConfig();
if (problems.length) {
  console.error("Configuration error:\n - " + problems.join("\n - "));
  process.exit(1);
}

const { migrate, pool } = await import("./db.js");
const { seedAdmin } = await import("./auth.js");
const { createApp } = await import("./app.js");
const { startScheduler } = await import("./services.js");

await migrate();
await seedAdmin();
const stop = startScheduler();
const server = createApp().listen(config.port, "0.0.0.0", () => console.log(`Instagram AI Robot listening on :${config.port}`));

const shutdown = () => {
  stop();
  server.close(() => pool.end().then(() => process.exit(0)));
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
