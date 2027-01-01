//! All 14 MCP tools (`A59`, `A60`, `A69`, `A79`) built strictly on [`AppCore`]:
//! - 8 read-only tools (always listed & allowed, including `detect_portrait_masks` & `analyze_portrait_quality`)
//! - 6 write tools (hidden in `tools/list` and refused with `read_only` unless `core.is_writable()`)
//!
//! Zero direct file-system writes live here (`write_guard.rs` verifies `mcp/src/`).

use crate::protocol::ERR_INVALID_PARAMS;
use base64::Engine;
use pc_lib::app::AppCore;
use pc_lib::error::{FsError, FsErrorCode};
use pc_lib::image::edit::ops::parse_op;
use pc_lib::listener::Listener;
use pc_lib::model::{
    AnalyzeQualityRequest, BatchOpMode, ColorLabel, ConflictPolicy, DetectMasksRequest,
    EditOpTemplate, ExportColorSpace, ExportDestination, ExportEvent, ExportFormat, ExportRequest,
    HeadshotFramingRequest, HeadshotPreset, ItemState, MaskSeedPoint, MaskTarget, PhotoEntry,
    PhotoFormat, PhotoTagsPatch, PortraitProfileRequest, PortraitStyle, ScanEvent,
    SeriesMatchRequest, WatermarkSpec,
};
use pc_lib::sidecar::EditOp;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::mpsc;

const MAX_LIST_LIMIT: usize = 500;
const DEFAULT_LIST_LIMIT: usize = 100;
const MAX_EXPORT_BATCH: usize = 500;

/// Protocol-level JSON-RPC error (e.g. unknown tool or malformed JSON-RPC arguments).
#[derive(Debug)]
pub struct ToolRpcError {
    pub code: i64,
    pub message: String,
}

impl ToolRpcError {
    fn invalid_params(msg: impl Into<String>) -> Self {
        Self {
            code: ERR_INVALID_PARAMS,
            message: msg.into(),
        }
    }
}

