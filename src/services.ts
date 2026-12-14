import { generateReply, growthSummary } from "./ai.js";
import { decrypt } from "./crypto.js";
import { one, query } from "./db.js";
import { clientFor, type IgClient } from "./instagram.js";

export interface Account {
  id: string; user_id: string; ig_user_id: string; username: string; is_demo: boolean;
  token_encrypted: string | null; followers: number; brand_voice: string; auto_dm: boolean; auto_comment: boolean;
}

export function clientForAccount(a: Account): IgClient {
  return clientFor(a, a.token_encrypted ? decrypt(a.token_encrypted) : null);
}

/* ---------- Publishing ---------- */

const MAX_ATTEMPTS = 3;

export async function publishDuePosts(): Promise<number> {
  // Atomically claim due posts so multiple instances never double-publish.
  const claimed = await query<{ id: string }>(
    `UPDATE posts SET status = 'PUBLISHING', attempts = attempts + 1
     WHERE id IN (SELECT id FROM posts WHERE status = 'SCHEDULED' AND scheduled_at <= now()
                  ORDER BY scheduled_at LIMIT 10 FOR UPDATE SKIP LOCKED)
     RETURNING id`,
  );
  for (const { id } of claimed) await publishPost(id);
  // Recover posts stuck in PUBLISHING (crash mid-publish): requeue for retry or fail after max attempts.
  await query(`UPDATE posts SET status = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN 'FAILED' ELSE 'SCHEDULED' END,
                 error = 'Interrupted while publishing' WHERE status = 'PUBLISHING' AND scheduled_at < now() - interval '15 minutes'`);
  return claimed.length;
}

export async function publishPost(postId: string): Promise<void> {
  const post = await one(`SELECT * FROM posts WHERE id = $1`, [postId]);
  const account = post && (await one<Account>(`SELECT * FROM accounts WHERE id = $1`, [post.account_id]));
  if (!post || !account) return;
  try {
    if (!post.media_url) throw new Error("A public media URL is required to publish");
    const caption = [post.caption, post.hashtags.map((h: string) => `#${h}`).join(" ")].filter(Boolean).join("\n\n");
    const mediaId = await clientForAccount(account).publish({ kind: post.kind, media_url: post.media_url, caption });
    await query(`UPDATE posts SET status = 'PUBLISHED', ig_media_id = $2, published_at = now(), error = NULL WHERE id = $1`, [postId, mediaId]);
  } catch (e) {
    const retry = post.attempts < MAX_ATTEMPTS && !/media URL is required/.test((e as Error).message);
    await query(
      `UPDATE posts SET status = $2, error = $3, scheduled_at = CASE WHEN $2 = 'SCHEDULED' THEN now() + interval '5 minutes' ELSE scheduled_at END WHERE id = $1`,
      [postId, retry ? "SCHEDULED" : "FAILED", (e as Error).message.slice(0, 500)],
    );
  }
}

/* ---------- Inbox: DMs and comments ---------- */

export async function handleIncoming(
  account: Account,
  type: "DM" | "COMMENT",
  m: { external_id: string; sender_id: string; sender_name?: string; text: string },
): Promise<void> {
  // Never reply to ourselves; dedupe on (account, type, external_id).
  if (m.sender_id === account.ig_user_id || m.sender_name === account.username) return;
  const inserted = await one(
    `INSERT INTO interactions (account_id, type, external_id, sender_id, sender_name, incoming)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id`,
    [account.id, type, m.external_id, m.sender_id, m.sender_name ?? null, m.text.slice(0, 2000)],
  );
  if (!inserted) return;
  const enabled = type === "DM" ? account.auto_dm : account.auto_comment;
  if (!enabled) {
    await query(`UPDATE interactions SET status = 'SKIPPED' WHERE id = $1`, [inserted.id]);
    return;
  }
  try {
    const reply = await generateReply(type, m.text, account.brand_voice);
    const client = clientForAccount(account);
    if (type === "DM") await client.sendDm(m.sender_id, reply);
    else await client.replyToComment(m.external_id, reply);
    await query(`UPDATE interactions SET reply = $2, status = 'REPLIED' WHERE id = $1`, [inserted.id, reply]);
  } catch (e) {
    await query(`UPDATE interactions SET status = 'FAILED', error = $2 WHERE id = $1`, [inserted.id, (e as Error).message.slice(0, 500)]);
  }
}

