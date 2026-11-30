use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension};
use serde::Serialize;

use super::{Error, Kind, Layout};

pub(crate) const COVER_MAX_BYTES: i64 = 2 * 1024 * 1024;
const FILES: &str =
    "mime_type IN ('image/png','image/jpeg','image/webp') AND size BETWEEN 1 AND 2097152";
const CHATS: &str =
    "NOT EXISTS(SELECT 1 FROM conversation_lanes WHERE conversation_id=conversations.id)";

#[derive(Clone, Serialize)]
pub(crate) struct Choice {
    pub id: String,
    pub title: String,
    pub status: String,
}
#[derive(Serialize)]
pub(crate) struct Catalog {
    pub workspaces: Vec<Choice>,
    pub conversations: Vec<Choice>,
    pub approvals: Vec<Choice>,
    pub settled_approvals: Vec<Choice>,
    pub covers: Vec<Choice>,
}

// Read compact summaries only. Recent choices and every referenced ID are covered
// by the same eligibility filter, including references outside the first 200.
fn choices(
    conn: &Connection,
    table: &str,
    title: &str,
    status: &str,
    eligible: &str,
    pinned: &[&str],
) -> Result<Vec<Choice>, Error> {
    let sql=format!("WITH selected(id) AS (
        SELECT id FROM (SELECT id FROM {table} WHERE {eligible} ORDER BY updated_at DESC,id LIMIT 200)
        UNION SELECT value FROM json_each(?1))
        SELECT {table}.id, {title}, {status} FROM selected JOIN {table} ON {table}.id=selected.id
        WHERE {eligible} ORDER BY updated_at DESC,{table}.id");
    let mut statement = conn.prepare(&sql)?;
    let rows = statement.query_map([serde_json::to_string(pinned)?], |r| {
        Ok(Choice {
            id: r.get(0)?,
            title: r.get(1)?,
            status: r.get(2)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub(crate) fn collect(
    conn: &Connection,
    layout: &Layout,
    approvals: Vec<Choice>,
) -> Result<Catalog, Error> {
    let mut workspaces = Vec::new();
    let mut conversations = Vec::new();
    let mut covers = Vec::new();
    for page in &layout.pages {
        covers.extend(page.cover_id.as_deref());
        for card in &page.cards {
            covers.extend(card.cover_id.as_deref());
            match card.kind {
                Kind::Workspace => workspaces.extend(card.resource_id.as_deref()),
                Kind::Conversation => conversations.extend(card.resource_id.as_deref()),
                _ => {}
            }
        }
    }
    Ok(Catalog {
        workspaces: choices(
            conn,
            "workspaces",
            "name",
            "status",
            "status!='deleted'",
            &workspaces,
        )?,
        conversations: choices(
            conn,
            "conversations",
            "title",
            "run_status",
            CHATS,
            &conversations,
        )?,
        covers: choices(conn, "resources", "name", "'available'", FILES, &covers)?,
        approvals,
        settled_approvals: Vec::new(),
    })
}

pub(crate) fn exists(
    conn: &Connection,
    kind: Kind,
    id: &str,
    pending: &[Choice],
) -> Result<bool, Error> {
    let sql = match kind {
        Kind::Workspace => "SELECT 1 FROM workspaces WHERE id=?1 AND status!='deleted'".to_owned(),
        Kind::Conversation => format!("SELECT 1 FROM conversations WHERE id=?1 AND {CHATS}"),
        Kind::Approval => return Ok(pending.iter().any(|v| v.id == id)),
        Kind::Clock | Kind::Application | Kind::Game => return Ok(false),
    };
    Ok(conn.query_row(&sql, [id], |_| Ok(())).optional()?.is_some())
}
pub(crate) fn finished_approval(conn: &Connection, id: &str) -> Result<Option<Choice>, Error> {
    Ok(conn.query_row("SELECT name,approval_status FROM conversation_execution_records WHERE approval_id=?1 AND approval_status IN ('approved','rejected','cancelled','expired') ORDER BY sequence DESC LIMIT 1",[id],
        |r|Ok(Choice{id:id.to_owned(),title:r.get(0)?,status:r.get(1)?})).optional()?)
}

pub(crate) fn cover_mime(conn: &Connection, id: &str) -> Result<Option<String>, Error> {
    let sql = format!("SELECT mime_type FROM resources WHERE id=?1 AND {FILES}");
    Ok(conn.query_row(&sql, [id], |r| r.get(0)).optional()?)
}

pub(super) fn validate_new_refs(
    conn: &Connection,
    old: &Layout,
    new: &Layout,
    pending: &[Choice],
) -> Result<(), Error> {
    let previous: HashSet<_> = old
        .pages
        .iter()
        .flat_map(|p| p.cards.iter())
        .filter_map(|c| {
            c.resource_id
                .as_deref()
                .map(|id| (c.id.as_str(), c.kind, id))
        })
        .collect();
    for page in &new.pages {
        if let Some(cover) = page.cover_id.as_deref() {
            let unchanged = old
                .pages
                .iter()
                .any(|p| p.id == page.id && p.cover_id.as_deref() == Some(cover));
            if !unchanged && cover_mime(conn, cover)?.is_none() {
                return Err(Error::Invalid("当前档案中没有可用的封面图片"));
            }
        }
        for card in &page.cards {
            if let Some(cover) = card.cover_id.as_deref() {
                let unchanged =
                    old.pages.iter().flat_map(|page| &page.cards).any(|prior| {
                        prior.id == card.id && prior.cover_id.as_deref() == Some(cover)
                    });
                if !unchanged && cover_mime(conn, cover)?.is_none() {
                    return Err(Error::Invalid("当前档案中没有可用的封面图片"));
                }
            }
            if let Some(id) = card.resource_id.as_deref() {
                if matches!(card.kind, Kind::Application | Kind::Game) {
                    // Windows resolves these local shortcut IDs at launch, outside the database.
                    let bytes = id.as_bytes();
                    if bytes.len() != 18
                        || !matches!(bytes[0], b'0'..=b'3')
                        || bytes[1] != b'-'
                        || !bytes[2..].iter().all(u8::is_ascii_hexdigit)
                    {
                        return Err(Error::Invalid("快捷方式标识无效"));
                    }
                    continue;
                }
                if !previous.contains(&(card.id.as_str(), card.kind, id))
                    && !exists(conn, card.kind, id, pending)?
                {
                    return Err(Error::Invalid("卡片绑定的资源已不可用，请重新选择"));
                }
            }
        }
    }
    Ok(())
}
