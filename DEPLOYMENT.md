# Visitor analytics & security tracker — deployment checklist

Three files are involved:

| File | Where it lives | Contains secrets? |
| --- | --- | --- |
| `worker.js` | Cloudflare Worker (also kept in this repo for version control) | **No** — reads both secrets from the environment |
| `analytics-snippet.html` | The `<script>` block pasted into `index.html` before `</body>` | **No** — only the public Worker URL |
| `DEPLOYMENT.md` | This file | No |

The Discord webhook URL and the IPLocate API key must **never** be committed to this public repository. They are stored only as Cloudflare secrets. If either is ever pasted into a file or chat by mistake, rotate it immediately.

---

## 1. Create the Discord webhook

1. In your Discord server, open **Server Settings → Integrations → Webhooks** (or **Channel Settings → Integrations → Webhooks** on newer versions).
2. Click **New Webhook**, give it a name (e.g. "Site visitors"), optionally set an avatar, and choose the **private channel** where alerts should land.
3. Click **Copy Webhook URL** and save it somewhere safe temporarily.
4. Treat this URL as a password: anyone who has it can post to your channel. Don't paste it into `index.html`, the repo, or a screenshot.

## 2. Get an IPLocate.io API key

1. Sign up at <https://www.iplocate.io/> (the free tier allows 1,000 lookups/day).
2. Open your dashboard and copy your API key.
3. Check the quota occasionally: if it runs out, the Worker still sends an embed with a "Lookup failed" field instead of silently dropping the visit.

## 3. Deploy the Cloudflare Worker

**Option A — Terminal / Wrangler (recommended)**

From this folder (it contains `wrangler.toml` and `worker.js`):

```bash
npm install -g wrangler
wrangler login          # authorises in your browser, once per machine
wrangler deploy
```

`wrangler.toml` holds the worker name and entry point — no secrets. The deploy
prints the Worker URL, usually
`https://larpoxbridge-visitor-analytics.<your-subdomain>.workers.dev`.
You'll paste that URL into the HTML snippet in step 5.

**Option B — Dashboard**

If you prefer the browser UI: *Workers & Pages → Create → Worker → Create Worker*,
name it `larpoxbridge-visitor-analytics`, then *Edit code* → paste the contents of
`worker.js` → *Deploy*. Add the variables from step 4 in *Settings → Variables & Secrets*.

**Local testing allowance (temporary)**

The Worker only accepts requests from the GitHub Pages origin by default, so a
page served from `http://localhost` would be rejected. For local testing only,
deploy once with:

```bash
wrangler deploy --var DEV_ALLOW_LOCALHOST:true
```

After testing, redeploy with plain `wrangler deploy` to remove the allowance
before the site changes are pushed. Never leave `DEV_ALLOW_LOCALHOST` enabled
in production.

## 4. Add the two secret environment variables

In the Cloudflare dashboard: **Workers & Pages → your Worker → Settings → Variables & Secrets → Add variable**.

| Variable name | Value | Type |
| --- | --- | --- |
| `IPLOCATE_API_KEY` | key from step 2 | **Secret** (encrypted) |
| `DISCORD_WEBHOOK_URL` | webhook URL from step 1 | **Secret** (encrypted) |

With Wrangler, run these instead (they prompt for the value):

```bash
wrangler secret put IPLOCATE_API_KEY
wrangler secret put DISCORD_WEBHOOK_URL
```

Optional, only if you use a custom domain for the site: add a **plain-text** (not secret) variable named `ALLOWED_ORIGINS` with a comma-separated list such as `https://example.com,https://www.example.com`. The default allowlist already covers `https://a-star-grind.github.io`, which is the GitHub Pages origin for this repo (the `/larpoxbridge/` path is part of the URL path, not the origin).

After adding variables, **Deploy/Save** the Worker so the new version picks them up.

## 5. Add the snippet to the site and push

