use std::{env, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=GHOSTTY_VT_DIR");
    println!("cargo:rerun-if-env-changed=GHOSTTY_VT_LINK");
    println!("cargo:rerun-if-env-changed=GHOSTTY_VT_XCFRAMEWORK");
    let target = env::var("TARGET").unwrap_or_default();
    if target.contains("apple") {
        apple(&target);
        return;
    }
    let dir = env::var("GHOSTTY_VT_DIR").unwrap_or_else(|_| {
        format!("{}/.local/opt/ghostty-vt", env::var("HOME").expect("HOME"))
    });
    let dir = PathBuf::from(dir);
    let (inc, lib) = (dir.join("include"), dir.join("lib"));
    assert!(
        inc.join("ghostty/vt.h").exists(),
        "libghostty-vt not found in {} (set GHOSTTY_VT_DIR, see crates/ghostty-vt-sys/README.md)",
        dir.display()
    );
    println!("cargo:rerun-if-changed={}", inc.join("ghostty/vt.h").display());

    // Static by default: no runtime lookup, no rpath. GHOSTTY_VT_LINK=dylib opts out.
    let dynamic = env::var("GHOSTTY_VT_LINK").map(|v| v == "dylib").unwrap_or(false);
    println!("cargo:rustc-link-search=native={}", lib.display());
    if dynamic {
        println!("cargo:rustc-link-lib=dylib=ghostty-vt");
        println!("cargo:rustc-link-arg=-Wl,-rpath,{}", lib.display());
    } else {
        println!("cargo:rustc-link-lib=static=ghostty-vt");
    }

    let mut b = bindgen::Builder::default()
        .header(inc.join("ghostty/vt.h").to_str().unwrap())
        .clang_arg(format!("-I{}", inc.display()))
        .allowlist_function("ghostty_.*")
        .allowlist_type("Ghostty.*")
        .allowlist_var("GHOSTTY_.*")
        .prepend_enum_name(false)
        .derive_default(true)
        .derive_debug(true)
        .parse_callbacks(Box::new(bindgen::CargoCallbacks::new()));
    if !dynamic {
        b = b.clang_arg("-DGHOSTTY_STATIC");
    }
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    b.generate().expect("bindgen").write_to_file(out.join("bindings.rs")).unwrap();
}

/// Apple targets: headers come from the official XCFramework (identical in every
/// slice). Only the bindings are generated here; nothing is linked, because the
/// Rust output is a static library and the Xcode link step adds libghostty-vt.a.
/// bindgen needs `--target` so type sizes match; no SDK sysroot is needed since
/// vt.h only includes stdint/stddef/stdbool, which clang's builtin headers cover.
fn apple(target: &str) {
    let xc = env::var("GHOSTTY_VT_XCFRAMEWORK").unwrap_or_else(|_| {
        format!(
            "{}/.local/opt/ghostty-vt-apple/ghostty-vt.xcframework",
            env::var("HOME").expect("HOME")
        )
    });
    let inc = PathBuf::from(&xc).join("macos-arm64_x86_64/Headers");
    assert!(
        inc.join("ghostty/vt.h").exists(),
        "ghostty-vt XCFramework not found in {xc} (run apps/apple/fetch-ghostty.sh or set GHOSTTY_VT_XCFRAMEWORK)"
    );
    println!("cargo:rerun-if-changed={}", inc.join("ghostty/vt.h").display());
    let b = bindgen::Builder::default()
        .header(inc.join("ghostty/vt.h").to_str().unwrap())
        .clang_arg(format!("-I{}", inc.display()))
        .clang_arg(format!("--target={}", clang_triple(target)))
        .clang_arg("-DGHOSTTY_STATIC")
        .allowlist_function("ghostty_.*")
        .allowlist_type("Ghostty.*")
        .allowlist_var("GHOSTTY_.*")
        .prepend_enum_name(false)
        .derive_default(true)
        .derive_debug(true)
        .parse_callbacks(Box::new(bindgen::CargoCallbacks::new()));
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    b.generate().expect("bindgen").write_to_file(out.join("bindings.rs")).unwrap();
}

fn clang_triple(t: &str) -> String {
    match t {
        "aarch64-apple-ios-sim" => "arm64-apple-ios-simulator".into(),
        "aarch64-apple-ios" => "arm64-apple-ios".into(),
        "aarch64-apple-darwin" => "arm64-apple-macosx".into(),
        "x86_64-apple-darwin" => "x86_64-apple-macosx".into(),
        other => other.into(),
    }
}
