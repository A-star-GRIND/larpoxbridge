/*
 * One-off helper: set the `admin: true` custom claim on the manager account.
 * Custom claims cannot be set from the Firebase console, so this uses the
 * Admin SDK with a service-account key.
 *
 * The key must NOT be committed. Provide it either as:
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json
 * or as the first argument.
 *
 * Usage:
 *   npm install firebase-admin
 *   node scripts/set-admin-claim.mjs /path/to/key.json BrianDong22@gmail.com
 *
 * After running, the manager must sign out and sign in again so the claim
 * appears in their Firebase ID token.
 */
import { readFileSync } from "node:fs";

let admin;
try {
  admin = await import("firebase-admin/app");
  var authModule = await import("firebase-admin/auth");
} catch (e) {
  console.error("firebase-admin is not installed. Run: npm install firebase-admin");
  process.exit(1);
}

const keyPath = process.env.GOOGLE_APPLICATION_CREDENTIALS || process.argv[2];
const who = process.argv[3] || process.env.ADMIN_UID || "BrianDong22@gmail.com";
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

if (!admin.getApps().length) {
  admin.initializeApp({ credential: admin.cert(serviceAccount) });
}
const auth = authModule.getAuth();

try {
  const user = who.includes("@")
    ? await auth.getUserByEmail(who)
    : await auth.getUser(who);
  await auth.setCustomUserClaims(user.uid, { admin: true });
  console.log("Set admin claim on: " + user.uid + " (" + user.email + ")");
  console.log("Now sign out and sign in again on the site so the token picks it up.");
  console.log("Also bump MANAGER_EPOCH in firestore.rules and deploy the rules.");
} catch (e) {
  console.error("Failed to set claim: " + (e && e.message ? e.message : e));
  process.exit(1);
}
