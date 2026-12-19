//! Dark "Minimal" palette.
pub const BG: [u8; 3] = [0x08, 0x08, 0x08];
pub const FG: [u8; 3] = [0xD4, 0xD4, 0xD4];
pub const SELECTION_BG: [u8; 3] = [0x2F, 0x3B, 0x4A];

const ANSI: [u32; 8] = [0x1E1E1E, 0xC98B8B, 0x9DB59D, 0xC9B98B, 0x8FA3B8, 0xB39BB3, 0x8FB3B3, 0xD4D4D4];

fn rgb(v: u32) -> [u8; 3] {
    [(v >> 16) as u8, (v >> 8) as u8, v as u8]
}

/// Brights are the base colour mixed 35% toward white (black stays visibly grey).
fn bright(c: [u8; 3]) -> [u8; 3] {
    let m = |v: u8| (v as f32 + (255.0 - v as f32) * 0.35) as u8;
    [m(c[0]), m(c[1]), m(c[2])]
}

pub fn palette256() -> [[u8; 3]; 256] {
    let mut p = [[0u8; 3]; 256];
    for i in 0..8 {
        p[i] = rgb(ANSI[i]);
        p[i + 8] = bright(p[i]);
    }
    p[8] = [0x5A, 0x5A, 0x5A];
    p[15] = [0xF2, 0xF2, 0xF2];
    let step = |v: usize| if v == 0 { 0u8 } else { (55 + v * 40) as u8 };
    for i in 0..216 {
        p[16 + i] = [step(i / 36), step((i / 6) % 6), step(i % 6)];
    }
    for i in 0..24 {
        let v = (8 + i * 10) as u8;
        p[232 + i] = [v, v, v];
    }
    p
}