1. Open `analytics-snippet.html` in this repo.
2. Replace `__WORKER_URL__` with the URL from step 3, e.g.
   `https://larpoxbridge-visitor-analytics.<your-subdomain>.workers.dev`
3. Copy the entire `<script>…</script>` block (including the comment above it if you like) and paste it into `index.html` immediately **before `</body>`**. Repeat for any other HTML pages you want tracked.
4. Commit and push to `main`:

```bash
git add index.html
git commit -m "Add visitor analytics snippet"
git push origin main
```

Pushing to `main` triggers the existing **Deploy site** workflow, which injects the Firebase API key from the GitHub secret and publishes to GitHub Pages. The analytics snippet itself contains no secrets.

## 6. Verify

1. Open the live site in a **new incognito/private window** (so the tab has no sessionStorage entry).
2. Check your Discord channel — an embed should appear within a few seconds:
   - **Red** if VPN / proxy / Tor / hosting / abuse-list is flagged, **amber** for iCloud Private Relay only, **green** otherwise.
   - Up to 8 compact fields: Page & Browser, Geographic & Regional, Cloudflare Geo, IP2Location Geo, Privacy & Threat Flags, Network & ISP, Company & Hosting, Abuse Contact. Empty/null values and absent objects are omitted. The three geo fields are labelled separately because databases often disagree.
   - Empty/null values are omitted rather than shown.
3. **Refresh the same tab** — no second embed (sessionStorage dedupe). Open a different page or a new tab — a new embed appears.
4. Optional command-line checks (replace the Worker URL):

```bash
# Preflight should return 204 with CORS headers
curl -i -X OPTIONS <WORKER_URL> \
  -H 'Origin: https://a-star-grind.github.io' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type'

# A normal POST should return {"ok":true}
curl -i -X POST <WORKER_URL> \
  -H 'Origin: https://a-star-grind.github.io' \
  -H 'Content-Type: application/json' \
  -d '{"page":"/larpoxbridge/","referrer":"Direct","screen":"1920 x 1080","language":"en-US"}'
```

Note: `curl`-style User-Agents are deliberately filtered as bots by the Worker, so the second command returns `{"ok":true,"skipped":"bot"}` and does **not** post to Discord. To test a real embed, use a browser or add a normal browser User-Agent header to the curl command.

