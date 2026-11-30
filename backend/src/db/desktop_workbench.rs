//! Append-only, per-profile desktop layout storage. Revision 0 is also the default layout.
use super::{
    migrations::{MigrationOwner, MigrationSpec},
    Database,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Serialize;

pub(crate) mod catalog;
pub(crate) mod model;
pub(crate) use model::{Kind, Layout};

#[derive(Debug)]
pub(crate) enum Error {
    Storage(String),
    Invalid(&'static str),
    Conflict,
    Scope,
    Missing,
    Version,
}
impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Self::Storage(error.to_string())
    }
}
impl From<serde_json::Error> for Error {
    fn from(error: serde_json::Error) -> Self {
        Self::Storage(error.to_string())
    }
}

#[derive(Serialize)]
pub(crate) struct Revision {
    pub revision: i64,
    pub created_at: i64,
    pub reason: String,
}
#[derive(Serialize)]
pub(crate) struct Version {
    #[serde(flatten)]
    pub info: Revision,
    pub layout: Layout,
}
#[derive(Serialize)]
pub(crate) struct TemplateInfo {
    pub id: String,
    pub name: String,
    pub created_at: i64,
}
#[derive(Serialize)]
pub(crate) struct Template {
    #[serde(flatten)]
    pub info: TemplateInfo,
    pub layout: Layout,
}

pub(crate) enum Write {
    Save(Layout),
    Restore(i64),
    Reset,
}

impl Database {
    pub(super) fn initialize_desktop_workbench(&self) -> rusqlite::Result<()> {
        self.apply_product_migration(&MigrationSpec::new(
            1150,
            "1150_desktop_workbench",
            MigrationOwner::V1TaskWorld,
            include_str!("desktop_workbench.sql"),
        ))?;
        self.apply_product_migration(&MigrationSpec::new(
            1151,
            "1151_desktop_workbench_versioned_layout",
            MigrationOwner::V1TaskWorld,
            include_str!("desktop_workbench_upgrade.sql"),
        ))
    }
}

pub(crate) fn scope(conn: &Connection) -> Result<String, Error> {
    Ok(conn.query_row(
        "SELECT scope FROM local_onboarding WHERE singleton=1",
        [],
        |r| r.get(0),
    )?)
}

fn revision_meta(row: &rusqlite::Row<'_>) -> rusqlite::Result<Revision> {
    Ok(Revision {
        revision: row.get(0)?,
        created_at: row.get(1)?,
        reason: row.get(2)?,
    })
}
fn template_meta(row: &rusqlite::Row<'_>) -> rusqlite::Result<TemplateInfo> {
    Ok(TemplateInfo {
        id: row.get(0)?,
        name: row.get(1)?,
        created_at: row.get(2)?,
    })
}

pub(crate) fn version(conn: &Connection, revision: Option<i64>) -> Result<Version, Error> {
    let sql=match revision {
        Some(_)=>"SELECT revision,created_at,reason,layout_json FROM desktop_layout_revisions WHERE revision=?1",
        None=>"SELECT revision,created_at,reason,layout_json FROM desktop_layout_revisions ORDER BY revision DESC LIMIT 1",
    };
    let mut statement = conn.prepare(sql)?;
    if let Some(n) = revision {
        statement.raw_bind_parameter(1, n)?;
    }
    let mut rows = statement.raw_query();
    let r = rows.next()?.ok_or(Error::Missing)?;
    let raw: String = r.get(3)?;
    // Old history remains byte-for-byte intact. Normalize its version only while reading.
    let mut value: serde_json::Value = serde_json::from_str(&raw)?;
    if value.get("version").is_none() || value.get("version").and_then(|v| v.as_u64()) == Some(0) {
        if let Some(object) = value.as_object_mut() {
            object.insert("version".into(), serde_json::json!(1));
        }
    }
    let layout: Layout = serde_json::from_value(value)?;
    layout.validate()?;
    Ok(Version {
        info: revision_meta(r)?,
        layout,
    })
}
pub(crate) fn history(conn: &Connection) -> Result<Vec<Revision>, Error> {
    let mut statement = conn.prepare(
        "SELECT revision,created_at,reason FROM desktop_layout_revisions ORDER BY revision DESC",
    )?;
    let rows = statement.query_map([], revision_meta)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Each write leaves the prior body retrievable. Restoring also creates a new revision,
/// including when a historical card's target no longer exists.
pub(crate) fn save(
    conn: &mut Connection,
    expected: i64,
    write: Write,
    pending: &[catalog::Choice],
) -> Result<Version, Error> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let current = version(&tx, None)?;
    if current.info.revision != expected {
        return Err(Error::Conflict);
    }
    let (layout, reason) = match write {
        Write::Save(layout) => {
            layout.validate()?;
            catalog::validate_new_refs(&tx, &current.layout, &layout, pending)?;
            (layout, "save".to_string())
        }
        Write::Restore(revision) => (
            version(&tx, Some(revision))?.layout,
            format!("restore:{revision}"),
        ),
        Write::Reset => (version(&tx, Some(0))?.layout, "reset".to_string()),
    };
    let revision = expected
        .checked_add(1)
        .ok_or(Error::Invalid("修订号已超限"))?;
    let created_at = chrono::Utc::now().timestamp_millis();
    tx.execute("INSERT INTO desktop_layout_revisions(revision,created_at,reason,layout_json) VALUES(?1,?2,?3,?4)",
        params![revision,created_at,&reason,serde_json::to_string(&layout)?])?;
    tx.commit()?;
    Ok(Version {
        info: Revision {
            revision,
            created_at,
            reason,
        },
        layout,
    })
}

pub(crate) fn templates(conn: &Connection) -> Result<Vec<TemplateInfo>, Error> {
    let mut statement = conn.prepare(
        "SELECT id,name,created_at FROM desktop_layout_templates ORDER BY created_at DESC,id",
    )?;
    let rows = statement.query_map([], template_meta)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
pub(crate) fn template(conn: &Connection, id: &str) -> Result<Template, Error> {
    let (info, raw): (TemplateInfo, String) = conn
        .query_row(
            "SELECT id,name,created_at,layout_json FROM desktop_layout_templates WHERE id=?1",
            [id],
            |r| Ok((template_meta(r)?, r.get(3)?)),
        )
        .optional()?
        .ok_or(Error::Missing)?;
    let layout: Layout = serde_json::from_str(&raw)?;
    layout.validate()?;
    Ok(Template { info, layout })
}
pub(crate) fn create_template(
    conn: &Connection,
    name: &str,
    layout: Layout,
) -> Result<Template, Error> {
    if !model::name_ok(name) {
        return Err(Error::Invalid("请输入有效的模板名称"));
    }
    layout.validate()?;
    let layout = layout.clear_bindings();
    let info = TemplateInfo {
        id: uuid::Uuid::new_v4().to_string(),
        name: name.trim().to_owned(),
        created_at: chrono::Utc::now().timestamp_millis(),
    };
    conn.execute(
        "INSERT INTO desktop_layout_templates(id,name,created_at,layout_json) VALUES(?1,?2,?3,?4)",
        params![
            &info.id,
            &info.name,
            info.created_at,
            serde_json::to_string(&layout)?
        ],
    )?;
    Ok(Template { info, layout })
}
