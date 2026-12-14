/**
 * Instagram access layer. Only the official Meta Instagram Graph API (graph.facebook.com) is used.
 * Accounts flagged is_demo (or DEMO_MODE=true) use DemoClient and never touch the network.
 */
import { config } from "./config.js";

export interface Insights { reach: number; impressions: number; profile_views: number; followers: number }
export interface MediaItem { id: string; caption: string; like_count: number; comments_count: number; media_type: string; timestamp: string }
export interface IncomingComment { id: string; text: string; from_id: string; from_username: string; media_id: string }
export interface HashtagResult { tag: string; media_count: number | null; top_media: { id: string; caption: string; like_count: number; comments_count: number }[] }

export interface PublishInput { kind: "POST" | "STORY" | "REEL"; media_url: string; caption: string }

export interface IgClient {
  getProfile(): Promise<{ username: string; followers: number }>;
  publish(input: PublishInput): Promise<string>;
  replyToComment(commentId: string, text: string): Promise<void>;
  sendDm(recipientId: string, text: string): Promise<void>;
  recentComments(): Promise<IncomingComment[]>;
  recentMedia(): Promise<MediaItem[]>;
  insights(): Promise<Insights>;
  hashtagSearch(tag: string): Promise<HashtagResult>;
}

export class GraphError extends Error {}

class GraphClient implements IgClient {
  private base = `https://graph.facebook.com/${config.meta.graphVersion}`;
  constructor(private igId: string, private token: string) {}

