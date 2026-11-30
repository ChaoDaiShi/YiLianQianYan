use std::{fs, io::ErrorKind, path::Path};
use tauri::AppHandle;

// Store the display preference alongside the geometry belonging to this profile.
// No marker on a fresh profile keeps cards opt-in.
pub(super) fn set_enabled(placement_file: &Path, enabled: bool) -> Result<(), String> {
    let marker = placement_file.with_extension("enabled");
    if enabled {
        if !marker.try_exists().map_err(super::strerr)? {
            fs::create_dir_all(marker.parent().ok_or("桌面卡片档案目录不可用")?)
                .map_err(super::strerr)?;
            fs::write(marker, b"").map_err(super::strerr)?;
        }
    } else if let Err(error) = fs::remove_file(marker) {
        if error.kind() != ErrorKind::NotFound {
            return Err(error.to_string());
        }
    }
    Ok(())
}

pub(crate) async fn restore(app: &AppHandle) -> Result<(), String> {
    let scope = super::bridge::scope(app).await?;
    let file = super::file(app, &scope)?;
    if file
        .with_extension("enabled")
        .try_exists()
        .map_err(super::strerr)?
    {
        #[cfg(windows)]
        {
            // Explorer may still be creating its icon view just after sign-in.
            for _ in 0..30 {
                if !file
                    .with_extension("enabled")
                    .try_exists()
                    .map_err(super::strerr)?
                {
                    return Ok(());
                }
                if super::shell::parent(app).await?.is_some() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            }
        }
        super::set_open_restored(app).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_preference_is_opt_in_and_scoped_separately_from_layout() {
        let root = std::env::temp_dir().join(format!("yilian-desktop-pref-{}", std::process::id()));
        let first = root.join("a.json");
        let other = root.join("b.json");
        set_enabled(&first, false).unwrap();
        set_enabled(&first, true).unwrap();
        set_enabled(&first, true).unwrap();
        assert!(first.with_extension("enabled").is_file());
        assert!(!other.with_extension("enabled").exists());
        set_enabled(&first, false).unwrap();
        assert!(!first.with_extension("enabled").exists());
        assert!(!first.exists());
        fs::remove_dir(root).unwrap();
    }
}
