use std::{env, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=GHOSTTY_VT_DIR");
    println!("cargo:rerun-if-env-changed=GHOSTTY_VT_LINK");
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
