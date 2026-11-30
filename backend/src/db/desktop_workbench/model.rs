use super::Error;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Kind {
    Workspace,
    Conversation,
    Approval,
    Clock,
    Application,
    Game,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Card {
    pub id: String,
    pub kind: Kind,
    pub resource_id: Option<String>,
    pub group_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_id: Option<String>,
    pub x: u16,
    pub y: u16,
    pub w: u16,
    pub h: u16,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Group {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Density {
    #[default]
    Comfortable,
    Compact,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Page {
    pub id: String,
    pub name: String,
    pub monitor_id: Option<String>,
    pub cover_id: Option<String>,
    #[serde(default)]
    pub density: Option<Density>,
    pub groups: Vec<Group>,
    pub cards: Vec<Card>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Layout {
    pub version: u32,
    pub pages: Vec<Page>,
}

fn id_ok(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
}
pub(super) fn name_ok(s: &str) -> bool {
    !s.trim().is_empty() && s.chars().count() <= 100 && !s.chars().any(char::is_control)
}

impl Layout {
    pub fn validate(&self) -> Result<(), Error> {
        if self.version != 1 {
            return Err(Error::Version);
        }
        if self.pages.is_empty() {
            return Err(Error::Invalid("布局需要至少一个桌面页"));
        }
        let mut pages = HashSet::new();
        let mut groups = HashSet::new();
        let mut cards = HashSet::new();
        for page in &self.pages {
            if !id_ok(&page.id)
                || !pages.insert(&page.id)
                || !name_ok(&page.name)
                || page.monitor_id.as_deref().is_some_and(|s| !id_ok(s))
                || page.cover_id.as_deref().is_some_and(|s| !id_ok(s))
                || page.groups.len() > 64
                || page.cards.len() > 256
            {
                return Err(Error::Invalid("桌面页、标识或名称无效"));
            }
            let mut local_groups = HashSet::new();
            for group in &page.groups {
                if !id_ok(&group.id) || !groups.insert(&group.id) || !name_ok(&group.name) {
                    return Err(Error::Invalid("分组标识重复、名称或标识无效"));
                }
                local_groups.insert(group.id.as_str());
            }
            let mut cells = HashSet::new();
            for card in &page.cards {
                if !id_ok(&card.id)
                    || !cards.insert(&card.id)
                    || card
                        .group_id
                        .as_deref()
                        .is_some_and(|g| !local_groups.contains(g))
                    || card.resource_id.as_deref().is_some_and(|id| !id_ok(id))
                    || (card.kind == Kind::Clock && card.resource_id.is_some())
                    || card
                        .cover_id
                        .as_deref()
                        .is_some_and(|id| card.kind != Kind::Game || !id_ok(id))
                {
                    return Err(Error::Invalid("卡片标识、分组或资源引用无效"));
                }
                let right = u32::from(card.x) + u32::from(card.w);
                let bottom = u32::from(card.y) + u32::from(card.h);
                if !(1..=6).contains(&card.w) || card.h == 0 || right > 48 || bottom > 256 {
                    return Err(Error::Invalid("卡片超出可用网格"));
                }
                for y in card.y..bottom as u16 {
                    for x in card.x..right as u16 {
                        if !cells.insert((card.group_id.as_deref(), x, y)) {
                            return Err(Error::Invalid("卡片位置已被占用"));
                        }
                    }
                }
            }
        }
        Ok(())
    }

    pub fn clear_bindings(mut self) -> Self {
        for page in &mut self.pages {
            page.cover_id = None;
            page.monitor_id = None;
            for card in &mut page.cards {
                card.resource_id = None;
                card.cover_id = None;
            }
        }
        self
    }
}
