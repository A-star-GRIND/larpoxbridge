/*
 * Bulk-delete Firebase Authentication users (anonymous visitors and old
 * accounts). This does NOT touch Firestore: games, players and ratings stay
 * exactly as they are.
 *
 * The manager account is always preserved. New anonymous users will be created
 * again the next time people open the site (the app signs visitors in
 * anonymously for online play), so this is a cleanup, not a permanent fix.
 *
 * Dry run by default. Add --apply to actually delete.
 *
 * Usage:
 *   npm install --no-save firebase-admin
 *   node scripts/cleanup-auth-users.mjs /path/to/key.json            # preview
 *   node scripts/cleanup-auth-users.mjs /path/to/key.json --apply    # delete
 *   node scripts/cleanup-auth-users.mjs /path/to/key.json --anonymous-only --apply
 */
import { readFileSync } from "node:fs";

let admin, authModule;
try {
  admin = await import("firebase-admin/app");
  authModule = await import("firebase-admin/auth");
} catch (e) {
  console.error("firebase-admin is not installed. Run: npm install --no-save firebase-admin");
  process.exit(1);
}

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const anonymousOnly = args.includes("--anonymous-only");
const keyPath = process.env.GOOGLE_APPLICATION_CREDENTIALS || args.find(function (a) { return !a.startsWith("--"); });
const keepEmail = String(process.env.KEEP_EMAIL || "BrianDong22@gmail.com").toLowerCase();

if (!keyPath) {
  console.error("Provide a service-account key path via GOOGLE_APPLICATION_CREDENTIALS or as the first argument.");
  process.exit(1);
}

let serviceAccount;
try {
  serviceAccount = JSON.parse(readFileSync(keyPath, "utf8"));
} catch (e) {
  console.error("Could not read the service-account key: " + e.message);
  process.exit(1);
}

if (!admin.getApps().length) admin.initializeApp({ credential: admin.cert(serviceAccount) });
const auth = authModule.getAuth();

const targets = [];
let pageToken;
do {
  const page = await auth.listUsers(1000, pageToken);
  page.users.forEach(function (u) {
    if (u.email && u.email.toLowerCase() === keepEmail) return;
    if (anonymousOnly && u.providerData && u.providerData.length) return;
    targets.push({
      uid: u.uid,
      label: u.email || "anonymous",
      anonymous: !u.email || !u.providerData || u.providerData.length === 0,
    });
  });
  pageToken = page.pageToken;
} while (pageToken);

const anonCount = targets.filter(function (u) { return u.anonymous; }).length;
console.log("Manager account kept: " + keepEmail);
console.log("Users to delete: " + targets.length + " (" + anonCount + " anonymous)");
if (!targets.length) process.exit(0);
console.log("Examples: " + targets.slice(0, 10).map(function (u) { return u.label; }).join(", "));

if (!apply) {
  console.log("DRY RUN — nothing deleted. Add --apply to delete these users.");
  process.exit(0);
}

let deleted = 0;
for (let i = 0; i < targets.length; i += 1000) {
  const uids = targets.slice(i, i + 1000).map(function (u) { return u.uid; });
  const result = await auth.deleteUsers(uids);
  deleted += result.successCount;
  console.log("Deleted " + result.successCount + " users (" + result.failureCount + " failed)");
  if (result.errors && result.errors.length) {
    result.errors.forEach(function (e) { console.error("  " + e.index + ": " + e.message); });
  }
}
console.log("Done. Deleted " + deleted + " Authentication users. Firestore data was not touched.");
