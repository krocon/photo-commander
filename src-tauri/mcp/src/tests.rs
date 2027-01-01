use crate::config::{Action, Transport, parse_args};
use crate::http::standalone_router;
use crate::protocol::{McpHandler, PROTOCOL_VERSION, serve_stdio};
use crate::resources::{URI_FOLDER_INDEX_SCHEMA, URI_PRESETS, URI_SIDECAR_SCHEMA};
use axum::body::Body;
use axum::http::{Request, StatusCode};
use base64::Engine;
use http_body_util::BodyExt;
use pc_lib::app::{AppCore, Dirs, Options};
use pc_lib::library::Roots;
use pc_lib::model::EditOpTemplate;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tower::ServiceExt;

struct Fixture {
    _tmp: tempfile::TempDir,
    base: PathBuf,
    lib: PathBuf,
}

fn jpeg_bytes(w: u32, h: u32, r: u8, g: u8, b: u8) -> Vec<u8> {
    let img = ::image::ImageBuffer::from_fn(w, h, |x, y| {
        ::image::Rgb([
            r.wrapping_add((x * 3) as u8),
            g.wrapping_add((y * 5) as u8),
            b.wrapping_add((x + y) as u8),
        ])
    });
    let mut out = std::io::Cursor::new(Vec::new());
    img.write_to(&mut out, ::image::ImageFormat::Jpeg).unwrap();
    out.into_inner()
}

fn make_fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let base = fs::canonicalize(tmp.path()).unwrap();
    let lib = base.join("lib");
    fs::create_dir(&lib).unwrap();
    fs::create_dir(lib.join("sub")).unwrap();
    fs::write(lib.join("a.jpg"), jpeg_bytes(48, 32, 120, 80, 50)).unwrap();
    fs::write(lib.join("b.jpg"), jpeg_bytes(48, 32, 40, 140, 90)).unwrap();
    fs::write(lib.join("sub/c.jpg"), jpeg_bytes(48, 32, 70, 70, 180)).unwrap();
    Fixture {
        _tmp: tmp,
        base,
        lib,
    }
}

impl Fixture {
    fn core(&self, writable: bool) -> Arc<AppCore> {
        AppCore::new(
            Dirs {
                config: self.base.join("config"),
                cache: self.base.join("cache"),
            },
            Options {
                roots: Roots::Fixed(vec![self.lib.clone()]),
                max_scans: 8,
                writable,
            },
        )
    }
}

/// Drives an in-process MCP session over `tokio::io::duplex` streams (no subprocesses).
struct StdioHarness {
    writer: tokio::io::DuplexStream,
    reader: BufReader<tokio::io::DuplexStream>,
    next_id: i64,
    _task: tokio::task::JoinHandle<()>,
}

impl StdioHarness {
    fn start(core: Arc<AppCore>) -> Self {
        let (client_in, server_in) = tokio::io::duplex(256 * 1024);
        let (server_out, client_out) = tokio::io::duplex(256 * 1024);
        let handler = McpHandler::new(core);
        let task = tokio::spawn(async move {
            let _ = serve_stdio(handler, BufReader::new(server_in), server_out).await;
        });
        Self {
            writer: client_in,
            reader: BufReader::new(client_out),
            next_id: 1,
            _task: task,
        }
    }

    async fn notify(&mut self, method: &str, params: Value) {
        let msg = json!({ "jsonrpc": "2.0", "method": method, "params": params });
        let mut line = serde_json::to_string(&msg).unwrap();
        line.push('\n');
        self.writer.write_all(line.as_bytes()).await.unwrap();
        self.writer.flush().await.unwrap();
    }

    async fn request(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let mut line = serde_json::to_string(&msg).unwrap();
        line.push('\n');
        self.writer.write_all(line.as_bytes()).await.unwrap();
        self.writer.flush().await.unwrap();

        let mut resp = String::new();
        self.reader.read_line(&mut resp).await.unwrap();
        let parsed: Value = serde_json::from_str(&resp).unwrap();
        assert_eq!(parsed["id"], id);
        parsed
    }

