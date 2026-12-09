# Continuous live-video + n8n-style workflow product plan

**Status:** agreed design direction (2026-12-05). This builds on the current Zenith base
(`README.md`, `Team_Zenith_CCTV_SaaS_Architecture.md`) but is a new runtime layer, not an
extension of the one-shot `worker.py` analysis loop.

## 1. Product goal

A SaaS where:

1. A customer links their CCTV camera using the three existing connection types.
2. The customer writes a **prompt** describing what to watch for, plus the **message/notification**
   they want and the **task** to perform.
3. Our fast image-to-text stage continuously turns sampled frames into a structured scene
   description.
4. A trigger matcher decides when the live scene matches the customer's request.
5. On a match we freeze a bounded clip (before / during / after), send it to a VLM, and the VLM
   **drafts the message** and proposes parameters for the configured task.
6. A whitelisted action executor performs the task (notify, webhook, report, tag, etc.).

## 2. Confirmed decisions

- Camera connections: keep the existing three; no redesign needed.
- We **offer a managed VLM by default**; customers can link their own API later.
- We **do not have an image-to-text model yet**; the plan is to post-train/fine-tune an
  open-source model later.
- Customer VLM API format: **OpenAI-compatible**, added **later**.
- The customer says what the AI should do **in the prompt** — prompts must compile into
  executable task graphs.

## 3. Core design move: interfaces now, implementations later

Because the model and BYOK are future work, nothing customer-facing may depend on a specific
checkpoint or provider:

- `SceneDescriptor.describe(frames) -> SceneDescription`
  - Now: `YoloSceneDescriptor` reuses YOLO26 + ByteTrack + motion from `backend/worker.py`.
  - Later: your fine-tuned open VLM behind the same interface.
- `VLMProvider.complete(messages) -> dict`
  - Now: `ManagedVLM`.
  - Later: `OpenAICompatibleVLM` (customer `base_url` + key + `/v1/chat/completions`).

Workflows are compiled against these interfaces, so swapping model/provider later changes no
customer workflow.

## 4. Architecture

```mermaid
flowchart LR
  CAM[Camera · existing 3 connections] --> SESS[Stream session + rolling 15-30s frame buffer]
  SESS --> SD[SceneDescriptor · baseline YOLO now / fine-tuned model later]
  PROMPT[Customer prompt + message + task] --> COMPILE[Intent compiler · WatchSpec + MessageSpec + ActionPlan]
  SD --> MATCH{Trigger matcher · rules + meaning + dwell}
  COMPILE --> MATCH
  MATCH -- no --> SESS
  MATCH -- yes --> WIN[Freeze clip · before + during + after]
  WIN --> VLM[ManagedVLM now · BYOK OpenAI-compatible later]
  COMPILE --> VLM
  VLM --> JSON[Strict JSON draft + evidence frame IDs]
  JSON --> MSG[Message composer · database facts + model wording]
  MSG --> ACT[Action executor · node whitelist + approval tiers]
  ACT --> USER[Customer]
  MATCH -. confirmed/dismissed events .-> DATA[Training data flywheel]
```

## 5. Contracts

### SceneDescription
```json
{"frame_ts": 1712.4,
 "objects": [{"label":"person","box":[0.2,0.3,0.4,0.8],"track_id":7,
             "zone":"gate-1","attrs":{"shirt_color":"red"},"confidence":0.82}],
 "motion": true,
 "caption": "person in red shirt at gate"}
```
Baseline YOLO fills `label`, `box`, `track_id`, `zone`, `motion`; `attrs` and `caption` can be
empty/sparse until the fine-tuned model exists. The matcher works at both levels.

### WatchSpec + MessageSpec + ActionPlan
Compiled **once**, shown to the customer for review, and versioned (same propose → confirm UX
as the current Studio).
```json
{"conditions":{"objects":["person"],"attributes":{"shirt_color":"red"},
               "zone":"gate-1","dwell_s":2,"time_window":"22:00-06:00"},
 "message_spec":{"tone":"brief alert","include":["camera","time","evidence"]},
 "actions":[{"node":"notify","channel":"telegram","chat":"..."}]}
```

