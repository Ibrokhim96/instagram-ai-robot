import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { NextFunction, Request, Response } from "express";
import { config } from "./config.js";
import { one, query } from "./db.js";

export const COOKIE = "irobot_session";
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;

export interface AuthedRequest extends Request {
  userId?: string;
}

export const hashPassword = (pw: string) => bcrypt.hash(pw, 12);

export function issueSession(res: Response, userId: string) {
  const token = jwt.sign({ sub: userId }, config.jwtSecret, { expiresIn: "7d" });
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: "strict",
    secure: config.isProd,
    maxAge: 7 * 24 * 3600 * 1000,
  });
}

export async function login(email: string, password: string): Promise<string | null> {
  const user = await one<{ id: string; password_hash: string; locked_until: Date | null }>(
    "SELECT id, password_hash, locked_until FROM users WHERE email = $1",
    [email.toLowerCase()],
  );
  // Compare against a dummy hash when the user is unknown to keep timing similar.
  const hash = user?.password_hash ?? "$2a$12$C6UzMDM.H6dfI/f/IKcFhuJ1Q0Q7y1b0nCqQ0gQeX9l8mN8zq0H3G";
  const ok = await bcrypt.compare(password, hash);
  if (!user) return null;
  if (user.locked_until && user.locked_until > new Date()) return null;
  if (!ok) {
    await query(
      `UPDATE users SET failed_logins = failed_logins + 1,
         locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + ($3 || ' minutes')::interval ELSE locked_until END
       WHERE id = $1`,
      [user.id, MAX_FAILS, String(LOCK_MINUTES)],
    );
    return null;
  }
  await query("UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1", [user.id]);
  return user.id;
}

export function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const token = req.cookies?.[COOKIE];
  if (!token) return res.status(401).json({ error: "Not authenticated" });
  try {
    const payload = jwt.verify(token, config.jwtSecret) as { sub: string };
    req.userId = payload.sub;
    next();
  } catch {
    res.status(401).json({ error: "Session expired" });
  }
}

/** CSRF defence in depth on top of SameSite=Strict: state-changing requests must be JSON. */
export function requireJson(req: Request, res: Response, next: NextFunction) {
  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && req.headers["content-length"] !== "0") {
    if (!req.is("application/json")) return res.status(415).json({ error: "Content-Type must be application/json" });
  }
  next();
}

export async function seedAdmin() {
  const count = await one<{ n: string }>("SELECT count(*) AS n FROM users");
  if (Number(count?.n) > 0 || !config.adminEmail || !config.adminPassword) return;
  await query("INSERT INTO users (email, password_hash) VALUES ($1, $2)", [
    config.adminEmail.toLowerCase(),
    await hashPassword(config.adminPassword),
  ]);
  console.log(`Created admin user ${config.adminEmail}`);
}