export async function pollComments(): Promise<void> {
  const accounts = await query<Account>(`SELECT * FROM accounts WHERE auto_comment = true`);
  for (const a of accounts) {
    try {
      for (const c of await clientForAccount(a).recentComments()) {
        await handleIncoming(a, "COMMENT", { external_id: c.id, sender_id: c.from_id, sender_name: c.from_username, text: c.text });
      }
    } catch (e) {
      console.error(`Comment poll failed for ${a.username}:`, (e as Error).message);
    }
  }
}

/* ---------- Analytics ---------- */

export async function snapshotAccount(a: Account): Promise<void> {
  const i = await clientForAccount(a).insights();
  await query(
    `INSERT INTO snapshots (account_id, day, followers, reach, impressions, profile_views)
     VALUES ($1, CURRENT_DATE, $2,$3,$4,$5)
     ON CONFLICT (account_id, day) DO UPDATE SET followers = $2, reach = $3, impressions = $4, profile_views = $5`,
    [a.id, i.followers, i.reach, i.impressions, i.profile_views],
  );
  await query(`UPDATE accounts SET followers = $2 WHERE id = $1`, [a.id, i.followers]);
}

export async function snapshotAll(): Promise<void> {
  for (const a of await query<Account>(`SELECT * FROM accounts`)) {
    try { await snapshotAccount(a); } catch (e) { console.error(`Snapshot failed for ${a.username}:`, (e as Error).message); }
  }
}

/** Fill 30 days of plausible history for demo accounts. */
export async function seedDemoHistory(a: Account): Promise<void> {
  const end = (await clientForAccount(a).getProfile()).followers;
  for (let d = 30; d >= 1; d--) {
    const followers = end - d * 9 - ((d * 7) % 5);
    await query(
      `INSERT INTO snapshots (account_id, day, followers, reach, impressions, profile_views)
       VALUES ($1, CURRENT_DATE - $2::int, $3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [a.id, d, followers, 1500 + ((d * 131) % 900) + (30 - d) * 15, 2600 + ((d * 211) % 1300) + (30 - d) * 20, 180 + ((d * 17) % 90)],
    );
  }
  await snapshotAccount(a);
}

export async function growthReport(a: Account, days: number) {
  const rows = await query<{ day: string; followers: number; reach: number; impressions: number; profile_views: number }>(
    `SELECT to_char(day,'YYYY-MM-DD') AS day, followers, reach, impressions, profile_views
     FROM snapshots WHERE account_id = $1 AND day >= CURRENT_DATE - $2::int ORDER BY day`,
    [a.id, days],
  );
  const first = rows[0], last = rows.at(-1);
  const sum = (k: "reach" | "impressions" | "profile_views") => rows.reduce((s, r) => s + r[k], 0);
  const followerChange = first && last ? last.followers - first.followers : 0;
  const stats = {
    days,
    followers: last?.followers ?? a.followers,
    followerChange,
    followerGrowthPct: first && first.followers ? Number(((followerChange / first.followers) * 100).toFixed(2)) : 0,
    avgReach: rows.length ? Math.round(sum("reach") / rows.length) : 0,
    avgImpressions: rows.length ? Math.round(sum("impressions") / rows.length) : 0,
    avgProfileViews: rows.length ? Math.round(sum("profile_views") / rows.length) : 0,
  };
  let top: unknown[] = [];
  try { top = (await clientForAccount(a).recentMedia()).sort((x, y) => y.like_count + y.comments_count - (x.like_count + x.comments_count)).slice(0, 3); } catch { /* optional */ }
  return { stats, series: rows, topMedia: top, summary: await growthSummary(stats, a.brand_voice) };
}

/* ---------- Background loop ---------- */

export function startScheduler(): () => void {
  let busy = false;
  const timers = [
    setInterval(async () => {
      if (busy) return;
      busy = true;
      try { await publishDuePosts(); } catch (e) { console.error("Scheduler error:", (e as Error).message); } finally { busy = false; }
    }, 30_000),
    setInterval(() => pollComments().catch((e) => console.error(e)), 5 * 60_000),
    setInterval(() => snapshotAll().catch((e) => console.error(e)), 6 * 3600_000),
  ];
  setTimeout(() => snapshotAll().catch(() => {}), 10_000);
  return () => timers.forEach(clearInterval);
}
