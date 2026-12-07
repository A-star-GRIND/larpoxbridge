/**
 * Visitor analytics + security tracker for larpoxbridge (Cloudflare Worker).
 *
 * Flow: GitHub Pages page -> POST (page/referrer/screen/language) -> this Worker
 *       -> IPLocate.io lookup using the real client IP from CF-Connecting-IP
 *       -> one Discord embed via a private webhook.
 *
 * Secrets (set in Cloudflare, NEVER in this public repo):
 *   IPLOCATE_API_KEY      - your key from https://www.iplocate.io/
 *   DISCORD_WEBHOOK_URL   - the webhook URL from your private Discord channel
 *
 * Optional plain-text variable (for a custom domain):
 *   ALLOWED_ORIGINS       - comma-separated origins, e.g. https://example.com,https://www.example.com
 *
 * Deploy: paste this file into a Worker in the Cloudflare dashboard (or wrangler),
 * then add the two secrets under Settings -> Variables & Secrets.
 */

/* GitHub Pages origin. The origin is scheme + host + port, so this one entry
   covers both https://a-star-grind.github.io/larpoxbridge/ and any other
   project page on the same account. Add a custom domain to the list or to
   env.ALLOWED_ORIGINS if you start using one. */
const ALLOWED_ORIGINS = new Set([
  "https://a-star-grind.github.io",
  // "https://your-custom-domain.com",
]);

/* Search-engine / crawler / generic HTTP-client User-Agents are ignored so
   they don't flood the Discord channel. */
const BOT_UA = /(googlebot|bingbot|slurp|yandex(bot|images)?|baiduspider|duckduckbot|facebookexternalhit|facebookexternalhit\/|twitterbot|linkedinbot|whatsapp|skypeuripreview|applebot|petalbot|ahrefsbot|semrushbot|mj12bot|dotbot|gigabot|ia_archiver|archive\.org_bot|turnitinbot|bytespider|tiktokbot|pinterestbot|telegrambot|discordbot|embedly|quora link preview|outbrain|vkshare|sogou|exabot|msnbot|wget|curl|python-requests|node-fetch|postmanruntime)/i;

const COLORS = { red: 15158332, amber: 15105570, green: 3066993 };

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.assign({ "content-type": "application/json; charset=utf-8" }, headers || {}),
  });
}

/* Whitelist: entries are exact IPs or IPv4 CIDR ranges, comma-separated.
   Matching happens before any external API call, so ignored visits cost
   nothing and never reach Discord. */
function ipv4ToInt(value) {
  const parts = String(value).split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}
/* Expand an IPv6 address (including :: compression and embedded IPv4) into a
   128-bit integer so both exact and prefix matches work. */
function ipv6ToInt(value) {
  let s = String(value || "").toLowerCase().trim();
  if (s.indexOf(":") < 0) return null;
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.indexOf(".") >= 0) { // e.g. ::ffff:192.0.2.1
    const v4 = ipv4ToInt(tail);
    if (v4 === null) return null;
    s = s.slice(0, lastColon + 1) + ((v4 >>> 16) & 0xffff).toString(16) + ":" + (v4 & 0xffff).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const groups = left.concat(new Array(missing).fill("0"), right);
  if (groups.length !== 8) return null;
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    n = (n << 16n) | BigInt(parseInt(g, 16));
  }
  return n;
}
function isIgnored(ip, list) {
  const current = String(ip || "").toLowerCase();
  for (const entry of String(list || "").split(",")) {
    const e = entry.trim().toLowerCase();
    if (!e) continue;
    if (e === current) return true;
    if (e.indexOf(":") >= 0 && current.indexOf(":") >= 0) {
      const a = ipv6ToInt(e), b = ipv6ToInt(current);
      if (a !== null && b !== null && a === b) return true;
    }
    const slash = e.indexOf("/");
    if (slash > 0 && e.slice(0, slash).indexOf(":") >= 0 && current.indexOf(":") >= 0) {
      const base = ipv6ToInt(e.slice(0, slash));
      const addr = ipv6ToInt(current);
      const bits = Number(e.slice(slash + 1));
      if (base === null || addr === null || !Number.isInteger(bits) || bits < 0 || bits > 128) continue;
      const shifted = BigInt(128 - bits);
      const mask = bits === 0 ? 0n : ((1n << BigInt(bits)) - 1n) << shifted;
      if ((addr & mask) === (base & mask)) return true;
      continue;
    }
    if (slash < 1) continue;
    const base = ipv4ToInt(e.slice(0, slash));
    const addr = ipv4ToInt(current);
    const bits = Number(e.slice(slash + 1));
    if (base === null || addr === null || !Number.isInteger(bits) || bits < 0 || bits > 32) continue;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if ((addr & mask) === (base & mask)) return true;
  }
  return false;
}

