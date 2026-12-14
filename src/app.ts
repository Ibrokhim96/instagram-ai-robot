import express, { type NextFunction, type Request, type Response } from "express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { config } from "./config.js";
import { encrypt, verifyMetaSignature } from "./crypto.js";
import { one, pool, query } from "./db.js";
import { COOKIE, hashPassword, issueSession, login, requireAuth, requireJson, type AuthedRequest } from "./auth.js";
import { generateContent, hashtagIdeas, aiEnabled } from "./ai.js";
import { verifyToken } from "./instagram.js";
import { clientForAccount, growthReport, handleIncoming, publishPost, seedDemoHistory, snapshotAccount, type Account } from "./services.js";

const wrap = (fn: (req: AuthedRequest, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
  fn(req as AuthedRequest, res).catch(next);

const publicAccount = (a: Account) => ({
  id: a.id, ig_user_id: a.ig_user_id, username: a.username, is_demo: a.is_demo, followers: a.followers,
  brand_voice: a.brand_voice, auto_dm: a.auto_dm, auto_comment: a.auto_comment,
  has_token: Boolean(a.token_encrypted), // the token itself is never returned
});

async function ownedAccount(req: AuthedRequest, id: string): Promise<Account | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
  return one<Account>(`SELECT * FROM accounts WHERE id = $1 AND user_id = $2`, [id, req.userId]);
}

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], imgSrc: ["'self'", "data:", "https:"], styleSrc: ["'self'"], scriptSrc: ["'self'"], connectSrc: ["'self'"] } } }));

  app.get("/healthz", wrap(async (_req, res) => {
    await pool.query("SELECT 1");
    res.json({ ok: true });
  }));

  /* ----- Meta webhooks (signature-verified, raw body) ----- */
  app.get("/webhooks/meta", (req, res) => {
    if (req.query["hub.mode"] === "subscribe" && config.meta.verifyToken && req.query["hub.verify_token"] === config.meta.verifyToken) {
      return res.status(200).send(String(req.query["hub.challenge"]));
    }
    res.sendStatus(403);
  });
  app.post("/webhooks/meta", express.raw({ type: "*/*", limit: "1mb" }), wrap(async (req, res) => {
    const raw = req.body as Buffer;
    if (!verifyMetaSignature(raw, req.header("x-hub-signature-256"), config.meta.appSecret)) return res.sendStatus(401);
    res.sendStatus(200); // ack fast, process after
    const payload = JSON.parse(raw.toString("utf8"));
    for (const entry of payload.entry ?? []) {
      const accounts = await query<Account>(`SELECT * FROM accounts WHERE ig_user_id = $1`, [String(entry.id)]);
      for (const a of accounts) {
        for (const ev of entry.messaging ?? []) {
          if (ev.message?.text && !ev.message.is_echo) {
            await handleIncoming(a, "DM", { external_id: ev.message.mid, sender_id: String(ev.sender?.id), text: ev.message.text });
          }
        }
        for (const ch of entry.changes ?? []) {
          if (ch.field === "comments" && ch.value?.text) {
            await handleIncoming(a, "COMMENT", { external_id: String(ch.value.id), sender_id: String(ch.value.from?.id ?? ""), sender_name: ch.value.from?.username, text: ch.value.text });
          }
        }
      }
    }
  }));

  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());

  /* ----- Auth ----- */
  const loginLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false });
  const creds = z.object({ email: z.string().email().max(200), password: z.string().min(10).max(200) });

  app.use("/api", requireJson);

  app.post("/api/auth/login", loginLimiter, wrap(async (req, res) => {
    const body = creds.pick({ email: true }).extend({ password: z.string().min(1).max(200) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "Email and password required" });
    const id = await login(body.data.email, body.data.password);
    if (!id) return res.status(401).json({ error: "Invalid credentials or account temporarily locked" });
    issueSession(res, id);
    res.json({ ok: true });
  }));

  app.post("/api/auth/register", loginLimiter, wrap(async (req, res) => {
    const count = await one<{ n: string }>("SELECT count(*) AS n FROM users");
    if (Number(count?.n) > 0 && !config.allowRegistration) return res.status(403).json({ error: "Registration is disabled" });
    const body = creds.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "Valid email and a password of at least 10 characters required" });
    const user = await one<{ id: string }>(
      `INSERT INTO users (email, password_hash) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING id`,
      [body.data.email.toLowerCase(), await hashPassword(body.data.password)],
    );
    if (!user) return res.status(409).json({ error: "Email already registered" });
    issueSession(res, user.id);
    res.status(201).json({ ok: true });
  }));

  app.post("/api/auth/logout", (_req, res) => {
    res.clearCookie(COOKIE);
    res.json({ ok: true });
  });

  app.get("/api/auth/status", wrap(async (req, res) => {
    const count = await one<{ n: string }>("SELECT count(*) AS n FROM users");
    res.json({ canRegister: Number(count?.n) === 0 || config.allowRegistration });
  }));

  app.get("/api/me", requireAuth, wrap(async (req, res) => {
    const u = await one(`SELECT email FROM users WHERE id = $1`, [req.userId]);
    res.json({ email: u?.email, ai: aiEnabled() ? "live" : "demo", demoMode: config.forceDemo });
  }));

  /* ----- Accounts ----- */
  app.get("/api/accounts", requireAuth, wrap(async (req, res) => {
    res.json((await query<Account>(`SELECT * FROM accounts WHERE user_id = $1 ORDER BY created_at`, [req.userId])).map(publicAccount));
  }));

  const connectSchema = z.object({
    ig_user_id: z.string().regex(/^\d{5,25}$/, "Instagram Business account ID must be numeric"),
    access_token: z.string().min(20).max(1000),
  });
  app.post("/api/accounts", requireAuth, wrap(async (req, res) => {
    const body = connectSchema.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: body.error.issues[0].message });
    if (config.forceDemo) return res.status(400).json({ error: "DEMO_MODE is enabled; only demo accounts can be added" });
    let profile;
    try { profile = await verifyToken(body.data.ig_user_id, body.data.access_token); }
    catch (e) { return res.status(400).json({ error: `Meta rejected these credentials: ${(e as Error).message}` }); }
    const a = await one<Account>(
      `INSERT INTO accounts (user_id, ig_user_id, username, token_encrypted, followers)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (user_id, ig_user_id) DO UPDATE SET token_encrypted = $4, username = $3, followers = $5
       RETURNING *`,
      [req.userId, body.data.ig_user_id, profile.username, encrypt(body.data.access_token), profile.followers],
    );
    res.status(201).json(publicAccount(a!));
  }));

  app.post("/api/accounts/demo", requireAuth, wrap(async (req, res) => {
    const name = z.object({ username: z.string().regex(/^[a-zA-Z0-9._]{1,30}$/).default("demo_brand") }).parse(req.body ?? {});
    const igId = String(9000000000 + Math.floor(Math.random() * 999999999));
    const a = await one<Account>(
      `INSERT INTO accounts (user_id, ig_user_id, username, is_demo, followers) VALUES ($1,$2,$3,true,5000) RETURNING *`,
      [req.userId, igId, name.username],
    );
    await seedDemoHistory(a!);
    res.status(201).json(publicAccount((await ownedAccount(req, a!.id))!));
  }));

  const settingsSchema = z.object({
    brand_voice: z.string().min(3).max(500).optional(),
    auto_dm: z.boolean().optional(),
    auto_comment: z.boolean().optional(),
  });
  app.patch("/api/accounts/:id", requireAuth, wrap(async (req, res) => {
    const a = await ownedAccount(req, req.params.id);
    if (!a) return res.sendStatus(404);
    const b = settingsSchema.safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: b.error.issues[0].message });
    const u = await one<Account>(
      `UPDATE accounts SET brand_voice = COALESCE($2, brand_voice), auto_dm = COALESCE($3, auto_dm), auto_comment = COALESCE($4, auto_comment) WHERE id = $1 RETURNING *`,
      [a.id, b.data.brand_voice ?? null, b.data.auto_dm ?? null, b.data.auto_comment ?? null],
    );
    res.json(publicAccount(u!));
  }));

  app.delete("/api/accounts/:id", requireAuth, wrap(async (req, res) => {
    const a = await ownedAccount(req, req.params.id);
    if (!a) return res.sendStatus(404);
    await query(`DELETE FROM accounts WHERE id = $1`, [a.id]);
    res.json({ ok: true });
  }));

  /* ----- AI content ----- */
  app.post("/api/accounts/:id/generate", requireAuth, wrap(async (req, res) => {
    const a = await ownedAccount(req, req.params.id);
    if (!a) return res.sendStatus(404);
    const b = z.object({ kind: z.enum(["POST", "STORY", "REEL"]), topic: z.string().min(2).max(300) }).safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: "kind and topic are required" });
    res.json(await generateContent(b.data.kind, b.data.topic, a.brand_voice));
  }));

  /* ----- Posts / scheduling ----- */
  const postSchema = z.object({
    kind: z.enum(["POST", "STORY", "REEL"]),
    caption: z.string().max(2200).default(""),
    hashtags: z.array(z.string().regex(/^[\p{L}\p{N}_]{1,60}$/u)).max(30).default([]),
    media_url: z.string().url().max(1000).refine((u) => u.startsWith("https://"), "media_url must be a public https URL").nullable().optional(),
    scheduled_at: z.string().datetime().nullable().optional(),
  });
  app.get("/api/accounts/:id/posts", requireAuth, wrap(async (req, res) => {
    const a = await ownedAccount(req, req.params.id);
    if (!a) return res.sendStatus(404);
    res.json(await query(`SELECT * FROM posts WHERE account_id = $1 ORDER BY COALESCE(scheduled_at, created_at) DESC LIMIT 200`, [a.id]));
  }));
  app.post("/api/accounts/:id/posts", requireAuth, wrap(async (req, res) => {
    const a = await ownedAccount(req, req.params.id);
    if (!a) return res.sendStatus(404);
    const b = postSchema.safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: b.error.issues[0].message });
    const d = b.data;
    if (d.scheduled_at && !d.media_url) return res.status(400).json({ error: "A media_url is required to schedule a post" });
    const post = await one(
      `INSERT INTO posts (account_id, kind, caption, hashtags, media_url, scheduled_at, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [a.id, d.kind, d.caption, d.hashtags, d.media_url ?? null, d.scheduled_at ?? null, d.scheduled_at ? "SCHEDULED" : "DRAFT"],
    );
    res.status(201).json(post);
  }));
  app.post("/api/posts/:postId/publish-now", requireAuth, wrap(async (req, res) => {
    const p = await one(`SELECT p.* FROM posts p JOIN accounts a ON a.id = p.account_id WHERE p.id = $1 AND a.user_id = $2`, [req.params.postId, req.userId]).catch(() => undefined);
    if (!p) return res.sendStatus(404);
    if (p.status === "PUBLISHED" || p.status === "PUBLISHING") return res.status(409).json({ error: `Post is already ${p.status}` });
    await query(`UPDATE posts SET status = 'PUBLISHING', attempts = attempts + 1 WHERE id = $1`, [p.id]);
    await publishPost(p.id);
    res.json(await one(`SELECT * FROM posts WHERE id = $1`, [p.id]));
  }));
  app.delete("/api/posts/:postId", requireAuth, wrap(async (req, res) => {
    const r = await query(`DELETE FROM posts WHERE id = $1 AND account_id IN (SELECT id FROM accounts WHERE user_id = $2) AND status <> 'PUBLISHING' RETURNING id`, [req.params.postId, req.userId]).catch(() => []);
    res.sendStatus(r.length ? 200 : 404);
  }));

  /* ----- Inbox ----- */
  app.get("/api/accounts/:id/interactions", requireAuth, wrap(async (req, res) => {
    const a = await ownedAccount(req, req.params.id);
    if (!a) return res.sendStatus(404);
    res.json(await query(`SELECT * FROM interactions WHERE account_id = $1 ORDER BY created_at DESC LIMIT 100`, [a.id]));
  }));
  // Demo mode: simulate an incoming DM so the AI reply flow can be tried without Meta.
  app.post("/api/accounts/:id/simulate", requireAuth, wrap(async (req, res) => {
    const a = await ownedAccount(req, req.params.id);
    if (!a) return res.sendStatus(404);
    if (!a.is_demo && !config.forceDemo) return res.status(400).json({ error: "Simulation is only available for demo accounts" });
    const b = z.object({ type: z.enum(["DM", "COMMENT"]), text: z.string().min(1).max(1000) }).safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: "type and text required" });
    await handleIncoming(a, b.data.type, { external_id: `sim_${Date.now()}`, sender_id: "sim_user", sender_name: "demo_fan", text: b.data.text });
    res.json(await query(`SELECT * FROM interactions WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1`, [a.id]).then((r) => r[0]));
  }));

  /* ----- Analytics & hashtags ----- */
  app.get("/api/accounts/:id/analytics", requireAuth, wrap(async (req, res) => {
    const a = await ownedAccount(req, req.params.id);
    if (!a) return res.sendStatus(404);
    const days = Math.min(Math.max(Number(req.query.days) || 30, 7), 90);
    if (!(await one(`SELECT 1 FROM snapshots WHERE account_id = $1 LIMIT 1`, [a.id]))) await snapshotAccount(a).catch(() => {});
    res.json(await growthReport(a, days));
  }));

  app.post("/api/accounts/:id/hashtags", requireAuth, wrap(async (req, res) => {
    const a = await ownedAccount(req, req.params.id);
    if (!a) return res.sendStatus(404);
    const b = z.object({ query: z.string().min(2).max(100) }).safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: "query required" });
    const ideas = await hashtagIdeas(b.data.query, a.brand_voice);
    // Graph API allows 30 unique hashtag lookups per 7 days per account, so only check the top few.
    const client = clientForAccount(a);
    const results = [];
    for (const idea of ideas.slice(0, 5)) {
      try {
        const r = await client.hashtagSearch(idea.tag);
        results.push({ ...idea, top_media: r.top_media, avg_engagement: r.top_media.length ? Math.round(r.top_media.reduce((s, m) => s + m.like_count + m.comments_count, 0) / r.top_media.length) : null });
      } catch (e) {
        results.push({ ...idea, top_media: [], avg_engagement: null, note: (e as Error).message });
      }
    }
    results.push(...ideas.slice(5).map((i) => ({ ...i, top_media: [], avg_engagement: null })));
    await query(`INSERT INTO hashtag_research (account_id, query, results) VALUES ($1,$2,$3)`, [a.id, b.data.query, JSON.stringify(results)]);
    res.json(results);
  }));

  app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public")));

  app.use("/api", (_req, res) => res.status(404).json({ error: "Not found" }));
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error(err);
    if (err instanceof z.ZodError) return res.status(400).json({ error: err.issues[0].message });
    res.status(500).json({ error: "Internal server error" });
  });
  return app;
}
