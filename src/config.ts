const env = process.env;

export const config = {
  port: Number(env.PORT ?? 8080),
  databaseUrl: env.DATABASE_URL ?? "postgres://robot:robot@localhost:5432/robot",
  jwtSecret: env.JWT_SECRET ?? "",
  encryptionKey: env.TOKEN_ENCRYPTION_KEY ?? "",
  adminEmail: env.ADMIN_EMAIL ?? "",
  adminPassword: env.ADMIN_PASSWORD ?? "",
  allowRegistration: env.ALLOW_REGISTRATION === "true",
  forceDemo: env.DEMO_MODE === "true",
  isProd: env.NODE_ENV === "production",
  meta: {
    appSecret: env.META_APP_SECRET ?? "",
    verifyToken: env.META_WEBHOOK_VERIFY_TOKEN ?? "",
    graphVersion: env.META_GRAPH_VERSION ?? "v21.0",
  },
  ai: {
    apiKey: env.OPENAI_API_KEY ?? "",
    baseUrl: (env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, ""),
    model: env.OPENAI_MODEL ?? "gpt-4o-mini",
  },
};

/** Fail fast on weak or missing secrets in production; generate ephemeral ones in dev. */
export function validateConfig(): string[] {
  const problems: string[] = [];
  if (config.jwtSecret.length < 32) problems.push("JWT_SECRET must be at least 32 characters");
  if (config.encryptionKey.length < 32) problems.push("TOKEN_ENCRYPTION_KEY must be at least 32 characters");
  return problems;
}
