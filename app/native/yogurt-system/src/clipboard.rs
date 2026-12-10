//! Dictated text is a normal local-history entry. Keep old formats for rollback and optional restoration.
use crate::win::{dictation_target, DictationTarget};
use std::io::{self, BufRead, Write};
use std::thread::sleep;
use std::time::Duration;
use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{GetLastError, SetLastError, ERROR_SUCCESS, HANDLE, HGLOBAL, HWND},
        Graphics::Gdi::{CopyEnhMetaFileW, HENHMETAFILE},
        System::{
            Com::{STGMEDIUM, STGMEDIUM_0, TYMED_ENHMF, TYMED_GDI, TYMED_HGLOBAL, TYMED_MFPICT},
            DataExchange::*,
            Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
            Ole::{OleDuplicateData, ReleaseStgMedium, CLIPBOARD_FORMAT, CF_UNICODETEXT},
        },
        UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, HWND_MESSAGE, WINDOW_STYLE},
    },
};

struct Owner(HWND);
impl Drop for Owner {
    fn drop(&mut self) { unsafe { let _ = DestroyWindow(self.0); } }
}

struct Lock;
impl Lock {
    unsafe fn acquire(window: HWND) -> Option<Self> {
        for _ in 0..100 {
            if OpenClipboard(window).is_ok() { return Some(Self); }
            sleep(Duration::from_millis(10));
        }
        None
    }
}
impl Drop for Lock {
    fn drop(&mut self) { unsafe { let _ = CloseClipboard(); } }
}

struct Item { format: u32, handle: HANDLE }
impl Drop for Item {
    fn drop(&mut self) {
        if self.handle.is_invalid() { return; }
        let medium = match self.format {
            2 | 9 => TYMED_GDI, 3 => TYMED_MFPICT, 14 => TYMED_ENHMF, _ => TYMED_HGLOBAL,
        };
        unsafe {
            ReleaseStgMedium(&mut STGMEDIUM { tymed: medium.0 as u32,
                u: STGMEDIUM_0 { hGlobal: HGLOBAL(self.handle.0) }, ..Default::default() });
        }
    }
}
impl Item {
    unsafe fn bytes(format: u32, data: &[u8]) -> Option<Self> {
        let memory = GlobalAlloc(GMEM_MOVEABLE, data.len()).ok()?;
        let item = Self { format, handle: HANDLE(memory.0) };
        let dst = GlobalLock(memory).cast::<u8>();
        if dst.is_null() { return None; }
        std::ptr::copy_nonoverlapping(data.as_ptr(), dst, data.len());
        let _ = GlobalUnlock(memory);
        Some(item)
    }
    unsafe fn publish(&mut self) -> bool {
        if SetClipboardData(self.format, self.handle).is_err() { return false; }
        self.handle = HANDLE::default(); // the system owns the handle now
        true
    }
}

unsafe fn snapshot() -> Option<Vec<Item>> {
    let mut saved = Vec::new();
    let mut format = 0;
    loop {
        SetLastError(ERROR_SUCCESS);
        format = EnumClipboardFormats(format);
        if format == 0 { return (GetLastError() == ERROR_SUCCESS).then_some(saved); }
        // Owner-display, display proxies and private GDI handles cannot be restored independently.
        if (0x80..=0x8e).contains(&format) || (0x0200..=0x03ff).contains(&format) { return None; }
        let original = GetClipboardData(format).ok()?;
        let handle = if format == 14 {
            HANDLE(CopyEnhMetaFileW(HENHMETAFILE(original.0), PCWSTR::null()).0)
        } else {
            OleDuplicateData(original, CLIPBOARD_FORMAT(format as u16), GMEM_MOVEABLE)
        };
        if handle.is_invalid() { return None; }
        saved.push(Item { format, handle });
    }
}

unsafe fn dictation_text(utf16: &[u8]) -> Option<Vec<Item>> {
    let mut items = Vec::new();
    for (name, value) in [(w!("CanIncludeInClipboardHistory"), 1u32), (w!("CanUploadToCloudClipboard"), 0u32)] {
        let format = RegisterClipboardFormatW(name);
        if format == 0 { return None; }
        items.push(Item::bytes(format, &value.to_le_bytes())?);
    }
    items.push(Item::bytes(CF_UNICODETEXT.0 as u32, utf16)?);
    Some(items)
}

