# Slime Squash on Cloudflare Pages (with leaderboard)

Run these from inside this folder:

1. Create the database, then copy the printed database_id into wrangler.toml:
   npx wrangler d1 create slime-squash
2. Create the table:
   npx wrangler d1 execute slime-squash --remote --file=schema.sql
3. Deploy:
   npx wrangler pages deploy public --project-name slime-squash

Layout: public/index.html is the game, functions/api/leaderboard.js is the API.
