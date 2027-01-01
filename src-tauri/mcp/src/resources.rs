//! MCP Resources (`resources/list` & `resources/read`, `A59`):
//! - `photocommander://schemas/sidecar-v1`
//! - `photocommander://schemas/folder-index-v1`
//! - `photocommander://presets`

use pc_lib::app::AppCore;
use serde_json::{Value, json};

pub const URI_SIDECAR_SCHEMA: &str = "photocommander://schemas/sidecar-v1";
pub const URI_FOLDER_INDEX_SCHEMA: &str = "photocommander://schemas/folder-index-v1";
pub const URI_PRESETS: &str = "photocommander://presets";

const SIDECAR_SCHEMA_JSON: &str = include_str!("../../../docs/schemas/sidecar-v1.schema.json");
const FOLDER_INDEX_SCHEMA_JSON: &str =
    include_str!("../../../docs/schemas/folder-index-v1.schema.json");

pub fn list() -> Value {
    json!({
        "resources": [
            {
                "uri": URI_SIDECAR_SCHEMA,
                "name": "Photo Commander Sidecar Schema v1",
                "description": "JSON Schema (Draft 2020-12) for per-photo and variant edit sidecars (<photo>.json / <photo>.<nn>.json).",
                "mimeType": "application/schema+json"
            },
            {
                "uri": URI_FOLDER_INDEX_SCHEMA,
                "name": "Photo Commander Folder Index Schema v1",
                "description": "JSON Schema (Draft 2020-12) for the hybrid per-folder tag index (.photo-commander.json).",
                "mimeType": "application/schema+json"
            },
            {
                "uri": URI_PRESETS,
                "name": "Saved Edit Presets",
                "description": "Current list of reusable Photo Commander development presets.",
                "mimeType": "application/json"
            }
        ]
    })
}

pub fn read(core: &AppCore, uri: &str) -> Result<Value, String> {
    let (mime, text) = match uri {
        URI_SIDECAR_SCHEMA => ("application/schema+json", SIDECAR_SCHEMA_JSON.to_owned()),
        URI_FOLDER_INDEX_SCHEMA => (
            "application/schema+json",
            FOLDER_INDEX_SCHEMA_JSON.to_owned(),
        ),
        URI_PRESETS => {
            let presets = core.list_presets();
            let text = serde_json::to_string_pretty(&presets)
                .map_err(|_| "failed to serialise presets".to_owned())?;
            ("application/json", text)
        }
        _ => return Err(format!("unknown resource URI: {uri}")),
    };
    Ok(json!({
        "contents": [
            {
                "uri": uri,
                "mimeType": mime,
                "text": text
            }
        ]
    }))
}