### VLM result
Extend the existing `VisionInterpretation` (`backend/schemas.py:186-192`):
```json
{"observed":"...","supports_trigger":true,
 "evidence_frame_ids":["before.jpg","during.jpg"],
 "draft_message":"...","confidence":0.9,"limitations":"..."}
```
The final message is assembled deterministically: camera name, timestamp, evidence link and rule
text come from our database, never from the model.

## 6. User-defined tasks: flexible but safe

- The compiler maps the prompt's task onto **registered nodes**: `notify`, `webhook`, `report`,
  `tag`, `create_incident`, `schedule`, `wait`, `condition`.
- If no node fits, offer a generic HTTP/Webhook node — that covers "any task" in the customer's
  systems without giving the AI arbitrary power.
- The VLM only fills **validated parameters** for a node the customer already placed. It never
  calls tools directly or executes code.
- Two tiers: **auto** (log, tag, internal notify) and **approval-required** (external messages,
  camera control). Configurable per workflow.

## 7. Training data flywheel for the future model

1. Save every trigger window plus random negative windows with the original frames and the
   `WatchSpec` version.
2. Customer confirm/dismiss decisions become labels (the base already has incident
   acknowledgement and crossing corrections).
3. Fine-tune a small open VLM with LoRA to emit exactly `SceneDescription`. Keep the base
   architecture stable; change weights and output schema, not the contract.
4. Evaluate per camera: false alerts/day, trigger precision/recall, p95 latency — not caption
   quality alone. Compare against the YOLO baseline.
5. Roll out per camera: shadow → advisory → active, keeping the old descriptor as fallback.

## 8. File-by-file implementation plan

### Backend — new modules
- `backend/scene.py` — `SceneDescriptor` interface + `YoloSceneDescriptor`
- `backend/intents.py` — prompt compiler (extend `backend/proposal.py`)
- `backend/matching.py` — deterministic + semantic trigger matcher, dwell/hysteresis/cooldown
- `backend/providers.py` — `VLMProvider`, `ManagedVLM`, later `OpenAICompatibleVLM`
- `backend/workflows.py` + `backend/nodes/` — DAG engine and node registry
- `backend/streams.py` — persistent `StreamSession` and rolling ring buffer (upgrade
  `backend/camera.py`)

### Backend — DB tables (`backend/db.py`)
`Workflow`, `WorkflowVersion`, `Execution`, `ExecutionStep`, `StreamSession`, `Trigger`,
`Credential` (encrypted, tenant-scoped).

### Backend — endpoints (`backend/main.py`)
`/api/workflows`, `/api/workflows/{id}/test-run`, `/api/executions`, `/api/streams`,
`/api/credentials`, `/api/nodes`.

### Frontend
- Add `@xyflow/react` + `zustand` (no graph/DnD/state library exists today).
- New `src/features/workflows/`: `WorkflowEditor`, `NodePalette`, `NodeInspector`,
  `ExecutionPanel`, `LiveConsole`, plus node catalog definitions.
- Add `workflows` to all three nav maps: `App.tsx:35-46`, `Header.tsx:10-21`,
  `Sidebar.tsx:21-36`.
- Keep the current Studio as "simple mode" that compiles into a one-workflow graph.

## 9. Build order

| Phase | Deliverable |
|---|---|
| 0 — Contracts | `SceneDescription`, `WatchSpec`, `VLMProvider` interfaces; trigger matcher; tests |
| 1 — Working loop | Continuous stream session + rolling buffer → baseline descriptor → matcher → managed VLM → message composer → existing notification outbox. One camera. |
| 2 — Editor | Intent-compiler UI + React Flow editor + 8–10 nodes + test-run + execution history |
| 3 — Later | BYOK OpenAI-compatible credentials and budgets; fine-tuned descriptor; training flywheel |
| 4 — Harden | Multi-tenant approvals, watchdog, retention, observability, cost metering |

## 10. Constraints carried over from the base

- Current live capture is bounded ~5 s clips; captures and preview state are in-process
  (`backend/camera.py:17-22`, `backend/live_preview.py:11-14`) — must become persistent sessions.
- Current `Rule` is one flat object per run/camera with `confirmed: Literal[True]` and
  `extra='forbid'` (`backend/schemas.py:7-31`) — no graph/branching exists.
