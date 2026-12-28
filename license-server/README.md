# Sesame License API (Cloudflare Worker + KV)

Online key verification backend with automatic single-device HWID binding, expiration, banning, and remote key management.

## 1. Deploy (Free Cloudflare Tier)

1. Install Wrangler (or use `npx wrangler`):
   ```bash
   pnpm add -D wrangler
   pnpm exec wrangler login
   ```
2. Create the KV namespace:
   ```bash
   pnpm exec wrangler kv namespace create LICENSES
   ```
   Copy the returned `id` into `wrangler.toml`.
3. Set a strong admin secret (never commit this anywhere):
   ```bash
   pnpm exec wrangler secret put ADMIN_TOKEN
   ```
4. Deploy:
   ```bash
   pnpm exec wrangler deploy
   ```
   Copy your deployed URL, e.g. `https://sesame-license-api.<subdomain>.workers.dev`.

## 2. Connect the Android App Build

Set the GitHub Actions **repository variable** (NOT secret — the verify URL is public, while `ADMIN_TOKEN` stays strictly on Cloudflare):

- GitHub repo → **Settings → Secrets and variables → Actions → Variables**
- Name: `LICENSE_API_URL`
- Value: `https://sesame-license-api.<subdomain>.workers.dev`

Or with `gh` CLI:
```bash
gh variable set LICENSE_API_URL --body "https://sesame-license-api.<subdomain>.workers.dev" -R Faizan2008-spec/sesame-root
```

Then trigger a rebuild of `.github/workflows/build.yml` on branch `document`.

## 3. Admin Commands

Export your Worker URL and admin token in your terminal:
```bash
export API="https://sesame-license-api.<subdomain>.workers.dev"
export ADMIN_TOKEN="your-secret-admin-token"
```

Create a 30-day key:
```bash
curl -sS -X POST "$API/admin/create" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"count": 1, "days": 30, "prefix": "AMZ", "note": "user1"}'
```

Create a lifetime key (`days: 0` or omitted):
```bash
curl -sS -X POST "$API/admin/create" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"count": 1, "days": 0, "note": "VIP"}'
```

Ban a key:
```bash
curl -sS -X POST "$API/admin/ban" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key": "AMZ-XXXX-XXXX-XXXX", "banned": true, "reason": "shared key"}'
```

Reset HWID (let a user switch phones):
```bash
curl -sS -X POST "$API/admin/reset-hwid" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key": "AMZ-XXXX-XXXX-XXXX"}'
```

Extend expiry by 30 days:
```bash
curl -sS -X POST "$API/admin/extend" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key": "AMZ-XXXX-XXXX-XXXX", "days": 30}'
```

List all keys:
```bash
curl -sS "$API/admin/list" -H "Authorization: Bearer $ADMIN_TOKEN"
```

Delete a key:
```bash
curl -sS -X DELETE "$API/admin/delete" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"key": "AMZ-XXXX-XXXX-XXXX"}'
```