/// Returns the MCP `tools/list` payload. Write tools are omitted in read-only mode (`A60`).
pub fn list(writable: bool) -> Value {
    let mut tools = vec![
        tool_def(
            "list_roots",
            "List configured photo root folders and whether write operations are enabled.",
            json!({ "type": "object", "properties": {}, "additionalProperties": false }),
            true,
            false,
            true,
        ),
        tool_def(
            "list_folders",
            "List subfolders of a root or folder path (omit path to list root folders).",
            json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Optional absolute folder path inside a configured root." }
                },
                "additionalProperties": false
            }),
            true,
            false,
            true,
        ),
        tool_def(
            "list_photos",
            "Scan a folder (using the scan cache) and return filtered, paginated photos and development variants.",
            json!({
                "type": "object",
                "required": ["folder"],
                "properties": {
                    "folder": { "type": "string", "description": "Absolute folder path inside a configured root." },
                    "recursive": { "type": "boolean", "default": false },
                    "minRating": { "type": "integer", "minimum": 0, "maximum": 5 },
                    "maxRating": { "type": "integer", "minimum": 0, "maximum": 5 },
                    "colors": { "type": "array", "items": { "type": "string", "enum": ["red", "yellow", "green", "blue"] } },
                    "rejected": { "type": "string", "enum": ["all", "hide", "only"], "default": "all" },
                    "format": { "type": "string", "enum": ["all", "jpeg", "raw", "other"], "default": "all" },
                    "hasEdits": { "type": "boolean" },
                    "variants": { "type": "string", "enum": ["all", "originalsOnly", "variantsOnly"], "default": "all" },
                    "query": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 500, "default": 100 },
                    "offset": { "type": "integer", "minimum": 0, "default": 0 }
                },
                "additionalProperties": false
            }),
            true,
            false,
            true,
        ),
        tool_def(
            "get_photo_info",
            "Return EXIF metadata, dimensions, tags, sibling development variants and edit ops for a photo.",
            json!({
                "type": "object",
                "required": ["scanId", "photoId"],
                "properties": {
                    "scanId": { "type": "string" },
                    "photoId": { "type": "string" }
                },
                "additionalProperties": false
            }),
            true,
            false,
            true,
        ),
        tool_def(
            "get_photo_preview",
            "Render a JPEG preview (256, 512 or 1024 px) of a photo or variant as base64 ImageContent for visual inspection.",
            json!({
                "type": "object",
                "required": ["scanId", "photoId"],
                "properties": {
                    "scanId": { "type": "string" },
                    "photoId": { "type": "string" },
                    "size": { "type": "integer", "enum": [256, 512, 1024], "default": 512 },
                    "unedited": { "type": "boolean", "default": false }
                },
                "additionalProperties": false
            }),
            true,
            false,
            true,
        ),
        tool_def(
            "get_edit_ops",
            "Read the full sidecar recipe (ordered edit ops, tags, editHash, label) of a photo or variant.",
            json!({
                "type": "object",
                "required": ["scanId", "photoId"],
                "properties": {
                    "scanId": { "type": "string" },
                    "photoId": { "type": "string" }
                },
                "additionalProperties": false
            }),
            true,
            false,
            true,
        ),
        tool_def(
            "detect_portrait_masks",
            "Locally detect portrait regions (teeth, eyes, iris, glasses, catchlight, blemishes, skin, skinTone, underEyes, wrinkles, lips, dodgeBurn, faceContour, quickPortrait, beautySuite, subject, background, portraitBokeh) and return calibrated masks or retouch ops. Read-only: never modifies files.",
            json!({
                "type": "object",
                "required": ["scanId", "photoId", "target"],
                "properties": {
                    "scanId": { "type": "string" },
                    "photoId": { "type": "string" },
                    "target": {
                        "type": "string",
                        "enum": [
                            "teeth",
                            "eyes",
                            "iris",
                            "glasses",
                            "catchlight",
                            "blemishes",
                            "skin",
                            "skinTone",
                            "underEyes",
                            "wrinkles",
                            "lips",
                            "dodgeBurn",
                            "faceContour",
                            "quickPortrait",
                            "beautySuite",
                            "subject",
                            "background",
                            "portraitBokeh"
                        ]
                    },
                    "faceIndices": {
                        "type": "array",
                        "description": "Optional 0-based face indices for group-photo person filtering (max 16).",
                        "maxItems": 16,
                        "items": { "type": "integer", "minimum": 0 }
                    },
                    "intensity": {
                        "type": "number",
                        "description": "Optional master retouch intensity 0..100 (default 60).",
                        "minimum": 0,
                        "maximum": 100
                    },
                    "style": {
                        "type": "string",
                        "description": "Optional beauty preset style for beautySuite (natural, studio, editorial).",
                        "enum": ["natural", "studio", "editorial"]
                    },
                    "seeds": {
                        "type": "array",
                        "description": "Optional normalized [0..1] click seed points on the target region (max 16). Omit for automatic face detection when available.",
                        "maxItems": 16,
                        "items": {
                            "type": "object",
                            "required": ["x", "y"],
                            "properties": {
                                "x": { "type": "number", "minimum": 0, "maximum": 1 },
                                "y": { "type": "number", "minimum": 0, "maximum": 1 }
                            },
                            "additionalProperties": false
                        }
                    }
                },
                "additionalProperties": false
            }),
            true,
            false,
            true,
        ),
        tool_def(
            "analyze_portrait_quality",
            "Analyze local eye openness (EAR blink state) and Laplacian eye sharpness for up to 200 photos. Strictly read-only: never modifies files.",
            json!({
                "type": "object",
                "required": ["scanId", "photoIds"],
                "properties": {
                    "scanId": { "type": "string" },
                    "photoIds": {
                        "type": "array",
                        "items": { "type": "string" },
                        "minItems": 1,
                        "maxItems": 200
                    }
                },
                "additionalProperties": false
            }),
            true,
            false,
            true,
        ),
    ];

    if writable {
        tools.extend([
            tool_def(
                "set_photo_tags",
                "Update star rating (0–5), colour label (red/yellow/green/blue/null) and/or rejected flag on one or more photos.",
                json!({
                    "type": "object",
                    "required": ["scanId", "photoIds"],
                    "properties": {
                        "scanId": { "type": "string" },
                        "photoIds": { "type": "array", "items": { "type": "string" }, "minItems": 1 },
                        "rating": { "type": "integer", "minimum": 0, "maximum": 5 },
                        "color": { "type": ["string", "null"], "enum": ["red", "yellow", "green", "blue", null] },
                        "rejected": { "type": "boolean" }
                    },
                    "additionalProperties": false
                }),
                false,
                false,
                true,
            ),
            tool_def(
                "update_edit_ops",
                "Modify a photo's non-destructive edit action chain (append, update, delete at any position, reorder, replaceAll, or reset).",
                json!({
                    "type": "object",
                    "required": ["scanId", "photoId", "action"],
                    "properties": {
                        "scanId": { "type": "string" },
                        "photoId": { "type": "string" },
                        "action": {
                            "type": "object",
                            "required": ["kind"],
                            "properties": {
                                "kind": { "type": "string", "enum": ["append", "update", "delete", "reorder", "replaceAll", "reset"] },
                                "id": { "type": "string" },
                                "op": { "type": "string" },
                                "params": { "type": "object" },
                                "enabled": { "type": "boolean" },
                                "label": { "type": ["string", "null"] },
                                "orderedIds": { "type": "array", "items": { "type": "string" } },
                                "ops": { "type": "array", "items": { "type": "object" } }
                            }
                        }
                    },
                    "additionalProperties": false
                }),
                false,
                false,
                false,
            ),
            tool_def(
                "create_variant",
                "Create a new non-destructive development variant (<photo>.<nn>.json) for an original photo.",
                json!({
                    "type": "object",
                    "required": ["scanId", "sourcePhotoId"],
                    "properties": {
                        "scanId": { "type": "string" },
                        "sourcePhotoId": { "type": "string" },
                        "fromPhotoId": { "type": "string" },
                        "label": { "type": "string" },
                        "ops": { "type": "array", "items": { "type": "object" } }
                    },
                    "additionalProperties": false
                }),
                false,
                false,
                false,
            ),
            tool_def(
                "delete_variant",
                "Delete a development variant sidecar (.nn.json). Never deletes original photo files.",
                json!({
                    "type": "object",
                    "required": ["scanId", "photoId"],
                    "properties": {
                        "scanId": { "type": "string" },
                        "photoId": { "type": "string" }
                    },
                    "additionalProperties": false
                }),
                false,
                false,
                true,
            ),
            tool_def(
                "batch_apply_ops",
                "Apply edit operation templates, a saved preset, a Smart Portrait Profile, Auto-Headshot Framing, or Series Look Matching onto one or more photos/variants.",
                json!({
                    "type": "object",
                    "required": ["scanId", "photoIds"],
                    "properties": {
                        "scanId": { "type": "string" },
                        "photoIds": { "type": "array", "items": { "type": "string" }, "minItems": 1 },
                        "ops": { "type": "array", "items": { "type": "object" } },
                        "preset": { "type": "string", "description": "Saved preset slug to apply instead of raw ops." },
                        "portraitProfile": {
                            "type": "object",
                            "description": "Coordinate-free Smart Portrait Profile applied individually per photo via local face detection (A78).",
                            "properties": {
                                "target": { "type": "string", "enum": ["quickPortrait", "beautySuite"], "default": "quickPortrait" },
                                "style": { "type": "string", "enum": ["natural", "studio", "editorial"], "default": "natural" },
                                "intensity": { "type": "number", "minimum": 0, "maximum": 100, "default": 60 }
                            },
                            "additionalProperties": false
                        },
                        "headshotFraming": {
                            "type": "object",
                            "description": "Deterministic Auto-Headshot Framing & eye-line straightening applied per photo (A83).",
                            "properties": {
                                "preset": { "type": "string", "enum": ["square1x1", "portrait4x5", "classic2x3", "passport"], "default": "square1x1" },
                                "eyeLine": { "type": "number", "minimum": 0.25, "maximum": 0.5, "default": 0.36 },
                                "faceScale": { "type": "number", "minimum": 0.18, "maximum": 0.55, "default": 0.34 },
                                "straighten": { "type": "boolean", "default": true },
                                "dryRun": { "type": "boolean", "default": false }
                            },
                            "additionalProperties": false
                        },
                        "seriesMatch": {
                            "type": "object",
                            "description": "Match exposure and skin-tone white balance of photoIds to a reference portrait (A84).",
                            "required": ["referencePhotoId"],
                            "properties": {
                                "referencePhotoId": { "type": "string" },
                                "matchExposure": { "type": "boolean", "default": true },
                                "matchWhiteBalance": { "type": "boolean", "default": true },
                                "strength": { "type": "number", "minimum": 0, "maximum": 100, "default": 85 }
                            },
                            "additionalProperties": false
                        },
                        "mode": { "type": "string", "enum": ["append", "replaceTypes", "replaceAll"], "default": "replaceTypes" }
                    },
                    "additionalProperties": false
                }),
                false,
                false,
                false,
            ),
            tool_def(
                "export_photos",
                "Develop and export up to 500 photos/variants into a subfolder (never overwrites original files).",
                json!({
                    "type": "object",
                    "required": ["scanId", "photoIds"],
                    "properties": {
                        "scanId": { "type": "string" },
                        "photoIds": { "type": "array", "items": { "type": "string" }, "minItems": 1, "maxItems": 500 },
                        "profile": { "type": "string", "description": "Optional built-in or saved export profile slug (e.g. web-social, print-original, client-preview)." },
                        "format": { "type": "string", "enum": ["jpeg", "png", "webp", "tiff"], "default": "jpeg" },
                        "quality": { "type": "integer", "minimum": 60, "maximum": 100, "default": 90 },
                        "bitDepth": { "type": "integer", "enum": [8, 16] },
                        "maxSide": { "type": ["integer", "null"], "minimum": 64, "maximum": 16384 },
                        "colorSpace": { "type": "string", "enum": ["srgb", "displayP3", "original"], "default": "srgb" },
                        "keepExif": { "type": "boolean", "default": true },
                        "outputSharpen": { "type": "number", "minimum": 0, "maximum": 100 },
                        "watermark": {
                            "type": "object",
                            "required": ["text"],
                            "properties": {
                                "text": { "type": "string", "minLength": 1, "maxLength": 80 },
                                "position": { "type": "string", "enum": ["bottomRight", "bottomLeft", "center", "tiled"], "default": "bottomRight" },
                                "opacity": { "type": "number", "minimum": 5, "maximum": 100, "default": 65 },
                                "scale": { "type": "number", "minimum": 0.5, "maximum": 2.0, "default": 1.0 }
                            },
                            "additionalProperties": false
                        },
                        "subfolder": { "type": "string", "default": "jpg-out" },
                        "conflict": { "type": "string", "enum": ["unique", "skip", "overwrite"], "default": "unique" },
                        "excludeRejected": { "type": "boolean", "default": true }
                    },
                    "additionalProperties": false
                }),
                false,
                false,
                false,
            ),
        ]);
    }

    json!({ "tools": tools })
}

