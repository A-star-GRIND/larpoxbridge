# Deploying the Firebase security fix

Nothing here has been deployed. These files were added/changed in the repo:

| File | Purpose |
| --- | --- |
| `firestore.rules` | Server-side access control (the real protection) |
| `firebase.json` | Points Firebase CLI at `firestore.rules` |
| `scripts/set-admin-claim.mjs` | One-off helper to set the `admin: true` custom claim |
| `.gitignore` | Keeps service-account keys and `node_modules` out of the public repo |
| `index.html` | Manager mode now comes from the verified token claim, not the email string |

The site still uses the same Firebase project (`elo-system-b34ae`). Anonymous players do **not** need accounts — the app signs them in anonymously automatically, and they can still use online tables.

---

## Step 1 — Create a service account (one time)

1. Open <https://console.firebase.google.com/> and select project **`elo-system-b34ae`**.
2. Go to **Project settings** (gear icon) → **Service accounts**.
3. Click **Create service account** (or use an existing one).
4. Grant it the **Firebase Admin** role (`roles/firebase.admin`). If that role isn't available, grant **Firebase Authentication Admin** plus permission to update Firestore Security Rules.
5. Finish creation, then click the service account's **⋮ → Manage keys → Add key → Create new key → JSON**.
6. Save the downloaded JSON **outside this repository**, e.g.:
   ```
   C:\Users\Surya\AppData\Local\Temp\opencode\firebase-sa.json
   ```
   Never put it in the repo — this is a public GitHub repository.

## Step 2 — Install the Admin SDK locally

In this folder:

```powershell
cd 'C:\Users\Surya\Desktop\elo system'
npm install --no-save firebase-admin
```

`--no-save` avoids adding a `package.json` to the repo. `node_modules/` is gitignored.

## Step 3 — Set the manager's `admin` claim

Custom claims cannot be set in the Firebase console, which is why this script exists:

```powershell
node scripts/set-admin-claim.mjs 'C:\Users\Surya\AppData\Local\Temp\opencode\firebase-sa.json' BrianDong22@gmail.com
```

Expected output: `Set admin claim on: <uid> (BrianDong22@gmail.com)`.

The claim lives on the user account, so it survives password changes. The user must **sign out and sign in again** for their ID token to contain it.

## Step 4 — Bump the session epoch in `firestore.rules`

Open `firestore.rules` and replace `1797593681` in this line with the current Unix timestamp:

```
&& request.auth.token.auth_time >= 1797593681; // MANAGER_EPOCH — bump on password rotation
```

Get the current value with:

```powershell
node -e "console.log(Math.floor(Date.now()/1000))"
```

This forces every manager session to sign in again. Do this every time the manager password changes.

## Step 5 — Deploy the rules

You need Firebase CLI and access to the project:

```powershell
npm install -g firebase-tools
firebase login
firebase use elo-system-b34ae
firebase deploy --only firestore:rules
```

Confirm the deploy succeeds. If it says the project doesn't exist, run `firebase projects:list` and use the correct project id.

## Step 6 — Kill the intruder's existing session

Changing the password alone does **not** sign anyone out. In **Firebase Console → Authentication → Users**:

1. Find `BrianDong22@gmail.com`.
2. **Disable** or **Delete** the account, then recreate it with the new password.
3. Check the users list for any other accounts, including the same email with a different sign-in provider.

Recreating the account invalidates all old sessions and refresh tokens.

## Step 7 — Verify

1. Open the live site and sign in as the manager with the new password. You should see the admin controls and be able to add/remove games.
2. Open the site in an incognito/private window (anonymous player). Admin controls must be hidden, and creating/joining a table in **Play online** must still work.
3. In Firebase Console → **Firestore Database → Rules → Rules playground**, simulate:
   - Unauthenticated write to `/games/test` → **denied**
   - Authenticated as a normal anonymous user, write to `/games/test` → **denied**
   - Authenticated with the manager account (claim `admin: true`, `auth_time` newer than the epoch), write to `/games/test` → **allowed**
4. Play a rated online game and confirm it is recorded in the leaderboard — anonymous winners must still be able to create `online_…` game docs.

## What the rules allow

- **Reads:** public (leaderboard and table list).
- **`games`:** only the manager can create physical games, update, or delete. Any signed-in player can create a game with an `online_…` id so rated online games still record.
- **`players`:** manager-only writes.
- **`meta/ratings`:** manager-only, plus a narrow exception for signed-in users appending exactly one online game without changing the rating config.
- **`rooms` and subcollections:** any signed-in user (including anonymous) so multiplayer works.

## Cleaning up Authentication users

The app signs every visitor in anonymously, so anonymous Auth accounts accumulate. You can delete them in bulk without touching Firestore data:

```powershell
cd 'C:\Users\Surya\Desktop\elo system'
node scripts/cleanup-auth-users.mjs 'C:\Users\Surya\AppData\Local\Temp\opencode\firebase-sa.json'
```

That is a **dry run** — it prints how many users would be deleted and keeps `BrianDong22@gmail.com`. Add `--apply` to actually delete:

```powershell
node scripts/cleanup-auth-users.mjs 'C:\Users\Surya\AppData\Local\Temp\opencode\firebase-sa.json' --apply
```

Add `--anonymous-only` to delete only accounts with no email/password provider. The script deletes in batches of 1,000 and never writes to Firestore, so games, players and ratings are untouched.

This is a cleanup, not a permanent fix: the next time people open the site, new anonymous accounts are created again. That is normal and required for online play. Deleting them has no effect on the leaderboard, which is stored in Firestore, not Auth.

## Known limitation

A determined player can still write directly to `meta/ratings` through the Firestore SDK because online rated games require that write from an anonymous client. Closing that gap properly means moving online game recording to a trusted backend (a Cloudflare Worker or Cloud Function with a service account). The manager password and custom claim now reliably protect the **admin UI and physical game records**, which was the reported problem.

## When you change the password again

1. Change it in Firebase Authentication.
2. Disable/delete and recreate the manager user (or revoke refresh tokens) to end existing sessions.
3. Bump `MANAGER_EPOCH` in `firestore.rules`.
4. `firebase deploy --only firestore:rules`.
5. Sign in again on the site.

The `admin` claim itself does not need to be re-set when only the password changes.
