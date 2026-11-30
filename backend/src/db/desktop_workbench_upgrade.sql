-- The unversioned single-layout representation contains the same pages and bindings.
-- Keep that raw revision for recovery and append the explicit v1 representation.
INSERT INTO desktop_layout_revisions(revision, created_at, reason, layout_json)
SELECT revision + 1, unixepoch() * 1000, 'upgrade:1', json_set(layout_json, '$.version', 1)
FROM (SELECT revision, layout_json FROM desktop_layout_revisions ORDER BY revision DESC LIMIT 1)
WHERE json_valid(layout_json)
  AND json_type(layout_json, '$.pages') = 'array'
  AND COALESCE(json_extract(layout_json, '$.version'), 0) = 0;