pub fn owns(sequence: u32) -> bool { unsafe { GetClipboardSequenceNumber() == sequence } }

pub enum Transfer { Pasted = 0, Failed = 1, Copied = 2, Protected = 3 }

unsafe fn roll_back(window: HWND, sequence: u32, saved: Option<Vec<Item>>, keep_text: Option<&[u8]>) {
    let Some(_lock) = Lock::acquire(window) else { return };
    if !owns(sequence) || EmptyClipboard().is_err() { return; }
    let mut restored = true;
    for mut item in saved.into_iter().flatten() { restored = item.publish() && restored; }
    if !restored {
        if let Some(mut items) = keep_text.and_then(|text| dictation_text(text)) {
            if EmptyClipboard().is_ok() { for item in &mut items { let _ = item.publish(); } }
        }
    }
}

pub fn transfer(automatic: bool, paste_automatically: bool, restore: bool) -> Option<Transfer> {
    let mut input = io::stdin().lock();
    let mut line = String::new();
    input.read_line(&mut line).ok()?;
    let text: String = serde_json::from_str(&line).ok()?;
    let utf16: Vec<u8> = text.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect();
    unsafe {
        let previous = GetClipboardSequenceNumber();
        // Copy in Recent is an explicit clipboard write, independent of the foreground control.
        let target = || if automatic { dictation_target() } else { DictationTarget::CopyOnly };
        let initial = target();
        if initial == DictationTarget::Protected { return Some(Transfer::Protected); }
        let will_paste = automatic && paste_automatically && initial == DictationTarget::Editable;
        let owner = Owner(CreateWindowExW(Default::default(), w!("STATIC"), None, WINDOW_STYLE(0),
            0, 0, 0, 0, HWND_MESSAGE, None, None, None).ok()?);
        let saved = if will_paste {
            let _lock = Lock::acquire(owner.0)?;
            if !owns(previous) { return None; }
            snapshot()
        } else { None };
        let mut items = dictation_text(&utf16)?;
        // Wait for the live session without holding the system clipboard open.
        writeln!(io::stdout(), "{}", if will_paste { "paste" } else { "copy" }).ok()?;
        io::stdout().flush().ok()?;
        line.clear();
        input.read_line(&mut line).ok()?;
        if line.trim_end() != "commit" { return None; }

        let lock = Lock::acquire(owner.0)?;
        let destination = target();
        if destination == DictationTarget::Protected { return Some(Transfer::Protected); }
        if automatic && !owns(previous) { return None; }
        EmptyClipboard().ok()?;
        let written = items.iter_mut().all(|item| item.publish());
        let sequence = GetClipboardSequenceNumber();
        drop(lock);
        if !written { roll_back(owner.0, sequence, saved, None); return None; }

        if will_paste && destination == DictationTarget::Editable {
            match dictation_target() {
                DictationTarget::Protected => { roll_back(owner.0, sequence, saved, None); return Some(Transfer::Protected); }
                DictationTarget::Editable if owns(sequence) && crate::win::paste() => {
                    if restore && saved.is_some() {
                        // shortcut: shortcut paste has no read receipt; allow 500 ms, revisit if a target reads later.
                        sleep(Duration::from_millis(500));
                        roll_back(owner.0, sequence, saved, Some(&utf16));
                    }
                    return Some(Transfer::Pasted);
                }
                _ => (),
            }
        }
        (!automatic || owns(sequence)).then_some(Transfer::Copied)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dictated_text_requests_local_history_and_opts_out_of_cloud_sync() {
        unsafe {
            let items = dictation_text(&[65, 0, 0, 0]).unwrap();
            for (item, (name, value)) in items.iter().zip([("CanIncludeInClipboardHistory", 1), ("CanUploadToCloudClipboard", 0)]) {
                let mut chars = [0u16; 64];
                let n = GetClipboardFormatNameW(item.format, &mut chars);
                assert_eq!(String::from_utf16(&chars[..n as usize]).unwrap(), name);
                let mem = HGLOBAL(item.handle.0);
                let ptr = GlobalLock(mem).cast::<u32>();
                assert!(!ptr.is_null());
                assert_eq!(*ptr, value);
                let _ = GlobalUnlock(mem);
            }
            assert_eq!(items[2].format, CF_UNICODETEXT.0 as u32);
        }
    }
}
