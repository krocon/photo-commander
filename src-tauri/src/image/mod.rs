//! Everything about pictures: thumbnails, large images, metadata (docs/architecture.md A15–A27).
//!
//! Photos are only ever read here; the one place that is written to is the cache folder given to
//! [`ImageService::new`]. Nothing is logged, least of all a path.
//!
//! `decode` is the single entry to pixels, `raw` and `headers` help it, `meta` reads what the
//! inspector shows. `render` scales and writes JPEGs, `cache` keeps them on disk, `pool` and
//! `budget` ration threads and memory, and `service` puts it all together.

pub(crate) mod budget;
mod cache;
pub(crate) mod decode;
pub mod detect;
pub(crate) mod develop;
pub mod edit;
mod headers;
mod meta;
mod pool;
pub(crate) mod raw;
pub(crate) mod render;
mod service;
#[cfg(test)]
pub(crate) mod testimg;
pub mod url;
pub mod watermark;

pub use decode::Picture;
pub use develop::develop_linear;
pub use meta::{read_info, read_meta};
pub use service::{ImageBody, ImageOptions, ImageReply, ImageService, PhotoSource};
