# Slime Squash (Cloudflare Worker + D1)

Build command: (leave blank)
Deploy command: npx wrangler deploy

## Setup / updating

1. Put your real D1 database ID in `wrangler.toml` (already set if you're updating).
2. Open the D1 database's **Console** tab and run the whole of `schema.sql`.
   It is safe to run again on an existing database: it only adds the new
   `users`, `sessions` and `saves` tables and keeps your leaderboard.
3. Deploy (push to GitHub, or `npx wrangler deploy`).

## Accounts

- Players sign up with a username + password and log in on any device.
- Their game is saved to the cloud (D1) every ~10 seconds, after each run, and when they leave the tab.
- Guests can still play; progress is saved on that device only until they sign up.
- Existing players keep their leaderboard entry: signing up on the device they already played on claims it.
- Passwords are hashed with PBKDF2-SHA256 (100k iterations, per-user salt). Sessions are random tokens in an
  HttpOnly cookie, stored hashed in D1 (90 days). 8 wrong passwords locks that account for 5 minutes.
- If two devices diverge, the game asks which save to keep rather than silently overwriting.

## Local testing

    npx wrangler d1 execute slime-squash --local --file=schema.sql
    npx wrangler dev --local
