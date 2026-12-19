use s3::{palette, vt::*};
fn main() {
    let pal = palette::palette256();
    let mut t = Term::new(20, 4, palette::BG, palette::FG, &pal, None);
    t.write(b"/tmp/s3work $ xecho hello\r\nsecond \x1b[1;31mred\x1b[0m");
    let mut f = Frame::default();
    t.snapshot(&mut f);
    for y in 0..f.rows {
        let s: String = (0..f.cols).map(|x| f.cells[y * f.cols + x].ch).collect();
        println!("{:?}", s);
    }
    println!("cursor {} {} vis {}", f.cursor.x, f.cursor.y, f.cursor.visible);
}
