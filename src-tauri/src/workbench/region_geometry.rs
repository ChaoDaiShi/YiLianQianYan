pub(super) fn physical_rect(
    [x, y, width, height]: [f64; 4],
    [viewport_width, viewport_height]: [f64; 2],
    [client_width, client_height]: [i32; 2],
) -> Option<[i32; 4]> {
    if width <= 0.0 || height <= 0.0 || viewport_width <= 0.0 || viewport_height <= 0.0 {
        return None;
    }
    let scale_x = f64::from(client_width) / viewport_width;
    let scale_y = f64::from(client_height) / viewport_height;
    let left = (x * scale_x).floor().clamp(0.0, f64::from(client_width)) as i32;
    let top = (y * scale_y).floor().clamp(0.0, f64::from(client_height)) as i32;
    let right = ((x + width) * scale_x)
        .ceil()
        .clamp(0.0, f64::from(client_width)) as i32;
    let bottom = ((y + height) * scale_y)
        .ceil()
        .clamp(0.0, f64::from(client_height)) as i32;
    (right > left && bottom > top).then_some([left, top, right, bottom])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_fractional_edges_outward_and_clips_to_the_client_area() {
        let viewport = [100.0, 80.0];
        let client = [150, 120];
        assert_eq!(
            physical_rect([-10.5, 10.25, 30.75, 10.5], viewport, client),
            Some([0, 15, 31, 32])
        );
        assert_eq!(
            physical_rect([85.0, 70.0, 25.0, 25.0], viewport, client),
            Some([127, 105, 150, 120])
        );
    }

    #[test]
    fn preserves_gaps_between_cards_and_ignores_empty_or_offscreen_rectangles() {
        let viewport = [100.0, 80.0];
        let client = [150, 120];
        assert_eq!(
            physical_rect([0., 0., 20., 10.], viewport, client),
            Some([0, 0, 30, 15])
        );
        assert_eq!(
            physical_rect([60., 0., 20., 10.], viewport, client),
            Some([90, 0, 120, 15])
        );
        assert_eq!(physical_rect([101., 0., 20., 10.], viewport, client), None);
        assert_eq!(physical_rect([0., 0., 0., 10.], viewport, client), None);
    }
}