fn tool_def(
    name: &str,
    description: &str,
    input_schema: Value,
    read_only: bool,
    destructive: bool,
    idempotent: bool,
) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": input_schema,
        "annotations": {
            "readOnlyHint": read_only,
            "destructiveHint": destructive,
            "idempotentHint": idempotent
        }
    })
}

fn ok_json(payload: Value) -> Value {
    let text = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".into());
    json!({
        "content": [{ "type": "text", "text": text }],
        "structuredContent": payload
    })
}

fn err_fs(error: FsError) -> Value {
    let payload = json!({
        "code": error.code,
        "message": error.message,
    });
    let text = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".into());
    json!({
        "isError": true,
        "content": [{ "type": "text", "text": text }],
        "structuredContent": payload
    })
}

fn err_code(code: FsErrorCode, message: impl Into<String>) -> Value {
    err_fs(FsError::new(code, message, None))
}

/// Dispatches an MCP `tools/call` invocation synchronously against [`AppCore`].
pub fn call(core: &AppCore, name: &str, args: Value) -> Result<Value, ToolRpcError> {
    // Enforce read-only server-side even if a client invokes a hidden write tool directly (A60).
    let is_write = matches!(
        name,
        "set_photo_tags"
            | "update_edit_ops"
            | "create_variant"
            | "delete_variant"
            | "batch_apply_ops"
            | "export_photos"
    );
    if is_write && !core.is_writable() {
        return Ok(err_code(
            FsErrorCode::ReadOnly,
            "write operations are disabled; restart with --writable or PC_WRITABLE=true",
        ));
    }

    match name {
        "list_roots" => Ok(tool_list_roots(core)),
        "list_folders" => tool_list_folders(core, args),
        "list_photos" => tool_list_photos(core, args),
        "get_photo_info" => tool_get_photo_info(core, args),
        "get_photo_preview" => tool_get_photo_preview(core, args),
        "get_edit_ops" => tool_get_edit_ops(core, args),
        "detect_portrait_masks" => tool_detect_portrait_masks(core, args),
        "analyze_portrait_quality" => tool_analyze_portrait_quality(core, args),
        "set_photo_tags" => tool_set_photo_tags(core, args),
        "update_edit_ops" => tool_update_edit_ops(core, args),
        "create_variant" => tool_create_variant(core, args),
        "delete_variant" => tool_delete_variant(core, args),
        "batch_apply_ops" => tool_batch_apply_ops(core, args),
        "export_photos" => tool_export_photos(core, args),
        _ => Err(ToolRpcError::invalid_params(format!(
            "unknown tool: {name}"
        ))),
    }
}

// ---- Read-only tools -----------------------------------------------------------------------