## 7. Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| Browser console: CORS error | Origin mismatch. Check the exact origin in the error, add it to `ALLOWED_ORIGINS` in `worker.js` or the `ALLOWED_ORIGINS` variable, then redeploy. |
| Response `Forbidden origin` | Request didn't come from an allowed origin (or `Origin` header missing). |
| Response `Worker is not configured` | One or both secrets are missing/renamed. Re-add them under Settings → Variables & Secrets and redeploy. |
| Embed has a "Lookup Status" field | IPLocate key invalid, quota exceeded, or lookup timed out. Check the key and free-tier quota. |
| No embed at all | Check the Discord webhook URL secret and the Worker logs (Workers & Pages → Worker → Logs). Also confirm the visit wasn't filtered as a bot. |
| Discord rejects the embed | Unlikely (fields are trimmed below Discord's 25-field / 6,000-char limits), but check Worker logs for `Discord webhook returned HTTP …`. |
| Duplicate alerts on refresh | sessionStorage was cleared or the URL path changed (trailing slash counts as a different path). |

## Blocked IPs and VPN gate

The Worker denies access (soft gate) when either:

1. the visitor's IP matches an entry in the `BLOCKED_IPS` secret (exact IPs and IPv4/IPv6 CIDR ranges, comma-separated), **or**
2. IPLocate reports `privacy.is_vpn`, `is_proxy`, or `is_tor` as true.

`is_icloud_relay` and `is_hosting` do **not** block. The blacklist is checked before `IGNORED_IPS`, so a blacklisted address still produces an alert even if it is also in the noise filter.

Manage the blacklist with:

```bash
wrangler secret put BLOCKED_IPS
# e.g. 208.87.241.79,104.192.227.250,2a09:bac0::/29
wrangler deploy   # redeploy so the new value is picked up
```

Blocked visits produce a **red** Discord embed (page/browser context, IP, and block reason). Only the first load per path per tab alerts; refreshes still check the gate but stay silent.

The page content is hidden by default and shown **only after** the Worker says allowed. With JavaScript disabled, a `<noscript>` message is shown instead. If the Worker request fails (ad-blocker, offline, Cloudflare error) the page stays hidden and shows a "Couldn't verify access — Retry" panel (**fail closed**). This means a legitimate visitor with an ad-blocker may need to disable it; the check only runs on page load, so enabling a VPN afterwards is not detected. Real access control still requires Cloudflare in front of a custom domain. VPN detection is imperfect — WARP, iCloud Relay, corporate VPNs and privacy relays can slip through or cause false positives.

### Emergency bypass

If the gate breaks or locks everyone out, use the secret token in the URL:

```
https://a-star-grind.github.io/larpoxbridge/?gate=<GATE_BYPASS_TOKEN>
```

The Worker accepts the token from the `GATE_BYPASS_TOKEN` secret, skips all blocking and Discord alerts, and the page reveals itself. To change the token:

```bash
wrangler secret put GATE_BYPASS_TOKEN
wrangler deploy
```

For maintenance you can also disable blocking entirely by setting the plain-text secret `GATE_DISABLED=true` (`wrangler secret put GATE_DISABLED`, then deploy). Remove it or set it to `false` to restore the gate.

## Whitelisted IPs (no Discord alert)

Add addresses you don't want to log to a Cloudflare secret named `IGNORED_IPS`:

```bash
wrangler secret put IGNORED_IPS
# e.g. 90.220.149.135,192.168.1.0/24
```

Entries are comma-separated and can be **exact IPs** or **IPv4 CIDR ranges**. An exact match also works for IPv6 addresses. The check runs before IPLocate/IP2Location/Discord, so whitelisted visits are free and completely silent. The browser still receives a normal `{"ok":true,"skipped":"whitelisted"}` response.

To view or change the list later, run `wrangler secret put IGNORED_IPS` again with the new value.

## Geolocation cross-checks

The embed shows up to three independent location estimates: IPLocate.io (which also supplies the security/ISP/abuse data), Cloudflare's own `request.cf` data, and IP2Location's keyless API (the source used by whatismyipaddress.com). They frequently disagree — that's expected; IP geolocation maps an IP to an ISP network point, not a device.

IP2Location's keyless API allows 1,000 lookups/day, but that quota is **per source IP** and its egress IPs are shared. From a Cloudflare Worker it is effectively exhausted already (HTTP 429), so a free API key is strongly recommended: register at <https://www.ip2location.io/>, then store the key as a fourth Cloudflare secret named `IP2LOCATION_API_KEY` (`wrangler secret put IP2LOCATION_API_KEY`). The Worker automatically sends it as a Bearer token when present. Until then the embed shows an "IP2 status" line saying the quota is exceeded — the rest of the embed is unaffected.

Both the keyless and free plans require attribution, which is why `index.html` contains the "IP geolocation by IP2Location.io" footer link — keep it in place.

## Security & privacy notes

- The IP address is taken from Cloudflare's `CF-Connecting-IP` header, not from the browser, so visitors can't spoof it by editing the request. The `Origin` header is checked server-side as well (CORS alone is not access control).
- Embed text from the browser is sanitized and Discord mentions are disabled (`allowed_mentions.parse: []`), so a crafted referrer can't ping your channel or break the layout.
- The worker URL is public by design; the two secrets are not. Never commit them, and rotate either one if it is ever pasted into a chat, ticket, or screenshot.
- You are logging IP addresses, approximate location, ISP and browsing context. If this site is used by people outside your group, add a short disclosure to your privacy policy / site footer stating that visits are logged for security and analytics.
