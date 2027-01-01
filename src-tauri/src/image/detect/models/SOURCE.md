# Bundled ONNX Models for Local Portrait Detection (`A68`, `A86`)

Photo Commander embeds three small, permissively licensed ONNX models directly into `pc_lib` behind
the Cargo feature `face-detect` (default enabled for Desktop, Server and MCP). Inference runs 100%
locally and offline via pure-Rust `tract-onnx` — no network calls, no C++ runtime, no external
downloads.

## 1. YuNet Face Detector (`face_detection_yunet_2023mar.onnx`)

- **Upstream:** <https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet>
- **File:** `face_detection_yunet_2023mar.onnx` (232,589 bytes)
- **SHA-256:** `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4`
- **License:** MIT License (`LICENSE-YUNET`, Copyright (c) 2020 Shiqi Yu)
- **Role:** Multi-scale face bounding boxes + 5 facial keypoints (eyes, nose, mouth corners) for
  single portraits and group photos.

## 2. MediaPipe Face Mesh (`face_mesh_Nx3x192x192.onnx`)

- **Upstream:** <https://github.com/yakhyo/mediapipe-face-mesh-onnx/releases/tag/weights>
  (weights from Google MediaPipe `face_landmark.tflite`, <https://github.com/google-ai-edge/mediapipe>)
- **File:** `face_mesh_Nx3x192x192.onnx` (2,466,068 bytes)
- **SHA-256:** `3ca77cf59c18e4da0eccb46695bf604683fa564253e3385892981a5c274fb10f`
- **License:** Apache License 2.0 (`LICENSE-FACEMESH`, Google LLC / Yakhyokhuja Valikhujaev)
- **Role:** 468-point facial landmarks (inner/outer lip contours + left/right eye contours for
  open-mouth filtering and sclera reference estimation).

## 3. MediaPipe Selfie Segmentation (`selfie_segmentation.onnx`)

- **Upstream:** <https://huggingface.co/onnx-community/mediapipe_selfie_segmentation>
  (weights from Google MediaPipe `selfie_segmentation.tflite`, <https://github.com/google-ai-edge/mediapipe>)
- **File:** `selfie_segmentation.onnx` (462,352 bytes)
- **SHA-256:** `3241ac4ad8aa35bdaf33946776db29f7c283a413aa0b0dacb9483594b4531aad`
- **License:** Apache License 2.0 (`LICENSE-SELFIE-SEG`, Google LLC / onnx-community)
- **Role:** Local foreground/background alpha matte estimation (`256×256` input/output) for
  `MaskTarget::Subject`, `MaskTarget::Background` and `op: "portraitBokeh"` (`A86`).
