// Host-only: build the Apple slices with `cargo build --lib` so this never links for them.
fn main() {
    uniffi::uniffi_bindgen_main()
}
