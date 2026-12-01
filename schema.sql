CREATE TABLE IF NOT EXISTS scores (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  score INTEGER NOT NULL,
  day INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  created INTEGER
);
CREATE INDEX IF NOT EXISTS idx_scores_score ON scores (score DESC);
