ALTER TABLE games ADD COLUMN platforms INTEGER;

-- Puts every detailed game at the front of the refresh queue in rank order, so platforms fill in within days instead of a week.
UPDATE games SET details_synced_at = strftime('%Y-%m-%dT%H:%M:%fZ', '2000-01-01', '+' || rank || ' seconds')
WHERE listed = 1 AND details_synced_at IS NOT NULL;
