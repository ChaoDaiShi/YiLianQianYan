-- Revisions are append-only. Upgrades and restores append instead of replacing a snapshot.
CREATE TABLE desktop_layout_revisions (
    revision INTEGER PRIMARY KEY CHECK (revision >= 0),
    created_at INTEGER NOT NULL,
    reason TEXT NOT NULL,
    layout_json TEXT NOT NULL
);
INSERT INTO desktop_layout_revisions(revision,created_at,reason,layout_json)
VALUES(0,unixepoch()*1000,'initial',
'{"version":1,"pages":[{"id":"daily","name":"日常","groups":[],"cards":[{"id":"clock","kind":"clock","x":0,"y":0,"w":2,"h":2},{"id":"pending","kind":"approval","x":2,"y":0,"w":4,"h":2}]}]}');

CREATE TABLE desktop_layout_templates (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    layout_json TEXT NOT NULL
);
