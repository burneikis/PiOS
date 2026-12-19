//! Raw libghostty-vt throughput: file -> vt_write, no PTY, no GL.
use s3::{palette, vt::*};
use std::time::Instant;

fn main() {
    let path = std::env::args().nth(1).unwrap_or_else(|| "/tmp/s3work/big.txt".into());
    let data = std::fs::read(&path).unwrap();
    let mb = data.len() as f64 / 1e6;
    let pal = palette::palette256();
    for (label, chunk, snap_every_ms) in [("64K chunks", 64 * 1024, 0u128), ("256K chunks", 256 * 1024, 0), ("64K chunks + snapshot/16ms", 64 * 1024, 16)] {
        for run in 0..3 {
            let mut t = Term::new(144, 39, palette::BG, palette::FG, &pal, None);
            let mut f = Frame::default();
            let start = Instant::now();
            let mut last = start;
            let mut snaps = 0;
            for c in data.chunks(chunk) {
                t.write(c);
                if snap_every_ms > 0 && last.elapsed().as_millis() >= snap_every_ms {
                    t.snapshot(&mut f);
                    snaps += 1;
                    last = Instant::now();
                }
            }
            let dt = start.elapsed().as_secs_f64();
            println!("{label} run{run}: {:.3}s {:.1} MB/s (snapshots {snaps})", dt, mb / dt);
        }
    }
}
