# Instagram AI Robot

Node.js + TypeScript + PostgreSQL app with a web dashboard that manages one or more Instagram Business accounts using **only the official Meta Instagram Graph API** (no scraping, no unofficial APIs).

## Features
- AI content generation for feed posts, Stories and Reels (any OpenAI-compatible provider)
- Scheduling and automatic publishing (container + `media_publish` flow, retries, multi-instance safe)
- AI replies to DMs (Messaging API) and comments (webhooks, plus 5-minute polling for comments)
- Analytics snapshots, growth reports and recommendations
- Hashtag research (`ig_hashtag_search` / `top_media`) with AI suggestions
- Multiple Instagram Business accounts per user
- Auth: bcrypt passwords, HttpOnly SameSite=Strict session cookie, login lockout and rate limiting
- Instagram tokens encrypted at rest with AES-256-GCM, never returned by the API
- Demo mode: create a demo account (or set `DEMO_MODE=true`) and everything works offline with simulated data

## Run locally
```bash
docker compose up -d          # PostgreSQL
cp .env.example .env          # edit secrets, or export the variables
npm install
ADMIN_PASSWORD=change-me-please npm run dev   # http://localhost:8080
npm test                      # uses TEST_DATABASE_URL (default: local docker DB); it wipes the users table
```
In development, missing `JWT_SECRET` / `TOKEN_ENCRYPTION_KEY` are replaced with ephemeral values. In production the app refuses to start without them.

## Environment variables
| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string |
| `JWT_SECRET` | yes | 32+ chars, signs sessions |
| `TOKEN_ENCRYPTION_KEY` | yes | 32+ chars, encrypts Instagram tokens (changing it invalidates stored tokens) |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | recommended | First admin created on boot (password 10+ chars). Otherwise the first visitor can register |
| `META_APP_SECRET` | for webhooks | Verifies `X-Hub-Signature-256` |
| `META_WEBHOOK_VERIFY_TOKEN` | for webhooks | Value you enter in the Meta webhook setup |
| `OPENAI_API_KEY` (+ `OPENAI_BASE_URL`, `OPENAI_MODEL`) | optional | Live AI; without it a template generator is used |
| `ALLOW_REGISTRATION` | optional | `true` to let more users sign up |
| `DEMO_MODE` | optional | `true` forces all accounts to simulated mode |

## Connecting a real account
1. Create a Meta app, add Instagram Graph API, and link an Instagram Business/Creator account to a Facebook Page.
2. Generate a long-lived access token with `instagram_basic`, `instagram_content_publish`, `instagram_manage_comments`, `instagram_manage_messages`, `instagram_manage_insights` (and `pages_show_list`). Apps need Meta App Review for production use.
3. In the dashboard: Accounts, enter the Instagram Business account ID and token.
4. Webhooks: set the callback URL to `https://<your-domain>/webhooks/meta` with your verify token, and subscribe the `comments` and `messages` fields for Instagram.

Notes: publishing requires a public https media URL (JPEG images, MP4 video for Reels/Stories). Meta limits hashtag search to 30 unique hashtags per account per 7 days, and DM replies must be within 24 hours of the user's message. Long-lived tokens expire after about 60 days and must be refreshed.

## Deploy on Railway
1. Add a PostgreSQL database to the project.
2. Create a service from this repo; `railway.json` sets the build, start command and `/healthz` healthcheck.
3. Set variables: `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `JWT_SECRET`, `TOKEN_ENCRYPTION_KEY`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, plus the optional ones above. Generate a domain.
The schema is created automatically on startup.