fn tool_list_roots(core: &AppCore) -> Value {
    let state = core.load_library();
    let roots: Vec<Value> = state
        .roots
        .into_iter()
        .map(|r| json!({ "path": r.path, "name": r.name }))
        .collect();
    ok_json(json!({
        "writable": core.is_writable(),
        "roots": roots
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListFoldersArgs {
    path: Option<String>,
}

fn tool_list_folders(core: &AppCore, args: Value) -> Result<Value, ToolRpcError> {
    let input: ListFoldersArgs =
        serde_json::from_value(args).map_err(|e| ToolRpcError::invalid_params(e.to_string()))?;
    match core.list_folders(input.path.as_deref()) {
        Ok(listing) => Ok(ok_json(
            serde_json::to_value(listing).unwrap_or(Value::Null),
        )),
        Err(e) => Ok(err_fs(e)),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListPhotosArgs {
    folder: String,
    #[serde(default)]
    recursive: bool,
    min_rating: Option<u8>,
    max_rating: Option<u8>,
    colors: Option<Vec<ColorLabel>>,
    #[serde(default = "default_all")]
    rejected: String,
    #[serde(default = "default_all")]
    format: String,
    has_edits: Option<bool>,
    #[serde(default = "default_all")]
    variants: String,
    query: Option<String>,
    limit: Option<usize>,
    #[serde(default)]
    offset: usize,
}

fn default_all() -> String {
    "all".into()
}

fn tool_list_photos(core: &AppCore, args: Value) -> Result<Value, ToolRpcError> {
    let input: ListPhotosArgs =
        serde_json::from_value(args).map_err(|e| ToolRpcError::invalid_params(e.to_string()))?;
    let limit = input.limit.unwrap_or(DEFAULT_LIST_LIMIT);
    if limit == 0 || limit > MAX_LIST_LIMIT {
        return Err(ToolRpcError::invalid_params(format!(
            "limit must be between 1 and {MAX_LIST_LIMIT}"
        )));
    }
    if let Some(r) = input.min_rating
        && r > 5
    {
        return Err(ToolRpcError::invalid_params("minRating must be 0..=5"));
    }
    if let Some(r) = input.max_rating
        && r > 5
    {
        return Err(ToolRpcError::invalid_params("maxRating must be 0..=5"));
    }
    if !matches!(input.rejected.as_str(), "all" | "hide" | "only") {
        return Err(ToolRpcError::invalid_params(
            "rejected must be \"all\", \"hide\" or \"only\"",
        ));
    }
    if !matches!(input.format.as_str(), "all" | "jpeg" | "raw" | "other") {
        return Err(ToolRpcError::invalid_params(
            "format must be \"all\", \"jpeg\", \"raw\" or \"other\"",
        ));
    }
    if !matches!(
        input.variants.as_str(),
        "all" | "originalsOnly" | "variantsOnly"
    ) {
        return Err(ToolRpcError::invalid_params(
            "variants must be \"all\", \"originalsOnly\" or \"variantsOnly\"",
        ));
    }

    let (tx, rx) = mpsc::channel();
    let listener = Listener::new(
        move |event| {
            let _ = tx.send(event);
        },
        || true,
    );
    let opened = match core.open_folder(&input.folder, input.recursive, listener) {
        Ok(o) => o,
        Err(e) => return Ok(err_fs(e)),
    };

    let mut entries: HashMap<String, PhotoEntry> = HashMap::new();
    let mut states: HashMap<String, ItemState> = HashMap::new();
    let mut scan_error: Option<FsError> = None;
    for event in rx {
        match event {
            ScanEvent::Cached { photos, .. }
            | ScanEvent::CachedMore { photos, .. }
            | ScanEvent::Batch { photos } => {
                for p in photos {
                    entries.insert(p.id.clone(), p);
                }
            }
            ScanEvent::Diff {
                added,
                removed,
                changed,
            } => {
                for id in removed {
                    entries.remove(&id);
                    states.remove(&id);
                }
                for p in added.into_iter().chain(changed) {
                    entries.insert(p.id.clone(), p);
                }
            }
            ScanEvent::States { items } => {
                for st in items {
                    states.insert(st.id.clone(), st);
                }
            }
            ScanEvent::Failed { error, .. } => {
                scan_error = Some(error);
                break;
            }
            ScanEvent::Done { .. } | ScanEvent::Cancelled => break,
            ScanEvent::Started { .. } | ScanEvent::Progress { .. } | ScanEvent::Counts { .. } => {}
        }
    }
    if let Some(err) = scan_error {
        return Ok(err_fs(err));
    }

    let color_filter: Option<HashSet<ColorLabel>> = input.colors.map(|v| v.into_iter().collect());
    let query_lower = input
        .query
        .as_deref()
        .map(|q| q.trim().to_lowercase())
        .filter(|q| !q.is_empty());

    let mut list: Vec<PhotoEntry> = entries.into_values().collect();
    list.sort_by(|a, b| a.rel.cmp(&b.rel).then_with(|| a.variant.cmp(&b.variant)));

    let filtered: Vec<Value> = list
        .into_iter()
        .filter_map(|p| {
            let st = states.get(&p.id);
            let tags = st.map(|s| s.tags.clone()).unwrap_or_default();
            let op_count = st.map_or(0, |s| s.op_count);
            let edit_hash = st
                .and_then(|s| s.edit_hash.clone())
                .or_else(|| p.edit_hash.clone());
            let variant_label = st
                .and_then(|s| s.variant_label.clone())
                .or_else(|| p.variant_label.clone());

            if let Some(min) = input.min_rating
                && tags.rating < min
            {
                return None;
            }
            if let Some(max) = input.max_rating
                && tags.rating > max
            {
                return None;
            }
            if let Some(colors) = &color_filter
                && !tags.color.is_some_and(|c| colors.contains(&c))
            {
                return None;
            }
            match input.rejected.as_str() {
                "hide" if tags.rejected => return None,
                "only" if !tags.rejected => return None,
                _ => {}
            }
            match input.format.as_str() {
                "jpeg" if p.format != PhotoFormat::Jpeg => return None,
                "raw" if p.format != PhotoFormat::Raw => return None,
                "other" if matches!(p.format, PhotoFormat::Jpeg | PhotoFormat::Raw) => return None,
                _ => {}
            }
            if let Some(want_edits) = input.has_edits {
                let has = op_count > 0 || edit_hash.is_some();
                if has != want_edits {
                    return None;
                }
            }
            match input.variants.as_str() {
                "originalsOnly" if p.variant.is_some() => return None,
                "variantsOnly" if p.variant.is_none() => return None,
                _ => {}
            }
            if let Some(q) = &query_lower {
                let hay_name = p.name.to_lowercase();
                let hay_rel = p.rel.to_lowercase();
                let hay_label = variant_label
                    .as_deref()
                    .map(str::to_lowercase)
                    .unwrap_or_default();
                if !hay_name.contains(q) && !hay_rel.contains(q) && !hay_label.contains(q) {
                    return None;
                }
            }

            Some(json!({
                "id": p.id,
                "sourceId": p.source_id,
                "variant": p.variant,
                "variantLabel": variant_label,
                "name": p.name,
                "rel": p.rel,
                "format": p.format,
                "size": p.size,
                "modifiedMs": p.modified_ms,
                "tags": tags,
                "opCount": op_count,
                "editHash": edit_hash
            }))
        })
        .collect();

    let total = filtered.len();
    let page: Vec<Value> = filtered
        .into_iter()
        .skip(input.offset)
        .take(limit)
        .collect();
    let returned = page.len();

    Ok(ok_json(json!({
        "scanId": opened.scan_id,
        "total": total,
        "returned": returned,
        "offset": input.offset,
        "photos": page
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PhotoIdArgs {
    scan_id: String,
    photo_id: String,
}

fn tool_get_photo_info(core: &AppCore, args: Value) -> Result<Value, ToolRpcError> {
    let input: PhotoIdArgs =
        serde_json::from_value(args).map_err(|e| ToolRpcError::invalid_params(e.to_string()))?;
    let info = match core.photo_info(&input.scan_id, &input.photo_id) {
        Ok(v) => v,
        Err(e) => return Ok(err_fs(e)),
    };
    let sidecar = match core.get_sidecar(&input.scan_id, &input.photo_id) {
        Ok(v) => v,
        Err(e) => return Ok(err_fs(e)),
    };
    let siblings = match core.photo_siblings(&input.scan_id, &input.photo_id) {
        Ok(v) => v,
        Err(e) => return Ok(err_fs(e)),
    };
    let sibling_json: Vec<Value> = siblings
        .into_iter()
        .map(|s| {
            json!({
                "id": s.id,
                "variant": s.variant,
                "editHash": s.edit_hash
            })
        })
        .collect();
    let op_count = sidecar.ops.iter().filter(|o| o.enabled).count();
    Ok(ok_json(json!({
        "info": info,
        "tags": sidecar.tags,
        "variant": sidecar.variant,
        "label": sidecar.label,
        "editHash": sidecar.edit_hash,
        "opCount": op_count,
        "ops": sidecar.ops,
        "variants": sibling_json
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviewArgs {
    scan_id: String,
    photo_id: String,
    size: Option<u32>,
    #[serde(default)]
    unedited: bool,
}

fn tool_get_photo_preview(core: &AppCore, args: Value) -> Result<Value, ToolRpcError> {
    let input: PreviewArgs =
        serde_json::from_value(args).map_err(|e| ToolRpcError::invalid_params(e.to_string()))?;
    let size = input.size.unwrap_or(512);
    if !matches!(size, 256 | 512 | 1024) {
        return Err(ToolRpcError::invalid_params(
            "size must be 256, 512 or 1024",
        ));
    }
    let (tx, rx) = mpsc::channel();
    core.render_preview(
        &input.scan_id,
        &input.photo_id,
        size,
        input.unedited,
        || true,
        move |reply| {
            let _ = tx.send(reply);
        },
    );
    let reply = match rx.recv() {
        Ok(r) => r,
        Err(_) => {
            return Ok(err_code(
                FsErrorCode::Io,
                "image preview worker terminated unexpectedly",
            ));
        }
    };
    if reply.status != 200 {
        let code = match reply.status {
            404 => FsErrorCode::UnknownPhoto,
            415 => FsErrorCode::UnsupportedFormat,
            422 => FsErrorCode::UnsupportedImage,
            503 => FsErrorCode::Busy,
            _ => FsErrorCode::Io,
        };
        return Ok(err_code(
            code,
            format!("preview could not be rendered (status {})", reply.status),
        ));
    }
    let bytes = match reply.body.into_bytes() {
        Ok(b) => b,
        Err(_) => return Ok(err_code(FsErrorCode::Io, "failed reading preview bytes")),
    };
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let meta = json!({
        "scanId": input.scan_id,
        "photoId": input.photo_id,
        "size": size,
        "unedited": input.unedited,
        "mimeType": reply.content_type,
        "bytes": bytes.len()
    });
    Ok(json!({
        "content": [
            {
                "type": "image",
                "data": encoded,
                "mimeType": reply.content_type
            },
            {
                "type": "text",
                "text": serde_json::to_string(&meta).unwrap_or_else(|_| "{}".into())
            }
        ],
        "structuredContent": meta
    }))
}

fn tool_get_edit_ops(core: &AppCore, args: Value) -> Result<Value, ToolRpcError> {
    let input: PhotoIdArgs =
        serde_json::from_value(args).map_err(|e| ToolRpcError::invalid_params(e.to_string()))?;
    match core.get_sidecar(&input.scan_id, &input.photo_id) {
        Ok(sidecar) => Ok(ok_json(
            serde_json::to_value(sidecar).unwrap_or(Value::Null),
        )),
        Err(e) => Ok(err_fs(e)),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DetectMasksArgs {
    scan_id: String,
    photo_id: String,
    target: MaskTarget,
    #[serde(default)]
    seeds: Option<Vec<MaskSeedPoint>>,
    #[serde(default)]
    face_indices: Option<Vec<usize>>,
    #[serde(default)]
    intensity: Option<f32>,
    #[serde(default)]
    style: Option<PortraitStyle>,
}

fn tool_detect_portrait_masks(core: &AppCore, args: Value) -> Result<Value, ToolRpcError> {
    let input: DetectMasksArgs =
        serde_json::from_value(args).map_err(|e| ToolRpcError::invalid_params(e.to_string()))?;
    if let Some(seeds) = &input.seeds {
        if seeds.len() > pc_lib::image::detect::MAX_SEED_POINTS {
            return Err(ToolRpcError::invalid_params(format!(
                "seeds may contain at most {} entries",
                pc_lib::image::detect::MAX_SEED_POINTS
            )));
        }
        for (i, s) in seeds.iter().enumerate() {
            if !s.x.is_finite()
                || !s.y.is_finite()
                || !(0.0..=1.0).contains(&s.x)
                || !(0.0..=1.0).contains(&s.y)
            {
                return Err(ToolRpcError::invalid_params(format!(
                    "seeds[{i}] coordinates must be in [0, 1]"
                )));
            }
        }
    }
    if let Some(intensity) = input.intensity
        && (!intensity.is_finite() || !(0.0..=100.0).contains(&intensity))
    {
        return Err(ToolRpcError::invalid_params(
            "intensity must be finite in 0..=100",
        ));
    }
    let req = DetectMasksRequest {
        scan_id: input.scan_id,
        photo_id: input.photo_id,
        target: input.target,
        ops_before: None,
        seeds: input.seeds,
        face_indices: input.face_indices,
        intensity: input.intensity,
        style: input.style,
    };
    match core.detect_portrait_masks(req) {
        Ok(resp) => Ok(ok_json(serde_json::to_value(resp).unwrap_or(Value::Null))),
        Err(e) => Ok(err_fs(e)),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnalyzeQualityArgs {
    scan_id: String,
    photo_ids: Vec<String>,
}

fn tool_analyze_portrait_quality(core: &AppCore, args: Value) -> Result<Value, ToolRpcError> {
    let input: AnalyzeQualityArgs =
        serde_json::from_value(args).map_err(|e| ToolRpcError::invalid_params(e.to_string()))?;
    let max = pc_lib::image::detect::quality::MAX_QUALITY_BATCH;
    if input.photo_ids.is_empty() || input.photo_ids.len() > max {
        return Err(ToolRpcError::invalid_params(format!(
            "photoIds must contain between 1 and {max} entries"
        )));
    }
    let req = AnalyzeQualityRequest {
        scan_id: input.scan_id,
        photo_ids: input.photo_ids,
    };
    match core.analyze_portrait_quality(req) {
        Ok(resp) => Ok(ok_json(serde_json::to_value(resp).unwrap_or(Value::Null))),
        Err(e) => Ok(err_fs(e)),
    }
}

// ---- Writable tools ------------------------------------------------------------------------

fn tool_set_photo_tags(core: &AppCore, args: Value) -> Result<Value, ToolRpcError> {
    let obj = args
        .as_object()
        .ok_or_else(|| ToolRpcError::invalid_params("arguments must be an object"))?;
    let scan_id = obj
        .get("scanId")
        .and_then(Value::as_str)
        .ok_or_else(|| ToolRpcError::invalid_params("scanId is required"))?;
    let photo_ids: Vec<String> = serde_json::from_value(
        obj.get("photoIds")
            .cloned()
            .ok_or_else(|| ToolRpcError::invalid_params("photoIds is required"))?,
    )
    .map_err(|e| ToolRpcError::invalid_params(e.to_string()))?;
    if photo_ids.is_empty() {
        return Err(ToolRpcError::invalid_params("photoIds must not be empty"));
    }

    let rating = match obj.get("rating") {
        None => None,
        Some(v) => {
            let n = v
                .as_u64()
                .and_then(|n| u8::try_from(n).ok())
                .filter(|n| *n <= 5)
                .ok_or_else(|| ToolRpcError::invalid_params("rating must be integer 0..=5"))?;
            Some(n)
        }
    };
    let color = match obj.get("color") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(v) => {
            let parsed: ColorLabel = serde_json::from_value(v.clone())
                .map_err(|_| ToolRpcError::invalid_params("invalid color label"))?;
            Some(Some(parsed))
        }
    };
    let rejected = match obj.get("rejected") {
        None => None,
        Some(v) => Some(
            v.as_bool()
                .ok_or_else(|| ToolRpcError::invalid_params("rejected must be boolean"))?,
        ),
    };

    let patch = PhotoTagsPatch {
        rating,
        color,
        rejected,
    };
    match core.set_tags(scan_id, &photo_ids, patch) {
        Ok(states) => Ok(ok_json(json!({ "items": states }))),
        Err(e) => Ok(err_fs(e)),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateEditOpsArgs {
    scan_id: String,
    photo_id: String,
    action: EditOpAction,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum EditOpAction {
    Append {
        op: String,
        #[serde(default)]
        params: Value,
        label: Option<String>,
    },
    Update {
        id: String,
        params: Option<Value>,
        enabled: Option<bool>,
        label: Option<Option<String>>,
    },
    Delete {
        id: String,
    },
    #[serde(rename_all = "camelCase")]
    Reorder {
        ordered_ids: Vec<String>,
    },
    ReplaceAll {
        ops: Vec<EditOp>,
    },
    Reset,
}

fn next_op_id(existing: &[EditOp]) -> String {
    let used: HashSet<&str> = existing.iter().map(|o| o.id.as_str()).collect();
    for n in 1u64..100_000 {
        let candidate = format!("op_{n}");
        if !used.contains(candidate.as_str()) {
            return candidate;
        }
    }
    format!("op_{}", existing.len() + 1)
}

fn tool_update_edit_ops(core: &AppCore, args: Value) -> Result<Value, ToolRpcError> {
    let input: UpdateEditOpsArgs =
        serde_json::from_value(args).map_err(|e| ToolRpcError::invalid_params(e.to_string()))?;
    let current = match core.get_sidecar(&input.scan_id, &input.photo_id) {
        Ok(sc) => sc,
        Err(e) => return Ok(err_fs(e)),
    };
    let mut ops = current.ops;

    match input.action {
        EditOpAction::Append { op, params, label } => {
            if !params.is_object() && !params.is_null() {
                return Err(ToolRpcError::invalid_params("params must be a JSON object"));
            }
            let params_val = if params.is_null() { json!({}) } else { params };
            ops.push(EditOp {
                id: next_op_id(&ops),
                op,
                enabled: true,
                label,
                params: params_val,
                extra: Default::default(),
            });
        }
        EditOpAction::Update {
            id,
            params,
            enabled,
            label,
        } => {
            let Some(target) = ops.iter_mut().find(|o| o.id == id) else {
                return Ok(err_code(
                    FsErrorCode::InvalidSidecar,
                    format!("edit op id \"{id}\" not found"),
                ));
            };
            if let Some(p) = params {
                if !p.is_object() {
                    return Err(ToolRpcError::invalid_params("params must be a JSON object"));
                }
                target.params = p;
            }
            if let Some(en) = enabled {
                target.enabled = en;
            }
            if let Some(lbl) = label {
                target.label = lbl;
            }
        }
        EditOpAction::Delete { id } => {
            let before = ops.len();
            ops.retain(|o| o.id != id);
            if ops.len() == before {
                return Ok(err_code(
                    FsErrorCode::InvalidSidecar,
                    format!("edit op id \"{id}\" not found"),
                ));
            }
        }
        EditOpAction::Reorder { ordered_ids } => {
            if ordered_ids.len() != ops.len() {
                return Ok(err_code(
                    FsErrorCode::InvalidSidecar,
                    "orderedIds must contain every existing op id exactly once",
                ));
            }
            let mut by_id: HashMap<String, EditOp> =
                ops.into_iter().map(|o| (o.id.clone(), o)).collect();
            let mut reordered = Vec::with_capacity(ordered_ids.len());
            for id in ordered_ids {
                let Some(op) = by_id.remove(&id) else {
                    return Ok(err_code(
                        FsErrorCode::InvalidSidecar,
                        format!("orderedIds references unknown or duplicate id \"{id}\""),
                    ));
                };
                reordered.push(op);
            }
            ops = reordered;
        }
        EditOpAction::ReplaceAll { ops: new_ops } => {
            ops = new_ops;
        }
        EditOpAction::Reset => {
            // Preserve unknown forward-compatibility ops (A50).
            ops.retain(|o| parse_op(o).is_ok_and(|p| !p.kind.is_known()));
        }
    }

    match core.save_sidecar(&input.scan_id, &input.photo_id, ops, None) {
        Ok(saved) => Ok(ok_json(serde_json::to_value(saved).unwrap_or(Value::Null))),
        Err(e) => Ok(err_fs(e)),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateVariantArgs {
    scan_id: String,
    source_photo_id: String,
    from_photo_id: Option<String>,
    label: Option<String>,
    ops: Option<Vec<EditOpTemplate>>,
}

fn tool_create_variant(core: &AppCore, args: Value) -> Result<Value, ToolRpcError> {
    let input: CreateVariantArgs =
        serde_json::from_value(args).map_err(|e| ToolRpcError::invalid_params(e.to_string()))?;
    let mut created = match core.create_variant(
        &input.scan_id,
        &input.source_photo_id,
        input.from_photo_id.as_deref(),
        input.label,
    ) {
        Ok(c) => c,
        Err(e) => return Ok(err_fs(e)),
    };
    if let Some(ops) = input.ops
        && !ops.is_empty()
    {
        match core.batch_apply_ops(
            &input.scan_id,
            std::slice::from_ref(&created.entry.id),
            ops,
            BatchOpMode::ReplaceAll,
        ) {
            Ok(mut states) => {
                if let Some(st) = states.pop() {
                    created.entry.edit_hash = st.edit_hash.clone();
                    created.state = st;
                }
            }
            Err(e) => return Ok(err_fs(e)),
        }
    }
    Ok(ok_json(
        serde_json::to_value(created).unwrap_or(Value::Null),
    ))
}

fn tool_delete_variant(core: &AppCore, args: Value) -> Result<Value, ToolRpcError> {
    let input: PhotoIdArgs =
        serde_json::from_value(args).map_err(|e| ToolRpcError::invalid_params(e.to_string()))?;
    match core.delete_variant(&input.scan_id, &input.photo_id) {
        Ok(()) => Ok(ok_json(
            json!({ "deleted": true, "photoId": input.photo_id }),
        )),
        Err(e) => Ok(err_fs(e)),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PortraitProfileArgs {
    #[serde(default = "default_profile_target")]
    target: MaskTarget,
    #[serde(default)]
    style: PortraitStyle,
    #[serde(default = "default_profile_intensity")]
    intensity: f32,
}

fn default_profile_target() -> MaskTarget {
    MaskTarget::QuickPortrait
}

fn default_profile_intensity() -> f32 {
    60.0
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeadshotFramingArgs {
    #[serde(default)]
    preset: HeadshotPreset,
    #[serde(default = "default_headshot_eye_line")]
    eye_line: f32,
    #[serde(default = "default_headshot_face_scale")]
    face_scale: f32,
    #[serde(default = "default_true")]
    straighten: bool,
    #[serde(default)]
    dry_run: bool,
}

fn default_headshot_eye_line() -> f32 {
    0.36
}

fn default_headshot_face_scale() -> f32 {
    0.34
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SeriesMatchArgs {
    reference_photo_id: String,
    #[serde(default = "default_true")]
    match_exposure: bool,
    #[serde(default = "default_true")]
    match_white_balance: bool,
    #[serde(default = "default_series_strength")]
    strength: f32,
}

fn default_series_strength() -> f32 {
    85.0
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchApplyArgs {
    scan_id: String,
    photo_ids: Vec<String>,
    ops: Option<Vec<EditOpTemplate>>,
    preset: Option<String>,
    portrait_profile: Option<PortraitProfileArgs>,
    headshot_framing: Option<HeadshotFramingArgs>,
    series_match: Option<SeriesMatchArgs>,
    #[serde(default = "default_batch_mode")]
    mode: BatchOpMode,
}

fn default_batch_mode() -> BatchOpMode {
    BatchOpMode::ReplaceTypes
}

fn tool_batch_apply_ops(core: &AppCore, args: Value) -> Result<Value, ToolRpcError> {
    let input: BatchApplyArgs =
        serde_json::from_value(args).map_err(|e| ToolRpcError::invalid_params(e.to_string()))?;
    if input.photo_ids.is_empty() {
        return Err(ToolRpcError::invalid_params("photoIds must not be empty"));
    }
    let source_count = usize::from(input.ops.is_some())
        + usize::from(input.preset.is_some())
        + usize::from(input.portrait_profile.is_some())
        + usize::from(input.headshot_framing.is_some())
        + usize::from(input.series_match.is_some());
    if source_count != 1 {
        return Err(ToolRpcError::invalid_params(
            "specify exactly one of \"ops\", \"preset\", \"portraitProfile\", \"headshotFraming\", or \"seriesMatch\"",
        ));
    }
    if let Some(profile) = input.portrait_profile {
        let req = PortraitProfileRequest {
            scan_id: input.scan_id,
            photo_ids: input.photo_ids,
            target: profile.target,
            style: profile.style,
            intensity: profile.intensity,
        };
        return match core.apply_portrait_profile(req) {
            Ok(res) => Ok(ok_json(serde_json::to_value(res).unwrap_or(Value::Null))),
            Err(e) => Ok(err_fs(e)),
        };
    }
    if let Some(framing) = input.headshot_framing {
        let req = HeadshotFramingRequest {
            scan_id: input.scan_id,
            photo_ids: input.photo_ids,
            preset: framing.preset,
            eye_line: framing.eye_line,
            face_scale: framing.face_scale,
            straighten: framing.straighten,
            dry_run: framing.dry_run,
        };
        return match core.apply_headshot_framing(req) {
            Ok(res) => Ok(ok_json(serde_json::to_value(res).unwrap_or(Value::Null))),
            Err(e) => Ok(err_fs(e)),
        };
    }
    if let Some(series) = input.series_match {
        let req = SeriesMatchRequest {
            scan_id: input.scan_id,
            reference_photo_id: series.reference_photo_id,
            target_photo_ids: input.photo_ids,
            match_exposure: series.match_exposure,
            match_white_balance: series.match_white_balance,
            strength: series.strength,
        };
        return match core.match_series_look(req) {
            Ok(res) => Ok(ok_json(serde_json::to_value(res).unwrap_or(Value::Null))),
            Err(e) => Ok(err_fs(e)),
        };
    }
    let ops = match (input.ops, input.preset) {
        (Some(ops), None) => ops,
        (None, Some(slug)) => {
            let Some(found) = core.list_presets().into_iter().find(|p| p.slug == slug) else {
                return Ok(err_code(
                    FsErrorCode::NotFound,
                    format!("preset \"{slug}\" not found"),
                ));
            };
            found.ops
        }
        _ => unreachable!(),
    };
    match core.batch_apply_ops(&input.scan_id, &input.photo_ids, ops, input.mode) {
        Ok(items) => Ok(ok_json(json!({ "items": items }))),
        Err(e) => Ok(err_fs(e)),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportArgs {
    scan_id: String,
    photo_ids: Vec<String>,
    profile: Option<String>,
    format: Option<ExportFormat>,
    quality: Option<u8>,
    bit_depth: Option<u8>,
    max_side: Option<u32>,
    color_space: Option<ExportColorSpace>,
    keep_exif: Option<bool>,
    output_sharpen: Option<f32>,
    watermark: Option<WatermarkSpec>,
    #[serde(default = "default_subfolder")]
    subfolder: String,
    #[serde(default = "default_conflict")]
    conflict: ConflictPolicy,
    #[serde(default = "default_true")]
    exclude_rejected: bool,
}

fn default_true() -> bool {
    true
}
fn default_subfolder() -> String {
    "jpg-out".into()
}
fn default_conflict() -> ConflictPolicy {
    ConflictPolicy::Unique
}

fn tool_export_photos(core: &AppCore, args: Value) -> Result<Value, ToolRpcError> {
    let input: ExportArgs =
        serde_json::from_value(args).map_err(|e| ToolRpcError::invalid_params(e.to_string()))?;
    if input.photo_ids.is_empty() {
        return Err(ToolRpcError::invalid_params("photoIds must not be empty"));
    }
    if input.photo_ids.len() > MAX_EXPORT_BATCH {
        return Err(ToolRpcError::invalid_params(format!(
            "export_photos accepts at most {MAX_EXPORT_BATCH} photos per call"
        )));
    }

    let profile = match input.profile.as_deref() {
        Some(slug) => match core.find_export_profile(slug) {
            Some(p) => Some(p),
            None => {
                return Ok(err_code(
                    FsErrorCode::NotFound,
                    format!("export profile {slug:?} not found"),
                ));
            }
        },
        None => None,
    };

    // Filter out rejected items when `excludeRejected` is true (default).
    let mut effective_ids = Vec::with_capacity(input.photo_ids.len());
    let mut excluded_rejected = 0usize;
    for id in &input.photo_ids {
        if input.exclude_rejected {
            let sc = match core.get_sidecar(&input.scan_id, id) {
                Ok(s) => s,
                Err(e) => return Ok(err_fs(e)),
            };
            if sc.tags.rejected {
                excluded_rejected += 1;
                continue;
            }
        }
        effective_ids.push(id.clone());
    }

    if effective_ids.is_empty() {
        return Ok(ok_json(json!({
            "written": 0,
            "skipped": excluded_rejected,
            "failed": 0,
            "outputs": [],
            "errors": [],
            "durationMs": 0
        })));
    }

    let request = ExportRequest {
        scan_id: input.scan_id,
        photo_ids: effective_ids,
        format: input
            .format
            .or_else(|| profile.as_ref().map(|p| p.format))
            .unwrap_or(ExportFormat::Jpeg),
        quality: input
            .quality
            .or_else(|| profile.as_ref().map(|p| p.quality))
            .unwrap_or(90),
        bit_depth: input
            .bit_depth
            .or_else(|| profile.as_ref().and_then(|p| p.bit_depth)),
        max_side: input
            .max_side
            .or_else(|| profile.as_ref().and_then(|p| p.max_side)),
        color_space: input
            .color_space
            .or_else(|| profile.as_ref().map(|p| p.color_space))
            .unwrap_or(ExportColorSpace::Srgb),
        keep_exif: input
            .keep_exif
            .or_else(|| profile.as_ref().map(|p| p.keep_exif))
            .unwrap_or(true),
        destination: ExportDestination::Subfolder {
            name: input.subfolder,
        },
        conflict: input.conflict,
        name_template: profile.as_ref().and_then(|p| p.name_template.clone()),
        output_sharpen: input
            .output_sharpen
            .or_else(|| profile.as_ref().and_then(|p| p.output_sharpen)),
        watermark: input
            .watermark
            .or_else(|| profile.as_ref().and_then(|p| p.watermark.clone())),
    };

    let (tx, rx) = mpsc::channel();
    let listener = Listener::new(
        move |event| {
            let _ = tx.send(event);
        },
        || true,
    );
    if let Err(e) = core.export_photos(request, listener) {
        return Ok(err_fs(e));
    }

    let mut outputs: Vec<Value> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();
    let mut written = 0usize;
    let mut skipped = excluded_rejected;
    let mut failed = 0usize;
    let mut duration_ms = 0u64;

    for event in rx {
        match event {
            ExportEvent::FileDone {
                id, output_name, ..
            } => {
                outputs.push(json!({ "id": id, "outputName": output_name }));
            }
            ExportEvent::FileFailed { id, error, .. } => {
                errors.push(json!({
                    "id": id,
                    "code": error.code,
                    "message": error.message
                }));
            }
            ExportEvent::Done {
                written: w,
                skipped: s,
                failed: f,
                duration_ms: d,
                ..
            } => {
                written = w;
                skipped += s;
                failed = f;
                duration_ms = d;
                break;
            }
            ExportEvent::Cancelled { written: w } => {
                written = w;
                break;
            }
            ExportEvent::Started { .. } | ExportEvent::FileSkipped { .. } => {}
        }
    }

    Ok(ok_json(json!({
        "written": written,
        "skipped": skipped,
        "failed": failed,
        "outputs": outputs,
        "errors": errors,
        "durationMs": duration_ms
    })))
}
