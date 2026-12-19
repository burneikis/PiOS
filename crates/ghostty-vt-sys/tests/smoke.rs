//! Minimal end-to-end use: write VT bytes, read text and colours back via the
//! render state API.
use ghostty_vt_sys::*;
use std::ptr::null;

#[test]
fn text_and_colour_roundtrip() {
    unsafe {
        let mut term: GhosttyTerminal = std::ptr::null_mut();
        assert_eq!(ghostty_terminal_new(null(), &mut term, 20, 5), GHOSTTY_SUCCESS);
        let data = b"plain \x1b[38;2;10;20;30;48;5;2mRED\x1b[0m!";
        ghostty_terminal_vt_write(term, data.as_ptr(), data.len());

        let mut rs: GhosttyRenderState = std::ptr::null_mut();
        assert_eq!(ghostty_render_state_new(null(), &mut rs), GHOSTTY_SUCCESS);
        assert_eq!(ghostty_render_state_update(rs, term), GHOSTTY_SUCCESS);

        let mut it: GhosttyRenderStateRowIterator = std::ptr::null_mut();
        assert_eq!(ghostty_render_state_row_iterator_new(null(), &mut it), GHOSTTY_SUCCESS);
        assert_eq!(
            ghostty_render_state_get(rs, GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR, &mut it as *mut _ as *mut _),
            GHOSTTY_SUCCESS
        );
        let mut cells: GhosttyRenderStateRowCells = std::ptr::null_mut();
        assert_eq!(ghostty_render_state_row_cells_new(null(), &mut cells), GHOSTTY_SUCCESS);

        assert!(ghostty_render_state_row_iterator_next(it));
        assert_eq!(
            ghostty_render_state_row_get(it, GHOSTTY_RENDER_STATE_ROW_DATA_CELLS, &mut cells as *mut _ as *mut _),
            GHOSTTY_SUCCESS
        );

        let mut text = String::new();
        let mut red = None;
        let mut x = 0;
        while ghostty_render_state_row_cells_next(cells) {
            let mut buf = [0u8; 16];
            let mut b = GhosttyBuffer { ptr: buf.as_mut_ptr(), cap: buf.len(), len: 0 };
            let r = ghostty_render_state_row_cells_get(
                cells,
                GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8,
                &mut b as *mut _ as *mut _,
            );
            assert_eq!(r, GHOSTTY_SUCCESS);
            if b.len == 0 {
                break;
            }
            text.push_str(std::str::from_utf8(&buf[..b.len]).unwrap());
            if x == 6 {
                let (mut fg, mut bg) = (GhosttyColorRgb::default(), GhosttyColorRgb::default());
                assert_eq!(
                    ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR, &mut fg as *mut _ as *mut _),
                    GHOSTTY_SUCCESS
                );
                assert_eq!(
                    ghostty_render_state_row_cells_get(cells, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR, &mut bg as *mut _ as *mut _),
                    GHOSTTY_SUCCESS
                );
                red = Some(((fg.r, fg.g, fg.b), bg));
            }
            x += 1;
        }
        assert_eq!(text, "plain RED!");
        let (fg, bg) = red.unwrap();
        assert_eq!(fg, (10, 20, 30));

        let mut colors: GhosttyRenderStateColors = sized();
        assert_eq!(
            ghostty_render_state_get(rs, GHOSTTY_RENDER_STATE_DATA_COLORS, &mut colors as *mut _ as *mut _),
            GHOSTTY_SUCCESS
        );
        assert_eq!(colors.palette[2].g, bg.g); // bg came from palette index 2

        ghostty_render_state_row_cells_free(cells);
        ghostty_render_state_row_iterator_free(it);
        ghostty_render_state_free(rs);
        ghostty_terminal_free(term);
    }
}
