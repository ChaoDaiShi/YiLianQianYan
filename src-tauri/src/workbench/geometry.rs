use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, path::Path};

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Screen {
    pub id: String,
    pub label: String,
    pub scale: f64,
    pub area: Rect,
    pub primary: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// Size in device-independent pixels; anchors are fractions of the available
/// travel so a right-aligned board stays right-aligned after a DPI change.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub(super) struct Placement {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Default for Placement {
    fn default() -> Self {
        Self {
            x: 0.04,
            y: 0.10,
            width: 720.0,
            height: 480.0,
        }
    }
}

#[cfg(any(not(windows), test))]
impl Placement {
    pub fn capture(rect: Rect, screen: &Screen) -> Self {
        let area = screen.area;
        let fraction = |absolute: i32, origin: i32, room: u32| {
            (f64::from(absolute.saturating_sub(origin)) / f64::from(room.max(1))).clamp(0., 1.)
        };
        Self {
            x: fraction(rect.x, area.x, area.width.saturating_sub(rect.width)),
            y: fraction(rect.y, area.y, area.height.saturating_sub(rect.height)),
            width: f64::from(rect.width) / screen.scale,
            height: f64::from(rect.height) / screen.scale,
        }
    }
    pub fn project(self, screen: &Screen) -> Rect {
        let area = screen.area;
        let width = ((self.width * screen.scale).round() as u32).clamp(1, area.width.max(1));
        let height = ((self.height * screen.scale).round() as u32).clamp(1, area.height.max(1));
        Rect {
            x: area.x.saturating_add(
                (f64::from(area.width.saturating_sub(width)) * self.x.clamp(0., 1.)).round() as i32,
            ),
            y: area.y.saturating_add(
                (f64::from(area.height.saturating_sub(height)) * self.y.clamp(0., 1.)).round()
                    as i32,
            ),
            width,
            height,
        }
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Saved {
    pub preferred: Option<String>,
    pub placements: BTreeMap<String, Placement>,
}

impl Saved {
    pub fn target<'a>(&self, screens: &'a [Screen]) -> Option<&'a Screen> {
        screens
            .iter()
            .find(|s| Some(&s.id) == self.preferred.as_ref())
            .or_else(|| screens.iter().find(|s| s.primary))
            .or_else(|| screens.first())
    }
    pub fn load(path: &Path) -> Result<Self, String> {
        match fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e.to_string()),
        }
    }
    pub fn save(&self, path: &Path) -> Result<(), String> {
        let temp = path.with_extension(format!("{}.pending", std::process::id()));
        fs::create_dir_all(path.parent().ok_or("工作台位置目录不可用")?)
            .map_err(|e| e.to_string())?;
        fs::write(&temp, serde_json::to_vec(self).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        fs::rename(temp, path).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn screen(id: &str, x: i32, w: u32, scale: f64) -> Screen {
        Screen {
            id: id.into(),
            label: id.into(),
            primary: x == 0,
            scale,
            area: Rect {
                x,
                y: 30,
                width: w,
                height: 1000,
            },
        }
    }
    #[test]
    fn logical_size_and_right_edge_survive_dpi_change() {
        let original = screen("side", -1600, 1600, 1.);
        let rect = Rect {
            x: -480,
            y: 30,
            width: 480,
            height: 320,
        };
        let place = Placement::capture(rect, &original);
        assert_eq!(place.project(&original), rect);
        let moved = place.project(&screen("side", 1920, 2560, 1.5));
        assert_eq!(
            moved,
            Rect {
                x: 3760,
                y: 30,
                width: 720,
                height: 480
            }
        );
    }
    #[test]
    fn removing_screen_does_not_change_its_preference_or_saved_placement() {
        let primary = screen("main", 0, 900, 1.);
        let side = screen("side", 900, 1600, 1.5);
        let saved = Saved {
            preferred: Some("side".into()),
            ..Default::default()
        };
        assert_eq!(saved.target(std::slice::from_ref(&primary)), Some(&primary));
        assert_eq!(saved.target(&[primary.clone(), side.clone()]), Some(&side));
        let small = screen("tiny", 0, 240, 1.);
        assert_eq!(Placement::default().project(&small).width, 240);
    }

    #[test]
    fn reopened_profile_restores_original_side_screen_after_fallback_was_moved() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let file = std::env::temp_dir().join(format!(
            "yilian-workbench-{}-{stamp}.json",
            std::process::id()
        ));
        let primary = screen("main", 0, 1920, 1.);
        let side = screen("side", -1600, 1600, 1.5);
        let both = [primary.clone(), side.clone()];
        let moved = Rect {
            x: -850,
            y: 100,
            width: 720,
            height: 480,
        };
        let fallback = Rect {
            x: 20,
            y: 50,
            width: 500,
            height: 350,
        };
        let mut saved = Saved::load(&file).unwrap();
        super::super::remember(&mut saved, &file, &both, moved).unwrap();
        assert_eq!(saved.preferred.as_deref(), Some("side"));
        super::super::remember(&mut saved, &file, std::slice::from_ref(&primary), fallback)
            .unwrap();
        let reopened = Saved::load(&file).unwrap();
        assert_eq!(reopened.preferred.as_deref(), Some("side"));
        assert_eq!(reopened.placements["main"].project(&primary), fallback);
        assert_eq!(
            reopened.placements["side"].project(reopened.target(&both).unwrap()),
            moved
        );
        std::fs::remove_file(file).unwrap();
    }
}