  private async call<T>(method: "GET" | "POST", path: string, params: Record<string, string> = {}, json?: unknown): Promise<T> {
    const url = new URL(`${this.base}/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, ...(json ? { "Content-Type": "application/json" } : {}) },
      body: json ? JSON.stringify(json) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok || body.error) throw new GraphError(body.error?.message ?? `Graph API HTTP ${res.status}`);
    return body as T;
  }

  async getProfile() {
    const r = await this.call<any>("GET", this.igId, { fields: "username,followers_count" });
    return { username: r.username as string, followers: (r.followers_count ?? 0) as number };
  }

  async publish({ kind, media_url, caption }: PublishInput): Promise<string> {
    const params: Record<string, string> = {};
    if (kind === "POST") { params.image_url = media_url; params.caption = caption; }
    if (kind === "STORY") { params.media_type = "STORIES"; params[/\.(mp4|mov)(\?|$)/i.test(media_url) ? "video_url" : "image_url"] = media_url; }
    if (kind === "REEL") { params.media_type = "REELS"; params.video_url = media_url; params.caption = caption; }
    const container = await this.call<{ id: string }>("POST", `${this.igId}/media`, params);
    // Video containers must finish processing before publishing.
    for (let i = 0; i < 30 && kind !== "POST"; i++) {
      const s = await this.call<{ status_code: string }>("GET", container.id, { fields: "status_code" });
      if (s.status_code === "FINISHED") break;
      if (s.status_code === "ERROR" || s.status_code === "EXPIRED") throw new GraphError(`Media container ${s.status_code}`);
      await new Promise((r) => setTimeout(r, 4000));
    }
    const pub = await this.call<{ id: string }>("POST", `${this.igId}/media_publish`, { creation_id: container.id });
    return pub.id;
  }

  async replyToComment(commentId: string, text: string) {
    await this.call("POST", `${commentId}/replies`, { message: text });
  }

  async sendDm(recipientId: string, text: string) {
    await this.call("POST", `${this.igId}/messages`, {}, { recipient: { id: recipientId }, message: { text } });
  }

  async recentMedia(): Promise<MediaItem[]> {
    const r = await this.call<any>("GET", `${this.igId}/media`, {
      fields: "id,caption,like_count,comments_count,media_type,timestamp",
      limit: "10",
    });
    return (r.data ?? []).map((m: any) => ({ ...m, caption: m.caption ?? "", like_count: m.like_count ?? 0, comments_count: m.comments_count ?? 0 }));
  }

  async recentComments(): Promise<IncomingComment[]> {
    const media = await this.recentMedia();
    const out: IncomingComment[] = [];
    for (const m of media.slice(0, 5)) {
      const r = await this.call<any>("GET", `${m.id}/comments`, { fields: "id,text,username,from", limit: "25" });
      for (const c of r.data ?? []) {
        out.push({ id: c.id, text: c.text ?? "", from_id: c.from?.id ?? c.username ?? "", from_username: c.username ?? "", media_id: m.id });
      }
    }
    return out;
  }

  async insights(): Promise<Insights> {
    const profile = await this.getProfile();
    const r = await this.call<any>("GET", `${this.igId}/insights`, {
      metric: "reach,impressions,profile_views",
      period: "day",
    });
    const val = (name: string) => r.data?.find((d: any) => d.name === name)?.values?.at(-1)?.value ?? 0;
    return { reach: val("reach"), impressions: val("impressions"), profile_views: val("profile_views"), followers: profile.followers };
  }

  async hashtagSearch(tag: string): Promise<HashtagResult> {
    const clean = tag.replace(/^#/, "").toLowerCase();
    const found = await this.call<any>("GET", "ig_hashtag_search", { user_id: this.igId, q: clean });
    const id = found.data?.[0]?.id;
    if (!id) return { tag: clean, media_count: null, top_media: [] };
    const top = await this.call<any>("GET", `${id}/top_media`, { user_id: this.igId, fields: "id,caption,like_count,comments_count", limit: "10" });
    return {
      tag: clean,
      media_count: null,
      top_media: (top.data ?? []).map((m: any) => ({ id: m.id, caption: m.caption ?? "", like_count: m.like_count ?? 0, comments_count: m.comments_count ?? 0 })),
    };
  }
}

function seeded(seed: string): () => number {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => ((h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0) % 10000) / 10000;
}

/** Deterministic offline client for demo mode. */
export class DemoClient implements IgClient {
  constructor(private igId: string, private username = "demo_account") {}
  async getProfile() { return { username: this.username, followers: 4800 + Math.floor(seeded(this.igId)() * 500) }; }
  async publish(input: PublishInput) { return `demo_${input.kind.toLowerCase()}_${Date.now()}`; }
  async replyToComment() {}
  async sendDm() {}
  async recentComments(): Promise<IncomingComment[]> {
    const r = seeded(this.igId + new Date().toISOString().slice(0, 13));
    const texts = ["Love this! Where can I buy it?", "How much does it cost?", "Amazing content, keep going!", "Do you ship internationally?"];
    const id = Math.floor(r() * 1e6);
    return [{ id: `demo_c_${id}`, text: texts[id % texts.length], from_id: `u${id}`, from_username: `fan_${id % 97}`, media_id: "demo_media" }];
  }
  async recentMedia(): Promise<MediaItem[]> {
    const r = seeded(this.igId);
    return Array.from({ length: 6 }, (_, i) => ({
      id: `demo_m_${i}`, caption: `Demo post #${i + 1}`, like_count: Math.floor(r() * 400) + 40,
      comments_count: Math.floor(r() * 40), media_type: ["IMAGE", "VIDEO", "CAROUSEL_ALBUM"][i % 3],
      timestamp: new Date(Date.now() - i * 86400_000 * 2).toISOString(),
    }));
  }
  async insights(): Promise<Insights> {
    const r = seeded(this.igId + new Date().toISOString().slice(0, 10));
    return { reach: 1200 + Math.floor(r() * 1800), impressions: 2000 + Math.floor(r() * 3000), profile_views: 150 + Math.floor(r() * 300), followers: (await this.getProfile()).followers };
  }
  async hashtagSearch(tag: string): Promise<HashtagResult> {
    const clean = tag.replace(/^#/, "").toLowerCase();
    const r = seeded(clean);
    return {
      tag: clean, media_count: null,
      top_media: Array.from({ length: 5 }, (_, i) => ({ id: `demo_h_${i}`, caption: `Sample top #${clean} post ${i + 1}`, like_count: Math.floor(r() * 5000), comments_count: Math.floor(r() * 300) })),
    };
  }
}

export function clientFor(account: { ig_user_id: string; username: string; is_demo: boolean }, token: string | null): IgClient {
  if (config.forceDemo || account.is_demo || !token) return new DemoClient(account.ig_user_id, account.username);
  return new GraphClient(account.ig_user_id, token);
}

export const verifyToken = async (igId: string, token: string) => new GraphClient(igId, token).getProfile();
