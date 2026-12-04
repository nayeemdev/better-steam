CREATE INDEX games_missing_platforms ON games(rank) WHERE listed = 1 AND platforms IS NULL;