    async fn call_tool(&mut self, name: &str, arguments: Value) -> Value {
        let resp = self
            .request(
                "tools/call",
                json!({ "name": name, "arguments": arguments }),
            )
            .await;
        assert!(resp.get("error").is_none(), "unexpected RPC error: {resp}");
        resp["result"].clone()
    }
}

#[tokio::test]
async fn handshake_resources_and_read_only_enforcement() {
    let fx = make_fixture();
    let core = fx.core(false);
    let mut mcp = StdioHarness::start(core);

    // 1. Handshake + notification (produces no reply) + ping
    let init = mcp
        .request(
            "initialize",
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "test-client", "version": "1.0" }
            }),
        )
        .await;
    assert_eq!(init["result"]["protocolVersion"], PROTOCOL_VERSION);
    assert_eq!(init["result"]["serverInfo"]["name"], "photo-commander-mcp");

    mcp.notify("notifications/initialized", json!({})).await;
    let ping = mcp.request("ping", json!({})).await;
    assert_eq!(ping["result"], json!({}));

    // 2. tools/list in read-only mode lists ONLY the 8 read-only tools (incl. detect_portrait_masks & analyze_portrait_quality, A69, A79)
    let listed = mcp.request("tools/list", json!({})).await;
    let names: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        vec![
            "list_roots",
            "list_folders",
            "list_photos",
            "get_photo_info",
            "get_photo_preview",
            "get_edit_ops",
            "detect_portrait_masks",
            "analyze_portrait_quality",
        ]
    );
    for tool in listed["result"]["tools"].as_array().unwrap() {
        assert_eq!(tool["annotations"]["readOnlyHint"], true);
        assert_eq!(tool["annotations"]["destructiveHint"], false);
    }

    // 3. resources/list & resources/read
    let res_list = mcp.request("resources/list", json!({})).await;
    let uris: Vec<&str> = res_list["result"]["resources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["uri"].as_str().unwrap())
        .collect();
    assert_eq!(
        uris,
        vec![URI_SIDECAR_SCHEMA, URI_FOLDER_INDEX_SCHEMA, URI_PRESETS]
    );

    let sc_schema = mcp
        .request("resources/read", json!({ "uri": URI_SIDECAR_SCHEMA }))
        .await;
    let sc_text = sc_schema["result"]["contents"][0]["text"].as_str().unwrap();
    let parsed_sc: Value = serde_json::from_str(sc_text).unwrap();
    assert_eq!(parsed_sc["title"], "Photo Commander Sidecar v1");

    let fi_schema = mcp
        .request("resources/read", json!({ "uri": URI_FOLDER_INDEX_SCHEMA }))
        .await;
    assert!(
        fi_schema["result"]["contents"][0]["text"]
            .as_str()
            .unwrap()
            .contains("folder-index-v1")
    );

    let presets_res = mcp
        .request("resources/read", json!({ "uri": URI_PRESETS }))
        .await;
    assert_eq!(presets_res["result"]["contents"][0]["text"], "[]");

    // 4. Read-only tools work end-to-end
    let roots = mcp.call_tool("list_roots", json!({})).await;
    assert_eq!(roots["structuredContent"]["writable"], false);
    assert_eq!(
        roots["structuredContent"]["roots"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let folders = mcp
        .call_tool("list_folders", json!({ "path": fx.lib.to_str().unwrap() }))
        .await;
    assert_eq!(folders["structuredContent"]["folders"][0]["name"], "sub");

    let photos = mcp
        .call_tool(
            "list_photos",
            json!({ "folder": fx.lib.to_str().unwrap(), "recursive": true }),
        )
        .await;
    assert_eq!(photos["structuredContent"]["total"], 3);
    let scan_id = photos["structuredContent"]["scanId"]
        .as_str()
        .unwrap()
        .to_owned();
    let photo_id = photos["structuredContent"]["photos"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let info = mcp
        .call_tool(
            "get_photo_info",
            json!({ "scanId": scan_id, "photoId": photo_id }),
        )
        .await;
    assert_eq!(info["structuredContent"]["info"]["width"], 48);
    assert_eq!(info["structuredContent"]["info"]["height"], 32);

    // Vision-ready preview returns valid Base64 JPEG
    let preview = mcp
        .call_tool(
            "get_photo_preview",
            json!({ "scanId": scan_id, "photoId": photo_id, "size": 256 }),
        )
        .await;
    let img_block = &preview["content"][0];
    assert_eq!(img_block["type"], "image");
    assert_eq!(img_block["mimeType"], "image/jpeg");
    let raw_jpg = base64::engine::general_purpose::STANDARD
        .decode(img_block["data"].as_str().unwrap())
        .unwrap();
    assert_eq!(&raw_jpg[..2], &[0xFF, 0xD8], "valid JPEG SOI header");

    // Read-only detect_portrait_masks succeeds with seeds and returns calibrated masked op (A69)
    let detected = mcp
        .call_tool(
            "detect_portrait_masks",
            json!({
                "scanId": scan_id,
                "photoId": photo_id,
                "target": "teeth",
                "seeds": [{ "x": 0.5, "y": 0.5 }]
            }),
        )
        .await;
    assert!(detected.get("isError").is_none(), "{detected}");
    assert_eq!(detected["structuredContent"]["method"], "seed");
    assert_eq!(
        detected["structuredContent"]["regions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(detected["structuredContent"]["suggestedOp"]["op"], "masked");
    assert_eq!(
        detected["structuredContent"]["suggestedOps"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // Read-only detect_portrait_masks also supports eyes & iris targets (Design 010 M1)
    let detected_eyes = mcp
        .call_tool(
            "detect_portrait_masks",
            json!({
                "scanId": scan_id,
                "photoId": photo_id,
                "target": "eyes",
                "seeds": [{ "x": 0.4, "y": 0.45 }, { "x": 0.6, "y": 0.45 }]
            }),
        )
        .await;
    assert!(detected_eyes.get("isError").is_none(), "{detected_eyes}");
    assert_eq!(detected_eyes["structuredContent"]["method"], "seed");
    assert_eq!(
        detected_eyes["structuredContent"]["suggestedOp"]["params"]["role"],
        "eyes"
    );

    let detected_iris = mcp
        .call_tool(
            "detect_portrait_masks",
            json!({
                "scanId": scan_id,
                "photoId": photo_id,
                "target": "iris",
                "seeds": [{ "x": 0.4, "y": 0.45 }]
            }),
        )
        .await;
    assert!(detected_iris.get("isError").is_none(), "{detected_iris}");
    assert_eq!(
        detected_iris["structuredContent"]["suggestedOp"]["params"]["retouchRole"],
        "iris"
    );

    // Read-only detect_portrait_masks also supports blemishes (spotHeal, Design 010 M2)
    let detected_blemishes = mcp
        .call_tool(
            "detect_portrait_masks",
            json!({
                "scanId": scan_id,
                "photoId": photo_id,
                "target": "blemishes",
                "seeds": [{ "x": 0.5, "y": 0.5 }]
            }),
        )
        .await;
    assert!(
        detected_blemishes.get("isError").is_none(),
        "{detected_blemishes}"
    );
    assert_eq!(detected_blemishes["structuredContent"]["method"], "seed");
    assert_eq!(
        detected_blemishes["structuredContent"]["suggestedOp"]["op"],
        "spotHeal"
    );

    // Read-only detect_portrait_masks also supports skin & underEyes (Design 010 M3)
    let detected_skin = mcp
        .call_tool(
            "detect_portrait_masks",
            json!({
                "scanId": scan_id,
                "photoId": photo_id,
                "target": "skin",
                "seeds": [{ "x": 0.5, "y": 0.5 }]
            }),
        )
        .await;
    assert!(detected_skin.get("isError").is_none(), "{detected_skin}");
    assert_eq!(
        detected_skin["structuredContent"]["suggestedOp"]["params"]["retouchRole"],
        "skin"
    );

    let detected_ue = mcp
        .call_tool(
            "detect_portrait_masks",
            json!({
                "scanId": scan_id,
                "photoId": photo_id,
                "target": "underEyes",
                "seeds": [{ "x": 0.4, "y": 0.5 }]
            }),
        )
        .await;
    assert!(detected_ue.get("isError").is_none(), "{detected_ue}");
    assert_eq!(
        detected_ue["structuredContent"]["suggestedOp"]["params"]["retouchRole"],
        "underEyes"
    );

    // Read-only detect_portrait_masks also supports wrinkles (Design 010 M4)
    let detected_wr = mcp
        .call_tool(
            "detect_portrait_masks",
            json!({
                "scanId": scan_id,
                "photoId": photo_id,
                "target": "wrinkles",
                "seeds": [{ "x": 0.5, "y": 0.35 }]
            }),
        )
        .await;
    assert!(detected_wr.get("isError").is_none(), "{detected_wr}");
    assert_eq!(
        detected_wr["structuredContent"]["suggestedOp"]["params"]["retouchRole"],
        "wrinkles"
    );
    assert_eq!(
        detected_wr["structuredContent"]["suggestedOp"]["params"]["ops"][0]["op"],
        "wrinkleReduce"
    );

    // Read-only detect_portrait_masks also supports faceContour (Design 010 M5)
    let detected_fc = mcp
        .call_tool(
            "detect_portrait_masks",
            json!({
                "scanId": scan_id,
                "photoId": photo_id,
                "target": "faceContour",
                "seeds": [{ "x": 0.5, "y": 0.5 }]
            }),
        )
        .await;
    assert!(detected_fc.get("isError").is_none(), "{detected_fc}");
    assert_eq!(
        detected_fc["structuredContent"]["suggestedOp"]["op"],
        "faceContour"
    );

    // Read-only detect_portrait_masks also supports lips, dodgeBurn, quickPortrait, beautySuite (Design 010 M6)
    let detected_lips = mcp
        .call_tool(
            "detect_portrait_masks",
            json!({
                "scanId": scan_id,
                "photoId": photo_id,
                "target": "lips",
                "seeds": [{ "x": 0.5, "y": 0.65 }],
                "intensity": 70
            }),
        )
        .await;
    assert!(detected_lips.get("isError").is_none(), "{detected_lips}");
    assert_eq!(
        detected_lips["structuredContent"]["suggestedOp"]["params"]["retouchRole"],
        "lips"
    );

    let detected_db = mcp
        .call_tool(
            "detect_portrait_masks",
            json!({
                "scanId": scan_id,
                "photoId": photo_id,
                "target": "dodgeBurn",
                "seeds": [{ "x": 0.5, "y": 0.5 }]
            }),
        )
        .await;
    assert!(detected_db.get("isError").is_none(), "{detected_db}");
    assert_eq!(
        detected_db["structuredContent"]["suggestedOps"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    let detected_suite = mcp
        .call_tool(
            "detect_portrait_masks",
            json!({
                "scanId": scan_id,
                "photoId": photo_id,
                "target": "beautySuite",
                "seeds": [{ "x": 0.5, "y": 0.5 }],
                "intensity": 75,
                "style": "studio"
            }),
        )
        .await;
    assert!(detected_suite.get("isError").is_none(), "{detected_suite}");
    assert!(
        detected_suite["structuredContent"]["suggestedOps"]
            .as_array()
            .unwrap()
            .len()
            >= 7
    );

    // Read-only zero-click detect_portrait_masks (without seeds) works automatically when
    // compiled with `face-detect` (M4) and reports `detection_unavailable` otherwise.
    let auto_detected = mcp
        .call_tool(
            "detect_portrait_masks",
            json!({
                "scanId": scan_id,
                "photoId": photo_id,
                "target": "teeth"
            }),
        )
        .await;
    #[cfg(feature = "face-detect")]
    {
        assert!(auto_detected.get("isError").is_none(), "{auto_detected}");
        assert_eq!(auto_detected["structuredContent"]["method"], "autoFace");
        assert!(auto_detected["structuredContent"]["regions"].is_array());
    }
    #[cfg(not(feature = "face-detect"))]
    {
        assert_eq!(auto_detected["isError"], true);
        assert_eq!(
            auto_detected["structuredContent"]["code"],
            "detection_unavailable"
        );
    }

    // Read-only analyze_portrait_quality works in read-only mode (A79).
    let quality_res = mcp
        .call_tool(
            "analyze_portrait_quality",
            json!({
                "scanId": scan_id,
                "photoIds": [photo_id]
            }),
        )
        .await;
    #[cfg(feature = "face-detect")]
    {
        assert!(quality_res.get("isError").is_none(), "{quality_res}");
        assert_eq!(
            quality_res["structuredContent"]["items"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            quality_res["structuredContent"]["items"][0]["photoId"],
            photo_id
        );
    }
    #[cfg(not(feature = "face-detect"))]
    {
        assert_eq!(quality_res["isError"], true);
        assert_eq!(
            quality_res["structuredContent"]["code"],
            "detection_unavailable"
        );
    }

    // 5. Direct calls to all 6 write tools are refused with `read_only`
    for (tool, args) in [
        (
            "set_photo_tags",
            json!({ "scanId": scan_id, "photoIds": [photo_id], "rating": 5 }),
        ),
        (
            "update_edit_ops",
            json!({ "scanId": scan_id, "photoId": photo_id, "action": { "kind": "reset" } }),
        ),
        (
            "create_variant",
            json!({ "scanId": scan_id, "sourcePhotoId": photo_id }),
        ),
        (
            "delete_variant",
            json!({ "scanId": scan_id, "photoId": photo_id }),
        ),
        (
            "batch_apply_ops",
            json!({ "scanId": scan_id, "photoIds": [photo_id], "ops": [] }),
        ),
        (
            "export_photos",
            json!({ "scanId": scan_id, "photoIds": [photo_id] }),
        ),
    ] {
        let res = mcp.call_tool(tool, args).await;
        assert_eq!(res["isError"], true, "{tool} should error in read-only");
        assert_eq!(res["structuredContent"]["code"], "read_only", "{tool}");
    }
}

#[tokio::test]
async fn writable_full_e2e_workflow_mid_chain_delete_export_and_original_protection() {
    let fx = make_fixture();
    let orig_a_bytes = fs::read(fx.lib.join("a.jpg")).unwrap();
    let orig_b_bytes = fs::read(fx.lib.join("b.jpg")).unwrap();

    let core = fx.core(true);
    // Seed a preset to verify `batch_apply_ops` by preset slug AND `photocommander://presets`
    core.save_preset(
        "Warm Punch",
        vec![EditOpTemplate {
            op: "whiteBalance".into(),
            enabled: true,
            label: None,
            params: json!({ "temperature": 25, "tint": 5 }),
        }],
    )
    .unwrap();

    let mut mcp = StdioHarness::start(core);

    // Writable tools/list exposes all 14 tools
    let listed = mcp.request("tools/list", json!({})).await;
    assert_eq!(listed["result"]["tools"].as_array().unwrap().len(), 14);

    // 1. list_photos
    let photos = mcp
        .call_tool("list_photos", json!({ "folder": fx.lib.to_str().unwrap() }))
        .await;
    assert_eq!(photos["structuredContent"]["total"], 2);
    let scan_id = photos["structuredContent"]["scanId"]
        .as_str()
        .unwrap()
        .to_owned();
    let list = photos["structuredContent"]["photos"].as_array().unwrap();
    let id_a = list.iter().find(|p| p["name"] == "a.jpg").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let id_b = list.iter().find(|p| p["name"] == "b.jpg").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // 2. set_photo_tags (stars, colour, rejected)
    let tagged_a = mcp
        .call_tool(
            "set_photo_tags",
            json!({ "scanId": scan_id, "photoIds": [id_a], "rating": 5, "color": "green" }),
        )
        .await;
    assert_eq!(
        tagged_a["structuredContent"]["items"][0]["tags"]["rating"],
        5
    );
    assert_eq!(
        tagged_a["structuredContent"]["items"][0]["tags"]["color"],
        "green"
    );

    let tagged_b = mcp
        .call_tool(
            "set_photo_tags",
            json!({ "scanId": scan_id, "photoIds": [id_b], "rejected": true }),
        )
        .await;
    assert_eq!(
        tagged_b["structuredContent"]["items"][0]["tags"]["rejected"],
        true
    );

    // Filtered list_photos reflects tags
    let high_rated = mcp
        .call_tool(
            "list_photos",
            json!({
                "folder": fx.lib.to_str().unwrap(),
                "minRating": 4,
                "colors": ["green"],
                "rejected": "hide"
            }),
        )
        .await;
    assert_eq!(high_rated["structuredContent"]["total"], 1);
    assert_eq!(high_rated["structuredContent"]["photos"][0]["id"], id_a);

    // 3. create_variant (.01.json)
    let created = mcp
        .call_tool(
            "create_variant",
            json!({ "scanId": scan_id, "sourcePhotoId": id_a, "label": "Dramatic Crop" }),
        )
        .await;
    let var_id = created["structuredContent"]["entry"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(created["structuredContent"]["entry"]["variant"], "01");
    assert!(fx.lib.join("a.jpg.01.json").is_file());

    // 4. update_edit_ops: append 3 ops (exposure, contrast, crop), then DELETE `contrast` MID-CHAIN!
    let s1 = mcp
        .call_tool(
            "update_edit_ops",
            json!({
                "scanId": scan_id,
                "photoId": var_id,
                "action": { "kind": "append", "op": "exposure", "params": { "ev": 1.2 } }
            }),
        )
        .await;
    let s2 = mcp
        .call_tool(
            "update_edit_ops",
            json!({
                "scanId": scan_id,
                "photoId": var_id,
                "action": { "kind": "append", "op": "contrast", "params": { "value": 40 } }
            }),
        )
        .await;
    let contrast_id = s2["structuredContent"]["ops"][1]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let _s3 = mcp
        .call_tool(
            "update_edit_ops",
            json!({
                "scanId": scan_id,
                "photoId": var_id,
                "action": {
                    "kind": "append",
                    "op": "crop",
                    "params": { "x": 0.1, "y": 0.1, "width": 0.8, "height": 0.8, "angle": 0 }
                }
            }),
        )
        .await;
    assert_eq!(s1["structuredContent"]["ops"].as_array().unwrap().len(), 1);

    // Delete middle op (`contrast`)
    let after_del = mcp
        .call_tool(
            "update_edit_ops",
            json!({
                "scanId": scan_id,
                "photoId": var_id,
                "action": { "kind": "delete", "id": contrast_id }
            }),
        )
        .await;
    let ops_after: Vec<&str> = after_del["structuredContent"]["ops"]
        .as_array()
        .unwrap()
        .iter()
        .map(|o| o["op"].as_str().unwrap())
        .collect();
    assert_eq!(ops_after, vec!["exposure", "crop"]);

    // 4b. Agent portrait mask workflow: detect_portrait_masks -> update_edit_ops(append) -> preview
    let detected_var = mcp
        .call_tool(
            "detect_portrait_masks",
            json!({
                "scanId": scan_id,
                "photoId": var_id,
                "target": "teeth",
                "seeds": [{ "x": 0.5, "y": 0.5 }]
            }),
        )
        .await;
    let suggested_params = detected_var["structuredContent"]["suggestedOp"]["params"].clone();
    let after_mask = mcp
        .call_tool(
            "update_edit_ops",
            json!({
                "scanId": scan_id,
                "photoId": var_id,
                "action": {
                    "kind": "append",
                    "op": "masked",
                    "label": "Teeth",
                    "params": suggested_params
                }
            }),
        )
        .await;
    assert!(after_mask.get("isError").is_none(), "{after_mask}");
    assert_eq!(after_mask["structuredContent"]["ops"][2]["op"], "masked");

    // Preview of edited variant differs from unedited preview
    let edited_prev = mcp
        .call_tool(
            "get_photo_preview",
            json!({ "scanId": scan_id, "photoId": var_id, "size": 256, "unedited": false }),
        )
        .await;
    let unedited_prev = mcp
        .call_tool(
            "get_photo_preview",
            json!({ "scanId": scan_id, "photoId": var_id, "size": 256, "unedited": true }),
        )
        .await;
    assert_ne!(
        edited_prev["content"][0]["data"], unedited_prev["content"][0]["data"],
        "edited preview should reflect exposure + crop"
    );

    // get_photo_info lists both original and variant siblings
    let var_info = mcp
        .call_tool(
            "get_photo_info",
            json!({ "scanId": scan_id, "photoId": var_id }),
        )
        .await;
    assert_eq!(
        var_info["structuredContent"]["variants"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    // 5. batch_apply_ops by preset slug onto base photo a
    let batch = mcp
        .call_tool(
            "batch_apply_ops",
            json!({
                "scanId": scan_id,
                "photoIds": [id_a],
                "preset": "warm-punch",
                "mode": "replaceTypes"
            }),
        )
        .await;
    assert_eq!(batch["structuredContent"]["items"][0]["opCount"], 1);

    // 5b. batch_apply_ops with seriesMatch (M3, A84) matches b.jpg to a.jpg without touching originals
    let series = mcp
        .call_tool(
            "batch_apply_ops",
            json!({
                "scanId": scan_id,
                "photoIds": [id_b],
                "seriesMatch": {
                    "referencePhotoId": id_a,
                    "matchExposure": true,
                    "matchWhiteBalance": true,
                    "strength": 90
                }
            }),
        )
        .await;
    assert!(series.get("isError").is_none(), "{series}");
    assert_eq!(series["structuredContent"]["applied"], 1);
    assert_eq!(series["structuredContent"]["skipped"], 0);

    // 5c. batch_apply_ops with headshotFraming dryRun (M3, A83) validates cleanly
    let framing = mcp
        .call_tool(
            "batch_apply_ops",
            json!({
                "scanId": scan_id,
                "photoIds": [id_a],
                "headshotFraming": {
                    "preset": "portrait4x5",
                    "eyeLine": 0.36,
                    "faceScale": 0.34,
                    "straighten": true,
                    "dryRun": true
                }
            }),
        )
        .await;
    #[cfg(feature = "face-detect")]
    assert!(framing.get("isError").is_none(), "{framing}");
    #[cfg(not(feature = "face-detect"))]
    assert_eq!(
        framing["structuredContent"]["code"],
        "detection_unavailable"
    );

    // 6. export_photos into subfolder `jpg-out` (default excludeRejected=true skips rejected b.jpg!)
    let exported = mcp
        .call_tool(
            "export_photos",
            json!({
                "scanId": scan_id,
                "photoIds": [id_a, var_id, id_b],
                "format": "jpeg",
                "quality": 90,
                "subfolder": "jpg-out"
            }),
        )
        .await;
    assert_eq!(exported["structuredContent"]["written"], 2);
    assert_eq!(exported["structuredContent"]["skipped"], 1);
    assert_eq!(exported["structuredContent"]["failed"], 0);
    assert!(fx.lib.join("jpg-out/a.jpg").is_file());
    assert!(fx.lib.join("jpg-out/a-dramatic-crop.jpg").is_file());
    assert!(!fx.lib.join("jpg-out/b.jpg").exists());

    // 7. delete_variant succeeds on `.01.json`, REFUSES original `a.jpg`!
    let del_orig = mcp
        .call_tool(
            "delete_variant",
            json!({ "scanId": scan_id, "photoId": id_a }),
        )
        .await;
    assert_eq!(del_orig["isError"], true);
    assert_eq!(del_orig["structuredContent"]["code"], "unknown_variant");

    let del_var = mcp
        .call_tool(
            "delete_variant",
            json!({ "scanId": scan_id, "photoId": var_id }),
        )
        .await;
    assert_eq!(del_var["structuredContent"]["deleted"], true);
    assert!(!fx.lib.join("a.jpg.01.json").exists());

    // Originals are 100% bit-identical after the entire workflow (A46)
    assert_eq!(fs::read(fx.lib.join("a.jpg")).unwrap(), orig_a_bytes);
    assert_eq!(fs::read(fx.lib.join("b.jpg")).unwrap(), orig_b_bytes);
}

#[tokio::test]
async fn security_cli_paths_symlinks_overlaps_and_http_guard() {
    let fx = make_fixture();
    let outside = fx.base.join("secret");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("priv.jpg"), jpeg_bytes(16, 16, 1, 2, 3)).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, fx.lib.join("escape")).unwrap();

    // CLI fail-closed checks
    let env_none = |_: &str| None;
    assert!(parse_args(&[], &env_none).is_err(), "missing roots fails");
    assert!(
        parse_args(&["--roots".into(), "relative/path".into()], &env_none).is_err(),
        "relative root fails"
    );
    let traversal = fx.lib.join("..").join("etc").to_str().unwrap().to_owned();
    assert!(
        parse_args(&["--roots".into(), traversal], &env_none).is_err(),
        ".. traversal fails"
    );
    // Overlapping config-dir / cache-dir fails (A38)
    let lib_s = fx.lib.to_str().unwrap().to_owned();
    let overlap_cfg = fx.lib.join(".config").to_str().unwrap().to_owned();
    let err = parse_args(
        &[
            "--roots".into(),
            lib_s.clone(),
            "--config-dir".into(),
            overlap_cfg,
        ],
        &env_none,
    )
    .unwrap_err();
    assert!(err.contains("overlap"), "{err}");

    // Symlink config-dir hiding overlap also fails
    #[cfg(unix)]
    {
        let link_cfg = fx.base.join("cfg_link");
        std::os::unix::fs::symlink(&fx.lib, &link_cfg).unwrap();
        let err_link = parse_args(
            &[
                "--roots".into(),
                lib_s.clone(),
                "--config-dir".into(),
                link_cfg.to_str().unwrap().to_owned(),
            ],
            &env_none,
        )
        .unwrap_err();
        assert!(err_link.contains("overlap"), "{err_link}");
    }

    // Valid env-based config defaults to read-only stdio
    let mut env: HashMap<String, String> = HashMap::new();
    env.insert("PC_PHOTOS_ROOTS".into(), lib_s.clone());
    env.insert(
        "PC_CONFIG_DIR".into(),
        fx.base.join("cfg").to_str().unwrap().to_owned(),
    );
    let Action::Run(cfg) = parse_args(&[], &|k| env.get(k).cloned()).unwrap() else {
        panic!("expected Action::Run");
    };
    assert!(!cfg.writable);
    assert_eq!(cfg.transport, Transport::Stdio);

    // MCP runtime refuses paths outside roots & symlink folder escape
    let mut mcp = StdioHarness::start(fx.core(false));
    let outside_res = mcp
        .call_tool(
            "list_photos",
            json!({ "folder": outside.to_str().unwrap() }),
        )
        .await;
    assert_eq!(outside_res["isError"], true);
    assert_eq!(outside_res["structuredContent"]["code"], "outside_library");

    #[cfg(unix)]
    {
        let symlink_res = mcp
            .call_tool(
                "list_photos",
                json!({ "folder": fx.lib.join("escape").to_str().unwrap() }),
            )
            .await;
        assert_eq!(symlink_res["isError"], true);
    }

    // Standalone HTTP `/mcp`: rejects foreign Host/Origin, allows localhost JSON
    let router = standalone_router(McpHandler::new(fx.core(false)));
    let evil = Request::post("/mcp")
        .header("host", "evil.example.com")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#))
        .unwrap();
    let resp = router.clone().oneshot(evil).await.unwrap();
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    let ok_req = Request::post("/mcp")
        .header("host", "127.0.0.1:8765")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"jsonrpc":"2.0","id":7,"method":"ping"}"#))
        .unwrap();
    let resp = router.oneshot(ok_req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = resp.into_body().collect().await.unwrap().to_bytes();
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["id"], 7);
    assert_eq!(v["result"], json!({}));
}
