import crypto from "node:crypto";
import request from "supertest";
import { beforeAll, afterAll, describe, expect, it } from "vitest";

// Tests wipe the users table: never point them at a real database.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://robot:robot@localhost:5432/robot";
process.env.JWT_SECRET = "j".repeat(40);
process.env.TOKEN_ENCRYPTION_KEY = "k".repeat(40);
process.env.META_APP_SECRET = "appsecret";
process.env.META_WEBHOOK_VERIFY_TOKEN = "verify-me";
process.env.OPENAI_API_KEY = "";
process.env.ALLOW_REGISTRATION = "false";

const { createApp } = await import("../src/app.js");
const { migrate, pool, query } = await import("../src/db.js");
const { encrypt, decrypt, verifyMetaSignature } = await import("../src/crypto.js");
const { publishDuePosts } = await import("../src/services.js");

const app = createApp();
const agent = request.agent(app);
const email = `t${Date.now()}@example.com`;
let accountId = "";

beforeAll(async () => {
  await migrate();
  await query("DELETE FROM users");
});
afterAll(() => pool.end());

describe("crypto", () => {
  it("round-trips and uses random IVs", () => {
    const a = encrypt("EAAB-secret-token");
    expect(a).not.toContain("secret");
    expect(a).not.toBe(encrypt("EAAB-secret-token"));
    expect(decrypt(a)).toBe("EAAB-secret-token");
  });
  it("rejects tampered ciphertext", () => {
    const parts = encrypt("x").split(":");
    parts[3] = Buffer.from("tampered").toString("base64");
    expect(() => decrypt(parts.join(":"))).toThrow();
  });
  it("verifies Meta signatures", () => {
    const body = Buffer.from("{}");
    const sig = "sha256=" + crypto.createHmac("sha256", "s").update(body).digest("hex");
    expect(verifyMetaSignature(body, sig, "s")).toBe(true);
    expect(verifyMetaSignature(body, sig, "other")).toBe(false);
    expect(verifyMetaSignature(body, undefined, "s")).toBe(false);
  });
});

describe("auth", () => {
  it("blocks unauthenticated API access", async () => {
    expect((await request(app).get("/api/accounts")).status).toBe(401);
  });
  it("first user can register, then registration closes", async () => {
    expect((await agent.post("/api/auth/register").send({ email, password: "correct-horse-1" })).status).toBe(201);
    expect((await request(app).post("/api/auth/register").send({ email: "b@example.com", password: "correct-horse-1" })).status).toBe(403);
  });
  it("rejects bad passwords and non-JSON writes", async () => {
    expect((await request(app).post("/api/auth/login").send({ email, password: "wrong-password" })).status).toBe(401);
    expect((await agent.post("/api/accounts/demo").type("form").send("a=b")).status).toBe(415);
  });
});

describe("demo workflow", () => {
  it("creates a demo account with history", async () => {
    const r = await agent.post("/api/accounts/demo").send({ username: "demo_brand" });
    expect(r.status).toBe(201);
    expect(r.body.has_token).toBe(false);
    accountId = r.body.id;
    const a = await agent.get(`/api/accounts/${accountId}/analytics?days=30`);
    expect(a.body.series.length).toBeGreaterThan(20);
    expect(a.body.summary).toBeTruthy();
  });
  it("generates content for posts, stories and reels", async () => {
    for (const kind of ["POST", "STORY", "REEL"]) {
      const r = await agent.post(`/api/accounts/${accountId}/generate`).send({ kind, topic: "coffee launch" });
      expect(r.status).toBe(200);
      expect(r.body.caption).toBeTruthy();
      expect(r.body.source).toBe("demo");
    }
  });
  it("schedules and auto-publishes a due post", async () => {
    const r = await agent.post(`/api/accounts/${accountId}/posts`).send({
      kind: "POST", caption: "hi", hashtags: ["coffee"], media_url: "https://example.com/a.jpg", scheduled_at: new Date(Date.now() - 1000).toISOString(),
    });
    expect(r.status).toBe(201);
    expect(await publishDuePosts()).toBeGreaterThanOrEqual(1);
    const list = await agent.get(`/api/accounts/${accountId}/posts`);
    expect(list.body[0].status).toBe("PUBLISHED");
  });
  it("rejects non-https media and scheduling without media", async () => {
    expect((await agent.post(`/api/accounts/${accountId}/posts`).send({ kind: "POST", media_url: "http://x.com/a.jpg" })).status).toBe(400);
    expect((await agent.post(`/api/accounts/${accountId}/posts`).send({ kind: "POST", scheduled_at: new Date().toISOString() })).status).toBe(400);
  });
  it("replies to DMs and comments only when enabled", async () => {
    const skipped = await agent.post(`/api/accounts/${accountId}/simulate`).send({ type: "DM", text: "Hello?" });
    expect(skipped.body.status).toBe("SKIPPED");
    await agent.patch(`/api/accounts/${accountId}`).send({ auto_dm: true, auto_comment: true });
    for (const type of ["DM", "COMMENT"]) {
      const r = await agent.post(`/api/accounts/${accountId}/simulate`).send({ type, text: "Do you ship abroad?" });
      expect(r.body.status).toBe("REPLIED");
      expect(r.body.reply).toBeTruthy();
    }
  });
  it("researches hashtags", async () => {
    const r = await agent.post(`/api/accounts/${accountId}/hashtags`).send({ query: "specialty coffee" });
    expect(r.status).toBe(200);
    expect(r.body.length).toBeGreaterThan(3);
  });
  it("never leaks tokens and isolates other users' accounts", async () => {
    expect(JSON.stringify((await agent.get("/api/accounts")).body)).not.toMatch(/token_encrypted/);
    expect((await request(app).get(`/api/accounts/${accountId}/posts`)).status).toBe(401);
    expect((await agent.get("/api/accounts/not-a-uuid/posts")).status).toBe(404);
  });
});

describe("webhooks", () => {
  it("answers the Meta verification challenge only with the right token", async () => {
    const ok = await request(app).get("/webhooks/meta").query({ "hub.mode": "subscribe", "hub.verify_token": "verify-me", "hub.challenge": "123" });
    expect(ok.text).toBe("123");
    expect((await request(app).get("/webhooks/meta").query({ "hub.mode": "subscribe", "hub.verify_token": "bad", "hub.challenge": "1" })).status).toBe(403);
  });
  it("rejects unsigned and accepts signed payloads", async () => {
    const body = JSON.stringify({ entry: [] });
    expect((await request(app).post("/webhooks/meta").set("Content-Type", "application/json").send(body)).status).toBe(401);
    const sig = "sha256=" + crypto.createHmac("sha256", "appsecret").update(body).digest("hex");
    expect((await request(app).post("/webhooks/meta").set("Content-Type", "application/json").set("X-Hub-Signature-256", sig).send(body)).status).toBe(200);
  });
});
