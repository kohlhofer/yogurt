//! yogurt-system: the call-detection subcommands of yogurt-mac (app/native/yogurt-mac/main.swift) for Windows and
//! Linux, with the same arguments and the same JSON on stdout, so src/main/detectSignals.ts reads either helper.
//!
//!   mic-apps               [{"bundleId","name","pid"}] for each app recording from a microphone now
//!   running-apps ID...     the IDs that have a running process
//!   browser-title ID       {"title": the app's front window title, or null}
//!   call-watch MS ID...    one JSON line every MS with the call app's windows (yogurt-mac's call-watch)
//!   dictation-deliver MODE copies for local clipboard history and pastes in eligible controls (Windows)
//!
//! IDs are the program's file name: "zoom.exe" (lowercased) on Windows, "zoom" or a Flatpak app id on Linux.

// each OS uses its own half of the pure helpers
#[allow(dead_code)]
mod parse;

#[cfg(any(target_os = "linux", windows))]
mod call;
#[cfg(target_os = "linux")]
mod atspi;
#[cfg(target_os = "linux")]
mod calls;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(windows)]
mod clipboard;
#[cfg(windows)]
mod win;
#[cfg(windows)]
mod wincalls;

#[cfg(target_os = "linux")]
use linux as os;
#[cfg(windows)]
use win as os;

use serde_json::{json, Value};
use std::io::Write;

const USAGE: &str = "yogurt-system mic-apps | running-apps APP_ID... | browser-title APP_ID | call-watch MS APP_ID... | held KEYS";

fn out(v: Value) {
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{v}");
    let _ = stdout.flush();
}

fn fail(msg: &str) -> ! {
    eprintln!("{msg}");
    std::process::exit(1)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("mic-apps") => out(parse::apps_json(&os::mic_apps())),
        Some("running-apps") => out(json!(os::running_apps(&args[1..]))),
        Some("browser-title") => {
            if args.len() < 2 {
                fail("browser-title APP_ID")
            }
            out(json!({ "title": os::window_title(&args[1]) }))
        }
        Some("call-watch") => {
            if args.len() < 3 {
                fail("call-watch MS APP_ID...")
            }
            let every = args[1].parse::<u64>().unwrap_or(400);
            #[cfg(target_os = "linux")]
            calls::watch(every, &args[2..]);
            #[cfg(windows)]
            wincalls::watch(every, &args[2..]);
            #[cfg(not(any(target_os = "linux", windows)))]
            fail(&format!("call-watch {every}: Linux and Windows only"))
        }
        Some("held") => {
            #[cfg(windows)]
            win::held(args.get(1).map(String::as_str).unwrap_or(""));
            #[cfg(not(windows))]
            fail("held: Windows only")
        }
        Some("dictation-sound") => {
            #[cfg(windows)]
            {
                use windows::{core::w, Win32::Media::Audio::{PlaySoundW, SND_ALIAS, SND_NODEFAULT, SND_SYNC, SND_SYSTEM}};
                let name = match args.get(1).map(String::as_str) {
                    Some("start") => w!("SystemDefault"),
                    Some("done") => w!("SystemAsterisk"),
                    _ => fail("dictation-sound start|done"),
                };
                if win::dictation_target().allows_sound() {
                    unsafe { let _ = PlaySoundW(name, None, SND_ALIAS | SND_SYNC | SND_NODEFAULT | SND_SYSTEM); }
                }
            }
            #[cfg(not(windows))]
            fail("dictation-sound: Windows only")
        }
        Some("dictation-deliver") => {
            #[cfg(windows)]
            match args.get(1).map(String::as_str) {
                Some(mode @ ("paste" | "copy" | "copy-only")) if args.len() == 2 ||
                    (args.len() == 3 && mode == "paste" && args[2] == "restore") => {
                    let result = clipboard::transfer(mode != "copy", mode == "paste", args.len() == 3).unwrap_or(clipboard::Transfer::Failed);
                    std::process::exit(result as i32);
                }
                _ => std::process::exit(1),
            }
            #[cfg(not(windows))]
            fail("dictation-deliver: Windows only")
        }
        _ => fail(USAGE),
    }
}
