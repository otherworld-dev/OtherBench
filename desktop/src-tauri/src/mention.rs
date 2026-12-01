//! A path clicked in a chat message (web/src/viewer/ViewerContext.tsx). A
//! message's text can come from anywhere, so only a file of a type that can't
//! run anything is opened in its default app; any other file is selected in
//! Explorer, never opened. A path that isn't there yet opens the nearest
//! folder that is, so the file can be saved there. With `reveal` (Ctrl+click)
//! even a safe file is only selected in Explorer.

use std::path::{Path, PathBuf};

/// Types whose default app only shows them. No scripts (`.js`, `.py`, `.ps1` and the like run when opened on
/// Windows), no shortcuts, no HTML or SVG (a browser runs their script), no macro-enabled Office files.
const SAFE_TO_OPEN: &[&str] = &[
    "txt", "md", "markdown", "log", "json", "jsonl", "csv", "tsv", "yaml", "yml", "toml", "ini", "cfg", "conf",
    "pdf", "png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff",
    "docx", "xlsx", "pptx", "odt", "ods", "odp",
    "mp3", "wav", "flac", "mp4", "webm", "mkv",
    "stl", "3mf", "step", "stp", "gcode",
];

#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    /// In its default app.
    Open(PathBuf),
    /// Selected in Explorer.
    Reveal(PathBuf),
    /// A folder that is there.
    Folder(PathBuf),
    /// The nearest folder that is there, for a path that isn't.
    Nearest(PathBuf),
}

pub fn safe_to_open(path: &Path) -> bool {
    path.extension().map(|e| e.to_string_lossy().to_lowercase()).is_some_and(|e| SAFE_TO_OPEN.contains(&e.as_str()))
}

/// What a click on `path` does. Refuses anything that isn't a plain full path on this machine: a share or a device
/// path makes Windows connect to that server, and a `:` past the drive names an alternate data stream.
pub fn action(path: &str, reveal: bool) -> Result<Action, String> {
    let given = Path::new(path);
    let after_drive = path.get(2..).unwrap_or("");
    if !given.is_absolute() || path.contains('?') || path.starts_with(r"\\") || path.starts_with("//") || after_drive.contains(':') {
        return Err("That isn't a file on this computer.".into());
    }
    match std::fs::canonicalize(given) {
        Ok(real) => {
            let real = crate::folder::plain(real);
            if real.to_string_lossy().starts_with(r"\\") {
                return Err("That isn't a file on this computer.".into());
            }
            if real.is_dir() {
                return Ok(Action::Folder(real));
            }
            // Both names must be safe: a link named `.txt` may point at a program.
            if !reveal && safe_to_open(given) && safe_to_open(&real) {
                Ok(Action::Open(real))
            } else {
                Ok(Action::Reveal(real))
            }
        }
        Err(_) => {
            let folder = given.ancestors().skip(1).find(|a| a.is_dir()).ok_or("Nothing of that path is on this computer.")?;
            Ok(Action::Nearest(folder.to_path_buf()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> PathBuf {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("otherbench-mention-test-{}-{stamp}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        crate::folder::plain(std::fs::canonicalize(dir).unwrap())
    }

    #[test]
    fn opens_a_safe_file_and_only_shows_anything_else() {
        let dir = temp();
        for name in ["notes.txt", "Report.PDF", "plan.docx"] {
            let file = dir.join(name);
            std::fs::write(&file, b"x").unwrap();
            assert_eq!(action(file.to_str().unwrap(), false).unwrap(), Action::Open(file.clone()), "{name}");
            assert_eq!(action(file.to_str().unwrap(), true).unwrap(), Action::Reveal(file), "{name} with Ctrl");
        }
        for name in ["setup.exe", "run.bat", "x.ps1", "go.js", "a.py", "page.html", "pic.svg", "m.docm", "s.lnk", "noext"] {
            let file = dir.join(name);
            std::fs::write(&file, b"x").unwrap();
            assert_eq!(action(file.to_str().unwrap(), false).unwrap(), Action::Reveal(file), "{name}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn opens_the_nearest_folder_for_a_path_not_there_yet() {
        let dir = temp();
        let missing = dir.join("glados-viewer.txt");
        assert_eq!(action(missing.to_str().unwrap(), false).unwrap(), Action::Nearest(dir.clone()));
        let deeper = dir.join("a").join("b").join("c.txt");
        assert_eq!(action(deeper.to_str().unwrap(), true).unwrap(), Action::Nearest(dir.clone()));
        assert_eq!(action(dir.to_str().unwrap(), false).unwrap(), Action::Folder(dir.clone()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn refuses_shares_devices_streams_and_relative_paths() {
        for path in [r"\\evil.example\share\a.txt", "//evil.example/share/a.txt", r"\\?\UNC\evil.example\share\a.txt", r"\??\C:\a.txt", "notes.txt"] {
            assert!(action(path, false).is_err(), "{path}");
        }
        #[cfg(windows)]
        assert!(action(r"C:\Windows\win.ini:evil.exe", false).is_err());
    }
}
