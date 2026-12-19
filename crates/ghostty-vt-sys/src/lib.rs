//! Raw bindings for libghostty-vt. See README.md. Everything is `unsafe`;
//! sized structs must be created with [`sized`].
#![allow(non_upper_case_globals, non_camel_case_types, non_snake_case, clippy::all)]
#![allow(unsafe_op_in_unsafe_fn, dead_code)]

include!(concat!(env!("OUT_DIR"), "/bindings.rs"));

/// Rust equivalent of `GHOSTTY_INIT_SIZED`: zero the struct, then store its
/// byte size in the leading `size: usize` field.
///
/// # Safety
/// `T` must be a plain C struct whose first field is `size: usize`, all-zero valid.
pub unsafe fn sized<T>() -> T {
    let mut v: T = std::mem::zeroed();
    *(&mut v as *mut T as *mut usize) = std::mem::size_of::<T>();
    v
}

// bindgen skips these because the C macros contain casts.
pub const GHOSTTY_STYLE_FLAG_BOLD: GhosttyStyleFlags = 1 << 0;
pub const GHOSTTY_STYLE_FLAG_ITALIC: GhosttyStyleFlags = 1 << 1;
pub const GHOSTTY_STYLE_FLAG_FAINT: GhosttyStyleFlags = 1 << 2;
pub const GHOSTTY_STYLE_FLAG_BLINK: GhosttyStyleFlags = 1 << 3;
pub const GHOSTTY_STYLE_FLAG_INVERSE: GhosttyStyleFlags = 1 << 4;
pub const GHOSTTY_STYLE_FLAG_INVISIBLE: GhosttyStyleFlags = 1 << 5;
pub const GHOSTTY_STYLE_FLAG_STRIKETHROUGH: GhosttyStyleFlags = 1 << 6;
pub const GHOSTTY_STYLE_FLAG_OVERLINE: GhosttyStyleFlags = 1 << 7;
pub const GHOSTTY_STYLE_UNDERLINE_MASK: GhosttyStyleFlags = 0x7 << GHOSTTY_STYLE_UNDERLINE_SHIFT;
