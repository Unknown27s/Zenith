# Zenith Live Workflows

**Connect a camera. Describe what to watch for and what to do. Turn that request into a visual workflow.**

Zenith Live Workflows is a planned SaaS product for continuous CCTV monitoring. Customers write a prompt to describe an event, customize the message they want to receive, and choose what should happen when the event is observed. An n8n-style drag-and-drop editor lets them review, edit, and test the workflow before turning it on.

> **Status:** The browser demo monitors a webcam, local file, or sample while the page is open. The full Zenith backend also runs saved-camera workflows in the background using short clips. Continuous tracking across clips and a general-purpose workflow runtime are planned.

## Use the workspace

Open **`/#live-workflows`** or choose **Live Workflows** in the Zenith sidebar. Select a node to edit its settings. Enable the webcam or select a local file or sample, then optionally mark a region in the video monitor. Set the motion threshold in **Motion trigger** and select **Run workflow**. The execution history in the open page shows evidence and alert decisions.

- **Try sample** runs the bundled clip with the default local motion settings. **Save draft** keeps browser settings locally; camera access, selected files, Gemini consent, and demo history are session-only.
- **Local motion check** detects pixel changes and shows a standard motion alert. It keeps monitoring the webcam while the page is open until stopped.
- **Gemini evidence review** sends a few timestamped stills only after a motion trigger and with the operator's consent. Set the visual criterion in **Evidence review** and the message instructions in **In-app alert**. A run handles up to three Gemini reviews. Google AI Studio keys stay on the server.
- **Automatic fallback:** If the primary Gemini key is missing or a review fails, the server tries the optional backup key for the same review. If neither key completes the review, the run switches to local motion alerts. History labels these events as unverified by Gemini, and the browser sends no more review requests until a new run. A valid Gemini result of `no_match` or `unclear` still produces no alert and does not trigger a retry.

To run the standalone FastAPI deployment locally:

```sh
npm ci
npm run build
python -m pip install -r requirements.txt
python -m uvicorn app:app --host 127.0.0.1 --port 8000
```

Open <http://127.0.0.1:8000/#live-workflows>. For real Gemini locally, add the server-only values from [.env.example](../.env.example) to a private `.env` and add `--env-file .env` to the final command. For hosted setup see [Vercel deployment](DEPLOYMENT.md#vercel-live-workflows-demo-and-workspace-frontend).

## Run a saved-camera workflow

Use the [full Zenith launcher](../HOW_TO_RUN.md), add a permitted source in **Cameras**, and select **Live Workflows → Saved cameras**. Select the camera, get a preview frame, and mark a zone with at least three points. In **Zone + dwell**, choose how long a tracked person must remain inside. **Schedule** can restrict capture to a daily window in the timezone you enter, including overnight. In **Send notification**, select configured Telegram or email recipients if you want alerts.

**Save draft** keeps the settings for that camera. **Publish & start** runs the reviewed version until you stop it, the server shuts down, or storage limits are reached. The page can close while the backend and worker remain running. Already-queued clips can finish after stopping. Matching clips, incidents and delivery states are saved; completed clips with no match and no detected frame gaps are discarded. Tracking resets between clips, so an event spanning a clip boundary can be missed. Workflows do not automatically restart with the server.

## What it looks like

> “Watch the loading-bay camera after 8 p.m. If someone stays inside the marked zone for more than 10 seconds, send our operations team a short Telegram message with the camera name, time, and a link to the evidence.”

The planned SaaS would draft this workflow:

```text
Loading-bay camera → After-hours zone trigger → Review event evidence
                   → Draft custom message → Send to operations
```

In the planned SaaS, the customer checks the zone, schedule, and recipient before publishing, and background monitoring continues after the dashboard closes. The browser demo shows the available subset: motion trigger, Gemini evidence review, and in-app alert.

## How it works

1. **Connect a camera.** Keep the three input types already in scope: RTSP/IP cameras, HTTPS HLS, and permitted YouTube Live feeds. For private RTSP cameras, the planned on-site connector keeps camera credentials on the local network.
2. **Watch continuously with a lightweight vision stage.** Sample frames and track what changes over time. The first version reuses Zenith’s detector, tracking, and motion logic to produce structured observations. A replaceable image-to-text model can later add short scene descriptions and attributes.
3. **Match the published trigger.** Turn the customer's prompt into a supported, testable condition such as a zone, object type, dwell time, or schedule. The matcher uses observations over time; one caption alone doesn't establish that an event occurred.
4. **Review only matching events.** A short rolling buffer preserves evidence from before, during, and after a match. Zenith's managed vision-language model (VLM) reviews the relevant frames or short clip and drafts the custom message. Camera name, timestamp, and evidence link come from Zenith's records.
5. **Run the configured action.** The first actions are saving an incident and sending an app, email, or Telegram notification. More integrations can be added as nodes. The published workflow determines what runs and who receives it; the model supplies the observation and draft wording.

## First release and later work

| Stage | Scope |
|---|---|
| **One-camera pilot** | Verify continuous tracking, reconnect behavior, rolling evidence, a prompt-defined zone trigger, and notification delivery through the existing outbox. |
| **Visual workflow MVP** | Add the drag-and-drop canvas, a small node palette, workflow drafts and versions, sample-clip testing, and run history. Use Zenith's managed VLM by default. |
| **Later** | Add optional customer-provided OpenAI-compatible vision endpoints, expand action integrations and camera capacity, and evaluate a Zenith-tuned image-to-text model. |

## Fast image-to-text research

**Benchmark Florence-2-base, FastVLM-0.5B, and SmolVLM 256M/500M before choosing a checkpoint.** Compare them with the existing detector on representative camera footage. Measure p95 latency for a complete observation, sustained throughput per camera, missed events, and false alerts per camera-day. Paper results help shortlist models; they don't establish Zenith's speed or accuracy.

Start with short outputs, sampled frames, and relevant crops. Test whether a smaller model or better frame selection meets the target before investing in fine-tuning or changing the model architecture.

- [Florence-2 paper](https://arxiv.org/abs/2311.06242) · [FastVLM paper and code](https://github.com/apple/ml-fastvlm) · [SmolVLM paper](https://arxiv.org/abs/2504.05299) — compact image-to-text candidates.
- [LAVAD](https://github.com/lucazanella/lavad) — research reference for combining frame descriptions over time.
- [StreamingVLM](https://arxiv.org/abs/2510.09608) — research reference for maintaining context across long streams.

## Project references

- [React Flow](https://github.com/xyflow/xyflow) for the workflow canvas; [n8n](https://github.com/n8n-io/n8n) as a UX reference.
- [MediaMTX](https://github.com/bluenviron/mediamtx) and [go2rtc](https://github.com/AlexxIT/go2rtc) as camera relay candidates; [Frigate](https://github.com/blakeblackshear/frigate) as a reference for continuous monitoring and event evidence.
- [Detailed implementation plan](CONTINUOUS_WORKFLOW_PLAN.md) for the architecture, model shortlist, GitHub research, and benchmark protocol.
- [Current Zenith README](../README.md) and [setup guide](../HOW_TO_RUN.md) for what runs today.
