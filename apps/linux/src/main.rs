//! picode for Linux. See docs/picode/linux-app.md.

mod app;
mod commands;
mod drafts;
mod folds;
mod keys;
mod markdown;
mod panel;
mod theme;
mod ui;
mod urgent;
mod widths;

use gtk4 as gtk;
use gtk::prelude::*;
use picode_core::paths::Paths;

fn main() -> gtk::glib::ExitCode {
    let _ = env_logger_init();
    let mut home: Option<String> = None;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--home" => home = args.next(),
            s if s.starts_with("--home=") => home = Some(s["--home=".len()..].to_string()),
            "-h" | "--help" => {
                println!("picode [--home DIR]\n\nDIR overrides $PICODE_HOME (default ~/.picode).");
                return gtk::glib::ExitCode::SUCCESS;
            }
            other => eprintln!("picode: ignoring argument {other}"),
        }
    }
    let paths = match home {
        Some(h) => Paths::at(h),
        None => Paths::from_env(),
    };
    let application = gtk::Application::builder()
        .application_id("dev.picode.app")
        .flags(gtk::gio::ApplicationFlags::NON_UNIQUE)
        .build();
    application.connect_activate(move |a| app::App::start(a, paths.clone()));
    application.run_with_args::<&str>(&[])
}

/// No logger crate in the tree; `PICODE_TRACE=1` prints timings with eprintln.
fn env_logger_init() -> Result<(), ()> {
    Ok(())
}
