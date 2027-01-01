//! A widget's map, drawn.
//!
//! [`crate::widget_scene::WidgetMap`] is what a map is drawn from (a request and its tiles);
//! this draws it, with the renderer the app's own map uses (`sc-map-render`), so a widget
//! and the app cannot look different. It is a call of its own, and not a field of the
//! scene, because a widget process has about 30 MB: the widget asks for one picture, hands
//! it to the system, and lets the tiles and the pixels go before it asks for the next.
//!
//! Nothing here is kept, logged or written: the picture is of map tiles, and the friends
//! on it are drawn over it by the widget, never into it.

/// The view in RGBA, eight bits a channel, every pixel opaque, rows top to bottom.
#[derive(Debug, Clone, uniffi::Record)]
pub struct WidgetPicture {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// Draw the map `request` describes from `tiles` (`WidgetMap.request` and `.tiles`).
/// `None` when the request does not parse or names a picture with no pixels: the widget
/// then shows its panel, markers and words without one.
#[uniffi::export]
pub fn draw_widget_map(request: String, tiles: Vec<Vec<u8>>) -> Option<WidgetPicture> {
    // One thread: the picture is small, and a second stack is memory a widget has no room for.
    match sc_map_render::widget::render_widget(&request, &tiles, 1) {
        Ok(picture) => Some(WidgetPicture {
            width: picture.width,
            height: picture.height,
            rgba: picture.rgba,
        }),
        Err(error) => {
            tracing::warn!(%error, "widget map not drawn");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_draws_at_the_size_it_asks_for() {
        let request = r#"{"center":[0.16393,0.35743],"zoom":15.2,"width":100,"height":80,
            "scale":2,"dark":false,"tiles":[],"palette":null,"layers":null}"#;
        let picture = draw_widget_map(request.to_string(), Vec::new()).unwrap();
        assert_eq!((picture.width, picture.height), (200, 160));
        assert_eq!(picture.rgba.len(), 200 * 160 * 4);
    }

    #[test]
    fn a_request_that_does_not_parse_draws_nothing() {
        assert!(draw_widget_map("not json".to_string(), Vec::new()).is_none());
    }
}