- Current vision provider is global env-based (`backend/vision.py:35-61`, `config.py:70-85`) —
  needs tenant-scoped credentials, consent and budgets before BYOK.
- No test framework exists; add `pytest` + Vitest/Playwright + CI before rewriting core logic.

## 11. Reference GitHub projects (researched 2026-12-05)

### UI / workflow canvas
| Project | License | Use here |
|---|---|---|
| [`xyflow/xyflow`](https://github.com/xyflow/xyflow) — React Flow (`@xyflow/react`, v13) | MIT | The node editor. Custom nodes with `Handle` source/target, `addEdge`, `useNodesState`/`useEdgesState`, Background/MiniMap/Controls; built-in zoom/pan/selection; uses Zustand internally. Attribution is a support expectation, not a legal requirement. |
| [`n8n-io/n8n`](https://github.com/n8n-io/n8n) | **Sustainable Use License (fair-code), not OSS** | **Design reference only.** Its own FAQ says a SaaS that lets external users create/configure workflows needs a commercial/Embed licence — even through a custom UI or API. Do not embed it as the customer-facing editor. |

### Streaming / NVR (reference or adopt)
| Project | License | Use here |
|---|---|---|
| [`blakeblackshear/frigate`](https://github.com/blakeblackshear/frigate) | MIT (code; brand/trademarks excluded) | Best reference for the continuous layer: RTSP ingest, cheap motion pre-filter before detection (default 5 FPS detect), zones/tracking, recorded segments with retention, MQTT event exit, WebRTC/MSE live view, restream to reduce camera connections. Copy the *patterns*, not the whole NVR. |
| [`bluenviron/mediamtx`](https://github.com/bluenviron/mediamtx) | MIT | Media router: publish/read RTSP, RTMP, HLS, WebRTC, SRT; auto protocol conversion, recording/playback, auth, control API, Prometheus metrics, hooks. Use to normalize our three camera inputs into one internal stream. |
| [`AlexxIT/go2rtc`](https://github.com/AlexxIT/go2rtc) | MIT | Zero-dependency restreamer (RTSP/WebRTC/HLS/MSE, HTTP API to add streams). Good for low-latency live view and making one camera connection serve detection + UI. Bundled in Frigate. |

### Durable orchestration / agents
| Project | License | Use here |
|---|---|---|
| [`temporalio/temporal`](https://github.com/temporalio/temporal) + [`temporalio/sdk-python`](https://github.com/temporalio/sdk-python) | MIT | Candidate engine for `Execution`/`ExecutionStep`: durable event history, replay after crash, activity retries/timeouts, timers, schedules. Caveat: workflow code must be deterministic (no threads/random/network I/O inside workflow code); put ML/API calls in activities. |
| [`langchain-ai/langgraph`](https://github.com/langchain-ai/langgraph) | MIT | Candidate for the AI/agent node layer: graphs of shared state with checkpoints, human-in-the-loop interrupts, streaming, and a mix of deterministic + LLM-driven nodes. Keep raw frame processing out of it. |

### Event bus
| Project | License / nature | Use here |
|---|---|---|
| NATS + JetStream | OSS (Go, single binary) | Recommended default: durable streams with replay, ack, built-in backpressure, small operational footprint. |
| Redis Streams | OSS | Simpler if Redis is already in the stack; consumer groups, PEL; weaker default durability. |
| Kafka | OSS | Only at large scale; heaviest operations. |

### Model gateway, serving and fine-tuning
| Project | License | Use here |
|---|---|---|
| [`BerriAI/litellm`](https://github.com/BerriAI/litellm) | OSS gateway/SDK MIT; enterprise features commercial | Put behind `VLMProvider`: one OpenAI-compatible endpoint, 100+ providers, virtual keys, budgets, rate limits, spend tracking, fallbacks. Directly solves per-tenant BYOK + cost control. Verify the exact LICENSE scope before shipping. |
| [`vllm-project/vllm`](https://github.com/vllm-project/vllm) | Apache-2.0 | Serve our future fine-tuned image-to-text/VLM with an OpenAI-compatible `/v1/chat/completions` API, structured outputs and multi-LoRA — same interface as BYOK providers. Note: its standalone `/invocations` endpoint is not covered by `--api-key`; put it behind a reverse proxy. |
| [`hiyouga/LLaMA-Factory`](https://github.com/hiyouga/LLaMA-Factory) | Apache-2.0 | Post-train/fine-tune our own open VLM (e.g. Qwen2.5-VL) with LoRA/QLoRA, CLI/Web UI, multimodal SFT; can serve via vLLM with an OpenAI-style API. Base model weights carry their own licences. |

### Recommended shortlist

- **Editor:** `@xyflow/react` + Zustand
- **Streaming:** MediaMTX or go2rtc at the edge; Frigate as the design reference for sessions/retention/watchdog
- **Execution:** Temporal for durable workflow runs; LangGraph only for AI decision nodes
- **Events:** NATS JetStream
- **LLM/VLM:** LiteLLM gateway (BYOK + budgets) → managed provider or vLLM-served fine-tuned model
- **Training:** LLaMA-Factory + vLLM
- **n8n:** reference only — commercial licence required for customer-built workflows

## 12. Fast image-to-text model + research papers (researched 2026-12-05)

The GitHub project research requested earlier is section 11 above. This section covers the
"our model must be fast" requirement and the papers behind the design.

### 12.1 Speed rule

A big VLM cannot caption every frame of every camera. General findings from the research:

- Latency is driven by **input tokens (image resolution / tiles) and output tokens**, often more
  than by parameter count. Constrain both: small fixed input (e.g. 384²–512² or detector crops),
  and a short structured output (~20–40 tokens), never a long free-form caption.
- Use **motion gating** (cheap OpenCV difference → only describe changed regions), like Frigate.
- Use **structured/constrained decoding** so the output is directly a `SceneDescription` JSON.
- **Batch + quantize** (INT8/FP8/4-bit, prefix caching, vLLM continuous batching) on one GPU.
- Keep the model behind `SceneDescriptor`; swap it without touching workflows.

Design target (hardware-dependent, to be measured — not a guarantee): a few FPS per camera at
p95 well below one second, with ≥1 camera sharing one GPU. Always measure on our own footage.

### 12.2 Candidate fast models for our own image-to-text stage

| Model | Size / license | Evidence from research | Fit |
|---|---|---|---|
| **Florence-2-base** ([paper](https://arxiv.org/abs/2311.06242), [HF](https://huggingface.co/microsoft/Florence-2-base)) | 0.23B; check checkpoint licence | Prompt tasks `<CAPTION>`, `<OD>`, `<OCR>` in one model; Roboflow measured **652 ms for 128 tokens on one L4** (~198 tok/s); large 0.77B = 1120 ms | **First candidate** — caption + detection + OCR with one tiny model; fine-tune to emit our JSON |
| **FastVLM-0.5B** ([paper](https://arxiv.org/abs/2412.13303), [repo](https://github.com/apple/ml-fastvlm)) | 0.5B; code and model licences must be checked separately | FastViTHD emits 4× fewer tokens than FastViT; **3.2× better TTFT** in LLaVA-1.5 setup and **85× faster TTFT** vs LLaVA-OneVision-0.5B at 1152²; iOS/macOS demo | Best when higher-resolution detail matters; good edge story |
| **SmolVLM-256M / 500M** ([paper](https://arxiv.org/abs/2504.05299), [repo](https://github.com/huggingface/smollm)) | 256M–500M, **Apache-2.0** | 256M uses <1 GB GPU memory; 93M SigLIP encoder; 81 visual tokens for 384²; handles short video; ONNX/WebGPU demos | Best for CPU/edge or many cameras; lower accuracy |
| **Qwen2.5-VL-3B-Instruct** ([HF](https://huggingface.co/Qwen/Qwen2.5-VL-3B-Instruct)) | 3B; check model licence | Dynamic FPS sampling for video, streamlined ViT; strong image/video benchmarks; measured ~1.05 s/image for a full caption on A100 in one paper | Higher-accuracy fallback / teacher for distillation |
| **Moondream 2** | ~1.8B; check licence | Reported ~2 s median on M2 with occasional empty outputs in a small independent benchmark; no batching | Fast interactive captioning, needs retry fallback |

Baseline shipped first is still `YoloSceneDescriptor` (YOLO26 Nano + ByteTrack + OpenCV motion)
from the current repo — no new ML dependency. Fine-tune one of the above later via LLaMA-Factory
with LoRA and serve via vLLM behind the same OpenAI-compatible interface.

### 12.3 Research papers most relevant to this product

| Paper | What it proves / how we use it |
|---|---|
| **LAVAD — Harnessing LLMs for Training-free Video Anomaly Detection** ([CVPR 2024](https://openaccess.thecvf.com/content/CVPR2024/html/Zanella_Harnessing_Large_Language_Models_for_Training-free_Video_Anomaly_Detection_CVPR_2024_paper.html), [code](https://github.com/lucazanella/lavad)) | Direct precedent for our idea: caption each frame → clean noisy captions with cross-modal similarity → LLM temporal summary + anomaly score. Best setting was a **10 s window with 10 sampled frames**; reached 85.36% AUC on XD-Violence. Adopt its caption-cleaning and window design; its BLIP-2/Llama-2-13B stack is too heavy for us — replace with our small descriptor + managed VLM. |
| **FastVLM** ([CVPR 2025](https://arxiv.org/abs/2412.13303)) | Fewer visual tokens via a hybrid encoder cuts TTFT dramatically; supports running on-device. Basis for a fast stage-1 encoder. |
| **Florence-2** ([CVPR 2024](https://arxiv.org/abs/2311.06242)) | One 0.23B model does captioning, detection, grounding and OCR from text prompts — exactly the structured scene description we need. |
| **SmolVLM** ([arXiv 2504.05299](https://arxiv.org/abs/2504.05299)) | Sub-1 GB inference footprint with video capability; shows small purpose-built VLMs beat naively shrunk large ones. |
| **StreamingVLM** ([ICLR 2026](https://arxiv.org/abs/2510.09608), [MIT page](https://hanlab.mit.edu/projects/streamingvlm)) | Real-time captioning for infinite streams: attention sinks + sliding KV window, trained with overlapped short chunks; **up to 8 FPS on one H100** and stable for >3 h. Direct reference for our rolling-buffer/context design; too large for stage 1 today. |
| **Flash-VStream** ([ICCV 2025](https://arxiv.org/abs/2506.23825), [Apache-2.0 code](https://github.com/IVGSZ/Flash-VStream)) | Flash Memory (compressed long-term context + detail augmentation) for real-time long-video QA. Reference for "memory over a stream" instead of re-reading whole clips. |
| **LiveVLM** ([arXiv 2505.15269](https://arxiv.org/html/2505.15269)) and **StreamForest** ([NeurIPS 2025](https://proceedings.neurips.cc/paper_files/paper/2025/file/6dd91fec726dbed8915a1fbadd91d1d2-Paper-Conference.pdf)) | Training-free KV-cache retrieval / persistent event memory for online video. Ideas for keeping trigger context without unbounded memory. |
| **A Survey on Efficient Vision-Language Models** ([arXiv 2504.09724](https://arxiv.org/html/2504.09724v3)) and **Empirical Recipes for Efficient and Compact VLMs** ([arXiv 2603.16987](https://arxiv.org/html/2603.16987v1)) | Catalogues token reduction, quantization, pruning/merging and profiling traps; use as the checklist when benchmarking our chosen model. |

Also keep the earlier base-doc references: **Holmes-VAD**, **Ultralytics ObjectCounter**,
**Kavach**, **Frigate tracked-object descriptions**, and **Connecting Vision and Emissions**.

### 12.4 Benchmark protocol before choosing the model

Run every candidate on 30–50 frames from our own camera clips with the same prompt and output cap:

1. p50 / p95 end-to-end latency per frame and achievable FPS per camera.
2. Valid `SceneDescription` JSON rate and average output tokens.
3. Trigger precision/recall and false alerts per day against human-labelled windows.
4. GPU memory and power; CPU-only fallback latency.
5. Compare against the YOLO baseline; ship only if it improves attributes (e.g. clothing colour,
   posture) without breaking the latency budget.

Keep the YOLO descriptor as the automatic fallback when the captioner is slow, unavailable or
returns invalid JSON.
