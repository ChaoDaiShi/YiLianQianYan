use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
use serde::Serialize;
use std::{
    fs,
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
};
use tauri::Webview;
use windows::{
    core::{w, Interface, GUID, PCWSTR},
    Win32::{
        Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, SelectObject, BITMAPINFO,
            BITMAPINFOHEADER, DIB_RGB_COLORS,
        },
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile,
            CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, STGM_READ,
        },
        UI::{
            Shell::{
                ExtractIconExW, FOLDERID_CommonPrograms, FOLDERID_Desktop, FOLDERID_Programs,
                FOLDERID_PublicDesktop, IShellLinkW, SHGetFileInfoW, SHGetKnownFolderPath,
                ShellExecuteW, ShellLink, KF_FLAG_DEFAULT, SHFILEINFOW, SHGFI_ICON,
                SHGFI_LARGEICON, SLGP_RAWPATH,
            },
            WindowsAndMessaging::{DestroyIcon, DrawIconEx, DI_NORMAL, HICON, SW_SHOWNORMAL},
        },
    },
};

#[derive(Serialize)]
pub(crate) struct Shortcut {
    id: String,
    title: String,
    status: &'static str,
}

fn known_folder(id: &GUID) -> Option<PathBuf> {
    unsafe {
        let location = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
        let path = location.to_string().ok().map(PathBuf::from);
        CoTaskMemFree(Some(location.0.cast()));
        path
    }
}

fn shortcut_id(source: u8, relative: &Path) -> String {
    // Stable across localized or redirected known-folder roots.
    let hash = relative
        .as_os_str()
        .encode_wide()
        .fold(0xcbf29ce484222325u64, |hash, unit| {
            (hash ^ u64::from(unit)).wrapping_mul(0x100000001b3)
        });
    format!("{source}-{hash:016x}")
}

fn collect(
    root: &Path,
    folder: &Path,
    source: u8,
    label: &'static str,
    depth: usize,
    out: &mut Vec<(Shortcut, PathBuf)>,
) {
    let Ok(entries) = fs::read_dir(folder) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if file_type.is_dir() && depth > 0 {
            collect(root, &path, source, label, depth - 1, out);
        } else if file_type.is_file()
            && path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("lnk") || ext.eq_ignore_ascii_case("url")
                })
        {
            let relative = path.strip_prefix(root).expect("entry within known folder");
            let title = path
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            out.push((
                Shortcut {
                    id: shortcut_id(source, relative),
                    title,
                    status: label,
                },
                path,
            ));
        }
    }
}

fn catalog() -> Vec<(Shortcut, PathBuf)> {
    let mut entries = Vec::new();
    if let Some(fixture) = crate::browser::fixture_root() {
        let root = fixture.join("shortcuts");
        collect(&root, &root, 0, "桌面", 0, &mut entries);
        return entries;
    }
    for (index, folder, label, depth) in [
        (0, FOLDERID_Desktop, "桌面", 0),
        (1, FOLDERID_PublicDesktop, "公共桌面", 0),
        (2, FOLDERID_Programs, "开始菜单", 8),
        (3, FOLDERID_CommonPrograms, "公共开始菜单", 8),
    ] {
        if let Some(root) = known_folder(&folder) {
            collect(&root, &root, index, label, depth, &mut entries);
        }
    }
    entries.sort_by(|a, b| {
        a.0.title
            .to_lowercase()
            .cmp(&b.0.title.to_lowercase())
            .then(a.0.id.cmp(&b.0.id))
    });
    entries
}

fn target(id: &str) -> Result<PathBuf, String> {
    catalog()
        .into_iter()
        .find(|(shortcut, _)| shortcut.id == id)
        .map(|(_, path)| path)
        .ok_or_else(|| "快捷方式已移动或删除，请在编辑布局中重新选择".into())
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

struct Apartment;
impl Apartment {
    fn open() -> Result<Self, String> {
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED)
                .ok()
                .map_err(super::strerr)?;
        }
        Ok(Self)
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}

unsafe fn linked_icon(path: PCWSTR) -> Option<HICON> {
    let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
    link.cast::<IPersistFile>()
        .ok()?
        .Load(path, STGM_READ)
        .ok()?;
    let mut location = [0u16; 1024];
    let mut index = 0;
    if link.GetIconLocation(&mut location, &mut index).is_err() || location[0] == 0 {
        index = 0;
        link.GetPath(&mut location, std::ptr::null_mut(), SLGP_RAWPATH.0 as u32)
            .ok()?;
    }
    let mut icon = HICON::default();
    (ExtractIconExW(PCWSTR(location.as_ptr()), index, Some(&mut icon), None, 1) == 1
        && !icon.is_invalid())
    .then_some(icon)
}