function normalizeOrigin(origin) {
  return String(origin || "").trim().replace(/\/+$/, "").toLowerCase();
}

function isAllowedOrigin(origin, env) {
  const o = normalizeOrigin(origin);
  if (!o) return false;
  if (ALLOWED_ORIGINS.has(o)) return true;

  /* TEMPORARY testing allowance: set DEV_ALLOW_LOCALHOST=true only while
     testing from a local HTTP server, then redeploy without it. */
  if (String(env.DEV_ALLOW_LOCALHOST || "").toLowerCase() === "true") {
    try {
      const u = new URL(o);
      if ((u.protocol === "http:" || u.protocol === "https:") &&
          (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return true;
    } catch (e) {}
  }

  return String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(normalizeOrigin)
    .some(function (x) { return x === o; });
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-admin-token",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

/* Neutralise anything that could break the embed layout or produce a Discord
   mention. A zero-width space after @everyone / @here / @channel stops pings
   while leaving real addresses (e.g. abuse emails) intact and copyable. */
function clean(value, max) {
  let s = String(value == null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/`/g, "'")
    .replace(/@(?=(everyone|here|channel)\b)/gi, "@\u200b")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length > max) s = s.slice(0, max - 1) + "\u2026";
  return s;
}

function code(value, max) {
  const s = clean(value, max);
  return s ? "`" + s + "`" : "";
}

function item(label, value) {
  return value ? "**" + label + ":** " + value : "";
}

function lines(arr) {
  const s = arr.filter(Boolean).join("\n");
  return s ? s.slice(0, 1000) : "\u2014";
}

function flagEmoji(countryCode) {
  const c = clean(countryCode, 2).toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) return "";
  return String.fromCodePoint.apply(null, c.split("").map(function (ch) { return 127397 + ch.charCodeAt(0); }));
}

function yesNo(value) {
  if (value === true) return "\ud83d\udea9 Yes";   // detected / flagged
  if (value === false) return "\u2705 No";        // clean
  return "\u2753 Unknown";
}

/* Summary built from the server-side User-Agent header, not from the POST body,
   so a page can't spoof its own device info. */
function parseUA(ua, hints) {
  const s = clean(ua, 300);
  let device = "Desktop", os = "", browser = "", m;

  if (/Windows NT 10\.0/.test(s)) os = "Windows 10/11";
  else if (/Windows NT 6\.3/.test(s)) os = "Windows 8.1";
  else if (/Windows NT 6\.1/.test(s)) os = "Windows 7";
  else if ((m = s.match(/Android\s+([\d.]+)/))) { os = "Android " + m[1]; device = "Phone"; }
  else if (/iPhone|iPad|iPod/.test(s)) {
    device = /iPad/.test(s) ? "Tablet" : "Phone";
    os = "iOS";
    if ((m = s.match(/OS\s+(\d+[._]\d+)/))) os = "iOS " + m[1].replace(/_/g, ".");
  } else if ((m = s.match(/Mac OS X\s+(\d+[._]\d+)/))) os = "macOS " + m[1].replace(/_/g, ".");
  else if (/Macintosh/.test(s)) os = "macOS";
  else if (/CrOS/.test(s)) os = "ChromeOS";
  else if (/Windows/.test(s)) os = "Windows";
  else if (/X11|Linux/.test(s)) os = "Linux";

  if ((m = s.match(/Edg(?:e|A|iOS)?\/([\d.]+)/))) browser = "Edge " + m[1].split(".")[0];
  else if ((m = s.match(/CriOS\/([\d.]+)/))) browser = "Chrome iOS " + m[1].split(".")[0];
  else if ((m = s.match(/FxiOS\/([\d.]+)/))) browser = "Firefox iOS " + m[1].split(".")[0];
  else if ((m = s.match(/OPR\/([\d.]+)/))) browser = "Opera " + m[1].split(".")[0];
  else if ((m = s.match(/SamsungBrowser\/([\d.]+)/))) browser = "Samsung Internet " + m[1].split(".")[0];
  else if (/DuckDuckGo/.test(s)) browser = "DuckDuckGo";
  else if ((m = s.match(/Firefox\/([\d.]+)/))) browser = "Firefox " + m[1].split(".")[0];
  else if ((m = s.match(/Chrome\/([\d.]+)/))) browser = "Chrome " + m[1].split(".")[0];
  else if ((m = s.match(/Version\/([\d.]+).*Safari/))) browser = "Safari " + m[1].split(".")[0];
  else if (/Trident|MSIE/.test(s)) browser = "Internet Explorer";

  if (device === "Desktop" && /Mobi|Android|iPhone|Windows Phone/.test(s)) device = "Phone";
  if (device === "Desktop" && /Tablet|iPad/.test(s)) device = "Tablet";

  /* Client Hints from the browser are more reliable than a reduced/frozen
     User-Agent. navigator.platform and userAgentData.brands are supplied by
     the page itself, but they are only used to label the device, never for
     IP or security decisions. */
  if (hints) {
    const p = String(hints.platform || hints.uaPlatform || "");
    if (/Win32|Windows/i.test(p)) os = "Windows";
    else if (/MacIntel|Macintosh|Mac/i.test(p)) os = "macOS";
    else if (/iPhone|iPad|iPod/i.test(p)) os = "iOS";
    else if (/Android/i.test(p)) os = "Android";
    else if (/Linux/i.test(p)) os = "Linux";
    if (hints.mobile) device = "Mobile";
    const brands = String(hints.brands || "").split(",")
      .map(function (x) { return x.trim(); })
      .filter(function (x) { return x && !/Not A;Brand/i.test(x); });
    if (brands.length) browser = brands[brands.length - 1]; // real browser is last in Chromium hints
  }

  return [device, os || "Unknown OS", browser || "Unknown browser"].join(" \u00b7 ");
}

function embedSize(e) {
  return (e.title || "").length + (e.description || "").length +
    (e.footer && e.footer.text ? e.footer.text.length : 0) +
    e.fields.reduce(function (n, f) { return n + f.name.length + f.value.length; }, 0);
}

function buildEmbed(data, ctx, lookupError, cf, ip2, ip2Error) {
  const p = data.privacy || {};
  const asn = data.asn || {};
  const company = data.company || {};
  const hosting = data.hosting || {};
  const abuse = data.abuse || {};

  const threat = ["is_vpn", "is_proxy", "is_tor", "is_hosting", "is_abuser"]
    .some(function (k) { return p[k] === true; });
  const relay = !threat && p.is_icloud_relay === true;
  const color = threat ? COLORS.red : relay ? COLORS.amber : COLORS.green;

  const cc = clean(data.country_code, 2).toUpperCase();
  const flag = flagEmoji(cc);
  const country = clean(data.country, 60);
  const where = [
    clean(data.city, 60),
    clean(data.subdivision, 60),
    code(data.postal_code, 20),
    country ? country + (flag ? " " + flag : "") : "",
  ].filter(Boolean).join(", ");

  let coords = "";
  if (data.latitude != null && data.longitude != null &&
      Number.isFinite(Number(data.latitude)) && Number.isFinite(Number(data.longitude))) {
    const lat = Number(data.latitude), lon = Number(data.longitude);
    const q = encodeURIComponent(lat + "," + lon);
    coords = lat.toFixed(4) + ", " + lon.toFixed(4) + " \u00b7 [Maps](https://www.google.com/maps/search/?api=1&query=" + q + ")";
  }

  const calling = data.calling_code ? "+" + clean(data.calling_code, 8) : "";
  const registry = asn.rir || asn.registry || "";

  const fields = [];
  fields.push({
    name: "\ud83d\udcc4 Page & Browser",
    value: lines([
      item("Page", code(ctx.page, 120)),
      item("Referrer", code(ctx.referrer, 120)),
      item("Device / OS / Browser", ctx.uaLine),
      item("User agent", code(ctx.ua, 160)),
      item("Platform hint", code(ctx.platform, 60)),
      item("Screen", code(ctx.screen, 40)),
      item("Language", code(ctx.language, 40)),
      item("CF Ray", code(ctx.ray, 40)),
    ]),
    inline: false,
  });

  fields.push({
    name: "\ud83d\udccd Geographic & Regional",
    value: lines([
      item("IP", code(data.ip || ctx.ip, 45)),
      item("Location", where),
      item("Continent", clean(data.continent, 60)),
      item("EU", data.is_eu == null ? "" : (data.is_eu ? "Yes" : "No")),
      item("Coordinates", coords),
      item("Local time zone", code(data.time_zone, 60)),
      item("Currency / Calling code", [code(data.currency_code, 10), calling].filter(Boolean).join(" \u00b7 ")),
    ]),
    inline: false,
  });

  /* Cloudflare has its own geolocation database, derived from its network
     telemetry. It is often more granular than a single third-party IP DB, so
     we show it as a labelled cross-check rather than silently overwriting
     IPLocate's values. request.cf is supplied by Cloudflare, not the browser. */
  cf = cf || {};
  let cfCoords = "";
  if (cf.latitude != null && cf.longitude != null &&
      Number.isFinite(Number(cf.latitude)) && Number.isFinite(Number(cf.longitude))) {
    const lat = Number(cf.latitude), lon = Number(cf.longitude);
    cfCoords = lat.toFixed(4) + ", " + lon.toFixed(4) + " \u00b7 [Maps](https://www.google.com/maps/search/?api=1&query=" +
      encodeURIComponent(lat + "," + lon) + ")";
  }
  const cfCountry = clean(cf.country, 60);
  const cfFlag = flagEmoji(cf.countryCode || data.country_code);
  const cfWhere = [
    clean(cf.city, 60),
    clean(cf.region, 60),
    code(cf.postalCode, 20),
    cfCountry ? cfCountry + (cfFlag ? " " + cfFlag : "") : "",
  ].filter(Boolean).join(", ");
  const cfLines = lines([
    item("CF location", cfWhere),
    item("CF coordinates", cfCoords),
    item("CF timezone", code(cf.timezone, 60)),
    item("CF network", [code(cf.asn, 20), clean(cf.asOrganization, 80)].filter(Boolean).join(" \u00b7 ")),
  ]);
  if (cfLines !== "\u2014") fields.push({ name: "\u2601\ufe0f Cloudflare Geo", value: cfLines, inline: false });

  /* Third opinion: IP2Location's keyless API is the data source used by
     whatismyipaddress.com. Like all IP geo databases it is an approximation;
     it is labelled separately so conflicting cities are easy to compare.
     Free/keyless usage requires attribution on the site (see index.html). */
  ip2 = ip2 || {};
  let ip2Coords = "";
  if (ip2.latitude != null && ip2.longitude != null &&
      Number.isFinite(Number(ip2.latitude)) && Number.isFinite(Number(ip2.longitude))) {
    const lat = Number(ip2.latitude), lon = Number(ip2.longitude);
    ip2Coords = lat.toFixed(4) + ", " + lon.toFixed(4) + " \u00b7 [Maps](https://www.google.com/maps/search/?api=1&query=" +
      encodeURIComponent(lat + "," + lon) + ")";
  }
  const ip2Country = clean(ip2.country_name, 60);
  const ip2Flag = flagEmoji(ip2.country_code || data.country_code);
  const ip2Where = [
    clean(ip2.city_name, 60),
    clean(ip2.region_name, 60),
    code(ip2.zip_code, 20),
    ip2Country ? ip2Country + (ip2Flag ? " " + ip2Flag : "") : "",
  ].filter(Boolean).join(", ");
  const ip2Lines = lines([
    item("IP2 location", ip2Where),
    item("IP2 coordinates", ip2Coords),
    item("IP2 timezone", code(ip2.time_zone, 20)),
    item("IP2 network", [ip2.asn ? code("AS" + clean(ip2.asn, 10), 15) : "", clean(ip2.as, 80)].filter(Boolean).join(" \u00b7 ")),
    ip2Error ? item("IP2 status", clean(ip2Error, 100)) : "",
  ]);
  if (ip2Lines !== "\u2014") fields.push({ name: "\ud83d\uddfa\ufe0f IP2Location Geo", value: ip2Lines, inline: false });

  fields.push({
    name: "\ud83d\udee1 Privacy & Threat Flags",
    value: lines([
      "**VPN:** " + yesNo(p.is_vpn) + "   **Proxy:** " + yesNo(p.is_proxy),
      "**Tor:** " + yesNo(p.is_tor) + "   **iCloud Relay:** " + yesNo(p.is_icloud_relay),
      "**Hosting:** " + yesNo(p.is_hosting) + "   **Abuse list:** " + yesNo(p.is_abuser),
      "**Anonymous:** " + yesNo(p.is_anonymous) + "   **Anycast:** " + (data.is_anycast == null ? "\u2753 Unknown" : (data.is_anycast ? "\ud83d\udea9 Yes" : "\u2705 No")),
    ]),
    inline: false,
  });

  const net = lines([
    item("ISP / Org", clean(asn.name, 100)),
    item("ASN", code(asn.asn, 20) + (asn.type ? " \u00b7 **Type:** " + clean(asn.type, 30) : "")),
    item("Route", code(asn.route, 60)),
    item("Registry / RIR", code(registry, 20)),
  ]);
  if (net !== "\u2014") fields.push({ name: "\ud83c\udf10 Network & ISP", value: net, inline: false });

  const org = lines([
    item("Company", clean(company.name, 100)),
    item("Company domain", code(company.domain, 80)),
    item("Organisation type", clean(company.type, 40)),
    item("Hosting provider", clean(hosting.provider, 100)),
    item("Hosting domain", code(hosting.domain, 80)),
    item("Hosting network", code(hosting.network, 60)),
  ]);
  if (org !== "\u2014") fields.push({ name: "\ud83c\udfe2 Company & Hosting", value: org, inline: false });

  const contact = lines([
    item("Abuse email", code(abuse.email, 80)),
    item("Abuse phone", code(abuse.phone, 40)),
  ]);
  if (contact !== "\u2014") fields.push({ name: "\u260e\ufe0f Abuse Contact", value: contact, inline: false });

  if (lookupError) {
    fields.push({
      name: "\u26a0\ufe0f Lookup Status",
      value: clean(lookupError, 200),
      inline: false,
    });
  }

  const embed = {
    title: ("\ud83d\udc64 Visitor" + (flag ? " " + flag : "") + (country ? " \u2014 " + country : "")).slice(0, 256),
    color: color,
    fields: fields,
    footer: { text: "IPLocate.io lookup \u00b7 " + new Date().toISOString() },
  };

  /* Defensive trim: comfortably under Discord's 25 fields / 6000 characters
     even if a future API field is unexpectedly long. */
  const optional = ["\ud83c\udfe2 Company & Hosting", "\u260e\ufe0f Abuse Contact", "\ud83c\udf10 Network & ISP"];
  for (const name of optional) {
    if (embedSize(embed) <= 6000) break;
    const i = embed.fields.findIndex(function (f) { return f.name === name; });
    if (i >= 0) embed.fields.splice(i, 1);
  }
  embed.fields.forEach(function (f) {
    if (embedSize(embed) > 6000 && f.value.length > 200) f.value = f.value.slice(0, 199) + "\u2026";
  });

  return embed;
}

async function getJSONWithTimeout(url, ms, headers) {
  const res = await postWithTimeout(url, {
    headers: Object.assign({ accept: "application/json" }, headers || {}),
  }, ms);
  if (!res.ok) throw new Error("HTTP " + res.status); // status only; never echo a URL containing a key
  return res.json();
}

async function postWithTimeout(url, options, ms) {
  const controller = new AbortController();
  const timer = setTimeout(function () { controller.abort(); }, ms);
  try {
    return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
  } finally {
    clearTimeout(timer);
  }
}

/* Admin API: the site's manager panel calls this to maintain the KV-backed
   allowlist. The token is a Cloudflare secret and is only ever typed into the
   panel by the manager (stored in sessionStorage, never in the repo). */
async function handleAdmin(body, request, env, cors) {
  const token = String(request.headers.get("X-Admin-Token") || "");
  if (!env.ADMIN_TOKEN || token !== env.ADMIN_TOKEN) {
    return json({ error: "Unauthorized" }, 401, cors);
  }
  let list = [];
  try {
    const stored = await env.ALLOWLIST.get("ips", "json");
    if (Array.isArray(stored)) list = stored;
  } catch (e) {}
  list = list.map(function (x) { return String(x).toLowerCase(); });

  const action = body.adminAction;
  if (action === "list") return json({ ok: true, ips: list }, 200, cors);

  if (action === "add" || action === "remove") {
    const entry = String(body.ip || "").trim().toLowerCase();
    if (!/^[0-9a-f:.]+(\/\d{1,3})?$/.test(entry)) {
      return json({ error: "Enter a valid IP or IPv4 CIDR range" }, 400, cors);
    }
    if (action === "add") {
      if (list.indexOf(entry) < 0) list.push(entry);
    } else {
      list = list.filter(function (x) { return x !== entry; });
    }
    try {
      await env.ALLOWLIST.put("ips", JSON.stringify(list));
    } catch (e) {
      return json({ error: "Could not save the allowlist" }, 500, cors);
    }
    return json({ ok: true, ips: list }, 200, cors);
  }
  return json({ error: "Unknown action" }, 400, cors);
}

export default {
  async fetch(request, env) {
    /* TEMPORARY diagnostic: open /?check=1 in a browser to see the exact IP
       Cloudflare passes to the Worker and whether it passes the gate. */
    if (request.method === "GET" && new URL(request.url).searchParams.get("check") === "1") {
      const ip = String(request.headers.get("CF-Connecting-IP") || "").trim();
      let list = [];
      try {
        const stored = await env.ALLOWLIST.get("ips", "json");
        if (Array.isArray(stored)) list = stored;
      } catch (e) {}
      return json({
        ip: ip,
        gateActive: list.length > 0,
        allowed: list.length ? isIgnored(ip, list.join(",")) : true,
      }, 200, { "content-type": "application/json; charset=utf-8" });
    }

    const origin = request.headers.get("Origin") || "";
    const allowed = isAllowedOrigin(origin, env);
    const cors = allowed ? corsHeaders(origin) : {};

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== "POST") {
      return json({ error: "Method not allowed" }, 405, cors);
    }
    if (!allowed) {
      return json({ error: "Forbidden origin" }, 403, {});
    }
    if (!env.IPLOCATE_API_KEY || !env.DISCORD_WEBHOOK_URL) {
      console.error("Worker is missing IPLOCATE_API_KEY or DISCORD_WEBHOOK_URL.");
      return json({ error: "Worker is not configured" }, 500, cors);
    }

    const ua = request.headers.get("User-Agent") || "";
    if (!ua || BOT_UA.test(ua)) {
      return json({ ok: true, skipped: "bot" }, 200, cors);
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ error: "Invalid JSON body" }, 400, cors);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ error: "Invalid payload" }, 400, cors);
    }
    if (typeof body.adminAction === "string") {
      return handleAdmin(body, request, env, cors);
    }

    /* The IP is read from Cloudflare, never from the browser payload. */
    const ip = String(request.headers.get("CF-Connecting-IP") || "").trim();
    if (!/^[0-9a-fA-F:.]{2,45}$/.test(ip)) {
      return json({ error: "No valid client IP" }, 400, cors);
    }
    /* Soft gate: once an allowlist exists, only listed IPs get the app.
       A KV failure fails open so a Cloudflare hiccup can't lock everyone out. */
    let allowList = [];
    try {
      const stored = await env.ALLOWLIST.get("ips", "json");
      if (Array.isArray(stored)) allowList = stored;
    } catch (e) {}
    if (allowList.length && !isIgnored(ip, allowList.join(","))) {
      return json({ ok: true, blocked: true, skipped: "not-allowed" }, 200, cors);
    }
    if (isIgnored(ip, env.IGNORED_IPS)) {
      return json({ ok: true, skipped: "whitelisted" }, 200, cors);
    }
    /* A tab that has already alerted still checks the gate, but pays no
       API/Discord cost on refreshes. */
    if (body.notify === false) return json({ ok: true }, 200, cors);

    const ctx = {
      page: clean(body.page, 200),
      referrer: clean(body.referrer || "Direct", 200),
      screen: clean(body.screen, 40),
      language: clean(body.language, 40),
      uaLine: parseUA(ua, {
        platform: body.platform,
        uaPlatform: body.uaPlatform,
        brands: body.brands,
        mobile: body.mobile === true,
      }),
      ua: ua,
      platform: clean(body.platform, 60),
      ray: clean(request.headers.get("CF-Ray"), 40),
      ip: ip,
    };

    /* Both lookups run in parallel so the extra cross-check doesn't add a
       second round trip. A failure in one never blocks the other. */
    const lookupUrl = "https://www.iplocate.io/api/lookup/" + encodeURIComponent(ip) +
      "?apikey=" + encodeURIComponent(env.IPLOCATE_API_KEY);
    const ip2Url = "https://api.ip2location.io/?ip=" + encodeURIComponent(ip) + "&format=json";
    /* The keyless API's 1,000/day quota is shared by all callers from the same
       egress IP, which is unreliable from a Worker. A free key gives 50k/month
       and is sent as a Bearer token, never in the URL. */
    const ip2Headers = env.IP2LOCATION_API_KEY
      ? { Authorization: "Bearer " + env.IP2LOCATION_API_KEY }
      : {};
    const results = await Promise.allSettled([
      getJSONWithTimeout(lookupUrl, 8000),
      getJSONWithTimeout(ip2Url, 8000, ip2Headers),
    ]);

    let data = {}, ip2 = {}, lookupError = "", ip2Error = "";
    if (results[0].status === "fulfilled") data = results[0].value;
    else lookupError = /HTTP 4|HTTP 5/.test(String(results[0].reason && results[0].reason.message))
      ? "IPLocate lookup failed (HTTP error)."
      : "IPLocate lookup failed (network error).";
    if (results[1].status === "fulfilled") ip2 = results[1].value;
    else {
      const why = String((results[1].reason && results[1].reason.message) || "");
      ip2Error = /HTTP 429/.test(why)
        ? "Daily quota exceeded \u2014 add a free IP2LOCATION_API_KEY secret."
        : /HTTP 4|HTTP 5/.test(why)
          ? "IP2Location lookup failed (HTTP error)."
          : "IP2Location lookup failed (network error).";
    }

    const embed = buildEmbed(data, ctx, lookupError, request.cf, ip2, ip2Error);
    try {
      const sent = await postWithTimeout(env.DISCORD_WEBHOOK_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          embeds: [embed],
          allowed_mentions: { parse: [] }, // no pings from visitor-controlled strings
        }),
      }, 8000);
      if (!sent.ok) {
        console.error("Discord webhook returned HTTP " + sent.status);
        return json({ ok: false, error: "Discord delivery failed" }, 502, cors);
      }
    } catch (e) {
      return json({ ok: false, error: "Discord delivery failed" }, 502, cors);
    }

    return json({ ok: true }, 200, cors);
  },
};