fn icon_png(path: &Path) -> Result<Vec<u8>, String> {
    let _com = Apartment::open()?;
    let path = wide(path);
    let mut info = SHFILEINFOW::default();
    unsafe {
        let result = SHGetFileInfoW(
            PCWSTR(path.as_ptr()),
            Default::default(),
            Some(&mut info),
            size_of::<SHFILEINFOW>() as u32,
            SHGFI_ICON | SHGFI_LARGEICON,
        );
        let icon = if result == 0 || info.hIcon.is_invalid() {
            linked_icon(PCWSTR(path.as_ptr())).ok_or("快捷方式图标不可用")?
        } else {
            info.hIcon
        };
        let pixels = render_icon(icon);
        let _ = DestroyIcon(icon);
        let mut png = Vec::new();
        PngEncoder::new(&mut png)
            .write_image(
                &pixels?,
                ICON_SIZE as u32,
                ICON_SIZE as u32,
                ExtendedColorType::Rgba8,
            )
            .map_err(super::strerr)?;
        Ok(png)
    }
}

const ICON_SIZE: i32 = 48;
unsafe fn render_icon(icon: HICON) -> Result<Vec<u8>, String> {
    let descriptor = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: ICON_SIZE,
            biHeight: -ICON_SIZE,
            biPlanes: 1,
            biBitCount: 32,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits = std::ptr::null_mut();
    let bitmap = CreateDIBSection(None, &descriptor, DIB_RGB_COLORS, &mut bits, None, 0)
        .map_err(super::strerr)?;
    let dc = CreateCompatibleDC(None);
    if dc.is_invalid() {
        let _ = DeleteObject(bitmap.into());
        return Err("无法绘制快捷方式图标".into());
    }
    let old = SelectObject(dc, bitmap.into());
    let result = DrawIconEx(dc, 0, 0, icon, ICON_SIZE, ICON_SIZE, 0, None, DI_NORMAL).map(|()| {
        let mut rgba =
            std::slice::from_raw_parts(bits.cast::<u8>(), (ICON_SIZE * ICON_SIZE * 4) as usize)
                .to_vec();
        let has_alpha = rgba.chunks_exact(4).any(|p| p[3] != 0);
        for pixel in rgba.chunks_exact_mut(4) {
            pixel.swap(0, 2);
            if !has_alpha && pixel[..3] != [0, 0, 0] {
                pixel[3] = 255;
            }
        }
        rgba
    });
    SelectObject(dc, old);
    let _ = DeleteDC(dc);
    let _ = DeleteObject(bitmap.into());
    result.map_err(super::strerr)
}

fn widget(view: &Webview) -> Result<(), String> {
    if view.label() != super::LABEL {
        return Err("快捷方式仅供桌面卡片使用".into());
    }
    super::trusted(view)
}

#[tauri::command]
pub(crate) async fn desktop_shortcuts(view: Webview) -> Result<Vec<Shortcut>, String> {
    widget(&view)?;
    tauri::async_runtime::spawn_blocking(|| {
        catalog()
            .into_iter()
            .map(|(shortcut, _)| shortcut)
            .collect()
    })
    .await
    .map_err(super::strerr)
}

#[tauri::command]
pub(crate) async fn desktop_shortcut_icon(
    view: Webview,
    id: String,
) -> Result<tauri::ipc::Response, String> {
    widget(&view)?;
    let png = tauri::async_runtime::spawn_blocking(move || icon_png(&target(&id)?))
        .await
        .map_err(super::strerr)??;
    Ok(tauri::ipc::Response::new(png))
}

#[tauri::command]
pub(crate) async fn desktop_shortcut_open(
    view: Webview,
    app: tauri::AppHandle,
    scope: String,
    id: String,
) -> Result<(), String> {
    widget(&view)?;
    if super::bridge::scope(&app).await? != scope {
        return Err("当前档案已切换，请重新打开桌面".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _com = Apartment::open()?;
        let path = wide(&target(&id)?);
        let result = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                PCWSTR(path.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if result.0 as isize > 32 {
            Ok(())
        } else {
            Err("Windows 无法打开这个快捷方式，请检查原应用是否仍已安装".into())
        }
    })
    .await
    .map_err(super::strerr)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shortcut_catalog_keeps_only_links_and_separates_source_roots() {
        let folder = std::env::temp_dir().join(format!("yilian-links-{}", std::process::id()));
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("游戏.url"), b"[InternetShortcut]").unwrap();
        fs::write(folder.join("工具.lnk"), b"fixture").unwrap();
        fs::write(folder.join("其它.exe"), b"fixture").unwrap();
        let mut entries = Vec::new();
        collect(&folder, &folder, 0, "桌面", 0, &mut entries);
        assert_eq!(entries.len(), 2);
        assert_ne!(
            shortcut_id(0, Path::new("工具.lnk")),
            shortcut_id(1, Path::new("工具.lnk"))
        );
        fs::remove_file(folder.join("其它.exe")).unwrap();
        fs::remove_file(folder.join("游戏.url")).unwrap();
        fs::remove_file(folder.join("工具.lnk")).unwrap();
        fs::remove_dir(folder).unwrap();
    }
}
