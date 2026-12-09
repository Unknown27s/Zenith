import { ArrowLeft, Play, Scan, Square, Video, Workflow } from 'lucide-react';
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import WorkflowCanvas, {steps, type StepId} from './WorkflowCanvas';
import { fullFrame, reviewEvidence, watchMotion, type Frame, type Region } from './monitor';
import CameraWorkflow from './CameraWorkflow';
import './live-workflows.css';

const example = 'A person is visible in the watched area.';
const defaultMessage = 'A short operations alert describing what was observed.';
const samplePath = '/examples/people-zone.webm';
const cameraNames = {sample: 'Pedestrian sample clip', file: 'Local video', webcam: 'Browser webcam'};
const maxGeminiReviews = 3;
type Source = keyof typeof cameraNames;
type Point = {x: number; y: number};
type Execution = {
  id: number; camera: string; frames: Frame[]; review: string; observation: string; alert?: string;
};
type Run = {
  abort: AbortController; sampler?: ReturnType<typeof watchMotion>;
  count: number; reviewing: boolean; ended: boolean; geminiFailure?: string;
};

function box(a: Point, b: Point): Region {
  return {x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y)};
}

function point(event: PointerEvent<HTMLElement>): Point {
  const rect = event.currentTarget.getBoundingClientRect();
  const clamp = (value: number) => Math.max(0, Math.min(1, value));
  return {x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height)};
}

const browserDraftKey = 'zenith.live-workflows.browser-draft';
type BrowserDraft = {
  condition: string; message: string; source: Source; region: Region;
  threshold: number; dwell: number; mode: 'replay' | 'gemini';
};

function readBrowserDraft(): Partial<BrowserDraft> {
  try {
    const draft: Partial<BrowserDraft> = JSON.parse(localStorage.getItem(browserDraftKey) ?? '{}');
    const r = draft.region;
    return {
      condition: typeof draft.condition === 'string' ? draft.condition.slice(0, 400) : undefined,
      message: typeof draft.message === 'string' ? draft.message.slice(0, 240) : undefined,
      source: draft.source === 'sample' || draft.source === 'file' ? draft.source : 'webcam',
      region: r && r.x >= 0 && r.y >= 0 && r.width >= .08 && r.height >= .08 &&
        r.x + r.width <= 1 && r.y + r.height <= 1 &&
        (r.width < 1 || r.height < 1) ? r : fullFrame,
      threshold: [0.012, 0.025, 0.07].some(value => value === draft.threshold) ? draft.threshold : undefined,
      dwell: [0.17, 0.5, 1].some(value => value === draft.dwell) ? draft.dwell : undefined,
      mode: draft.mode === 'gemini' ? 'gemini' : 'replay',
    };
  } catch {
    return {};
  }
}

function BrowserWorkflow() {
  const [savedDraft] = useState(readBrowserDraft);
  const [condition, setCondition] = useState(savedDraft.condition ?? example);
  const [message, setMessage] = useState(savedDraft.message ?? defaultMessage);
  const [source, setSource] = useState<Source>(savedDraft.source ?? 'webcam');
  const [file, setFile] = useState<File>();
  const [fileUrl, setFileUrl] = useState('');
  const [region, setRegion] = useState(savedDraft.region ?? fullFrame);
  const [drawing, setDrawing] = useState(false);
  const [draftRegion, setDraftRegion] = useState<Region | null>(null);
  const [threshold, setThreshold] = useState(savedDraft.threshold ?? 0.025);
  const [dwell, setDwell] = useState(savedDraft.dwell ?? 0.17);
  const [mode, setMode] = useState<'replay' | 'gemini'>(savedDraft.mode ?? 'replay');
  const [inspector, setInspector] = useState<StepId>('source');
  const [consent, setConsent] = useState(false);
  const [graphReady, setGraphReady] = useState(true);
  const [opening, setOpening] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [videoReady, setVideoReady] = useState(false);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState('Ready to start');
  const [error, setError] = useState('');
  const [history, setHistory] = useState<Execution[]>([]);
  const [draftNotice, setDraftNotice] = useState('');
  const [trySample, setTrySample] = useState(false);
  const [canvasVersion, setCanvasVersion] = useState(0);
  const corner = useRef<Point | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const cameraRequest = useRef(0);
  const run = useRef<Run | null>(null);
  const eventId = useRef(0);

  useEffect(() => {
    return () => {
      cameraRequest.current++;
      stream.current?.getTracks().forEach(track => track.stop());
      run.current?.abort.abort();
      run.current?.sampler?.();
      run.current = null;
    };
  }, []);

  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setFileUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  useEffect(() => {
    const video = videoRef.current;
    if (video && video.readyState >= 2) setVideoReady(true);
  }, [source, fileUrl]);

  function closeCamera() {
    stream.current?.getTracks().forEach(track => track.stop());
    stream.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setCameraOpen(false);
    setVideoReady(false);
  }

  async function openCamera() {
    const request = ++cameraRequest.current;
    setError('');
    setOpening(true);
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Webcam access requires HTTPS or localhost.');
      const camera = await navigator.mediaDevices.getUserMedia({video: true, audio: false});
      const video = videoRef.current;
      if (request !== cameraRequest.current || !video) {
        camera.getTracks().forEach(track => track.stop());
        return;
      }
      stream.current = camera;
      video.srcObject = camera;
      await video.play();
      if (request === cameraRequest.current) {
        setCameraOpen(true);
        setVideoReady(video.readyState >= 2);
      }
    } catch (failure) {
      if (request !== cameraRequest.current) return;
      closeCamera();
      setError(failure instanceof Error ? failure.message : 'The webcam could not be opened.');
    } finally {
      if (request === cameraRequest.current) setOpening(false);
    }
  }

  function finish(current: Run, text: string) {
    if (run.current !== current) return;
    run.current = null;
    current.abort.abort();
    current.sampler?.();
    videoRef.current?.pause();
    if (stream.current) closeCamera();
    setRunning(false);
    setStatus(text);
  }

  function endClip() {
    const current = run.current;
    if (!current) return;
    current.ended = true;
    current.sampler?.(true);
    if (!current.reviewing) {
      const summary = current.count ? 'Clip finished' : 'Clip finished · no motion trigger matched';
      finish(current, current.geminiFailure ? `${summary} · local fallback used` : summary);
    }
  }

  async function start() {
    const video = videoRef.current;
    if (!video || run.current || blocked) return;
    const current: Run = {abort: new AbortController(), count: 0, reviewing: false, ended: false};
    run.current = current;
    setRunning(true);
    setError('');
    setDrawing(false);
    setStatus('Starting video…');
    try {
      if (source !== 'webcam') video.currentTime = 0;
      await video.play();
      if (run.current !== current) return;
      setStatus('Watching for motion');
      current.sampler = watchMotion(video, region, threshold, dwell, frames => {
        void reviewTrigger(current, frames);
      }, () => {
        setError('The browser could not read frames from this source.');
        finish(current, 'Video sampling failed');
      });
    } catch (failure) {
      if (run.current !== current) return;
      setError(failure instanceof Error ? failure.message : 'The source could not be played.');
      finish(current, 'Video could not start');
    }
  }

  async function reviewTrigger(current: Run, frames: Frame[]) {
    if (run.current !== current || current.reviewing) return;
    current.reviewing = true;
    current.count++;
    const useGemini = mode === 'gemini' && !current.geminiFailure;
    setStatus(useGemini ? 'Reviewing motion with Gemini' : 'Motion detected');
    const entry: Execution = {id: ++eventId.current,
      camera: source === 'file' ? file?.name || cameraNames.file : cameraNames[source],
      frames, review: 'Local motion check', observation: 'Pixel changes crossed the configured motion threshold.'};
    if (useGemini) {
      try {
        const result = await reviewEvidence(condition.trim(), message.trim(), frames, current.abort.signal);
        entry.review = `${result.model} · ${result.verdict.replaceAll('_', ' ')}`;
        entry.observation = result.observation;
        if (result.verdict === 'match') entry.alert = result.draft;
      } catch (failure) {
        if (current.abort.signal.aborted) return;
        current.geminiFailure = failure instanceof Error ? failure.message : 'Gemini review failed.';
      }
    }
    if (run.current !== current) return;
    if (current.geminiFailure) {
      entry.review = 'Local fallback · Gemini unavailable';
      entry.observation = `${current.geminiFailure} ${entry.observation}`;
      entry.alert = 'Motion was detected. The requested condition was not verified by Gemini.';
    } else if (!useGemini) {
      entry.alert = 'Motion was detected in the watched area. Review the evidence frames.';
    }
    setHistory(items => [entry, ...items].slice(0, 8));
    current.reviewing = false;
    if (current.ended) {
      finish(current, current.geminiFailure ? 'Clip finished · local fallback used' : 'Clip finished');
    } else if (useGemini && !current.geminiFailure && current.count >= maxGeminiReviews) {
      finish(current, `Run finished · ${maxGeminiReviews} Gemini reviews completed`);
    } else {
      setStatus(current.geminiFailure ? 'Watching for motion · local fallback active' : 'Watching for motion');
    }
  }

  const blocked = !graphReady ? 'Connect all four workflow steps.' :
    source === 'webcam' && !cameraOpen ? 'Open the webcam to start monitoring.' :
    !videoReady ? 'Choose a video and wait for it to load.' :
    mode === 'gemini' && (!condition.trim() || !message.trim()) ? 'Add an event description and message instructions.' :
    mode === 'gemini' && !consent ? 'Allow sending evidence frames in Evidence review.' : '';
  const overlay = draftRegion ?? region;
  const step = steps.find(item => item.id === inspector)!;
  const sourceName = source === 'file' ? file?.name ?? 'No video selected' : cameraNames[source];

  useEffect(() => {
    if (!trySample || blocked || source !== 'sample' || mode !== 'replay') return;
    setTrySample(false);
    void start();
  }, [trySample, blocked, source, mode]);

  function runSample() {
    if (cameraOpen) closeCamera();
    if (source !== 'sample') setVideoReady(false);
    setSource('sample');
    setRegion(fullFrame);
    setThreshold(0.025);
    setDwell(0.17);
    setMode('replay');
    setConsent(false);
    setError('');
    setCanvasVersion(value => value + 1);
    setTrySample(true);
  }

  function saveDraft() {
    const draft: BrowserDraft = {condition, message, source, region: source === 'file' ? fullFrame : region,
      threshold, dwell, mode};
    try {
      localStorage.setItem(browserDraftKey, JSON.stringify(draft));
      setDraftNotice(source === 'file' ? 'Draft saved in this browser. Choose the local file again next time.' : 'Draft saved in this browser.');
    } catch {
      setDraftNotice('This browser did not allow saving the draft.');
    }
  }

  return <>
    <div className="lw-intro">
      <div>
        <h2>Browser session</h2>
        <p>Try a sample, use your webcam, or run a local clip.</p>
      </div>
      <div className="lw-run-controls">
        <button type="button" className="lw-button" disabled={running || opening || trySample} onClick={runSample}>Try sample</button>
        <button type="button" className="lw-button" disabled={running || opening} onClick={saveDraft}>Save draft</button>
        <span className="lw-pill lw-run-state" data-running={running}><span aria-hidden="true"/>{running ? 'Running' : 'Idle'}</span>
        {running ? <button type="button" className="lw-primary" onClick={() => { if (run.current) finish(run.current, 'Stopped'); }}>
          <Square size={15} aria-hidden="true"/> Stop workflow</button> :
          <button type="button" className="lw-primary" disabled={Boolean(blocked) || opening}
            aria-describedby="lw-run-status" onClick={() => void start()}>
            <Play size={16} aria-hidden="true"/> Run workflow</button>}
      </div>
    </div>
    {draftNotice && <p className="lw-state" role="status">{draftNotice}</p>}
    <div className="lw-editor">
      <WorkflowCanvas key={canvasVersion} onReady={setGraphReady} locked={running} activeStep={inspector} onInspect={setInspector}/>
      <section className="lw-card lw-settings" aria-labelledby="lw-config-title">
        <div className="lw-card-heading">
          <h2 id="lw-config-title">Node settings</h2>
        </div>
        <div className="lw-inspector-header" data-step={step.id}>
          <span className="lw-node-icon"><step.Icon size={18} aria-hidden="true"/></span>
          <div><h3>{step.label}</h3><p>{step.caption}</p></div>
        </div>
        <fieldset disabled={running || opening} aria-label={`${step.label} settings`}>
          {inspector === 'source' && <>
            <label>Video input
              <select value={source} onChange={event => {
                if (cameraOpen) closeCamera();
                setTrySample(false);
                setSource(event.target.value as Source);
                setVideoReady(false);
                setError('');
                setStatus('Ready to start');
                setDrawing(false);
                setRegion(fullFrame);
              }}>
                <option value="webcam">Browser webcam</option>
                <option value="file">Local video file</option>
                <option value="sample">Sample footage</option>
              </select>
            </label>
            {source === 'file' && <label>Choose a video
              <input type="file" accept="video/*" onChange={event => {
                const next = event.target.files?.[0];
                if (!next) return;
                if (next.size > 100 * 1024 * 1024) { setError('Choose a video under 100 MB.'); return; }
                setVideoReady(false);
                setError('');
                setStatus('Ready to start');
                setRegion(fullFrame);
                setFile(next);
              }}/>
            </label>}
            {source === 'webcam' && <button type="button" className="lw-button" onClick={cameraOpen ? closeCamera : () => void openCamera()}>
              {opening ? 'Waiting for permission…' : cameraOpen ? 'Close webcam' : 'Enable webcam'}
            </button>}
            <p className="lw-note">This workflow reads video in the browser. Saved network cameras are managed in <a href="#cameras">Cameras</a>.</p>
          </>}
          {inspector === 'motion' && <>
            <div className="lw-fields">
              <label>Motion sensitivity
                <select value={threshold} onChange={event => setThreshold(Number(event.target.value))}>
                  <option value={0.012}>High</option><option value={0.025}>Balanced</option><option value={0.07}>Low</option>
                </select>
              </label>
              <label>Minimum motion
                <select value={dwell} onChange={event => setDwell(Number(event.target.value))}>
                  <option value={0.17}>About 0.2 s</option><option value={0.5}>0.5 s</option><option value={1}>1 s</option>
                </select>
              </label>
            </div>
            <p className="lw-note">Monitoring the {region === fullFrame ? 'full frame' : 'marked region'}. Use the monitor to draw or reset the region.</p>
          </>}
          {inspector === 'review' && <>
            <label>Review mode
              <select value={mode} onChange={event => setMode(event.target.value === 'gemini' ? 'gemini' : 'replay')}>
                <option value="replay">Local motion check</option>
                <option value="gemini">Gemini evidence review</option>
              </select>
            </label>
            {mode === 'gemini' ? <>
              <label>What should Zenith look for?
                <textarea value={condition} rows={3} maxLength={400} onChange={event => setCondition(event.target.value)}/>
              </label>
              <label className="lw-consent"><input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)}/>
                I have permission to send up to three stills per event to Google Gemini.</label>
              <p className="lw-note">Up to {maxGeminiReviews} Gemini reviews per run.</p>
              <p className="lw-note">If Gemini is unavailable, this run switches to local motion alerts. Restart the workflow to try Gemini again.</p>
            </> : <p className="lw-note">Alert on detected motion without sending frames to an AI provider.</p>}
          </>}
          {inspector === 'alert' && <>
            <p className="lw-note">Matched events appear in this workspace with their evidence.</p>
            {mode === 'gemini' ? <label>Message instructions
              <textarea rows={3} maxLength={240} value={message} onChange={event => setMessage(event.target.value)}/>
            </label> : <p className="lw-note">The local check uses a standard motion message. Select Gemini in Evidence review to customize the wording.</p>}
          </>}
        </fieldset>
        <div className="lw-inspector-footer"><span className="lw-pill">Browser session</span> Monitoring stops when this page closes.</div>
      </section>
    </div>
    <div className="lw-workbench">
      <section className="lw-card lw-monitor" aria-labelledby="lw-monitor-title">
        <div className="lw-card-heading">
          <h2 id="lw-monitor-title"><Video size={17} aria-hidden="true"/> Video monitor</h2>
          <span className="lw-pill">{videoReady ? sourceName : 'No active feed'}</span>
        </div>
        <div className="lw-video" data-empty={!videoReady && source !== 'sample'}>
          <video key={source === 'file' ? fileUrl : source} ref={videoRef} playsInline muted preload="auto" aria-label="Workflow source video"
            src={source === 'sample' ? samplePath : source === 'file' ? fileUrl || undefined : undefined}
            poster={source === 'sample' ? '/examples/people-zone.webp' : undefined}
            onLoadedData={() => setVideoReady(true)} onCanPlay={() => setVideoReady(true)} onEnded={endClip}
             onError={() => {
               setTrySample(false);
              setVideoReady(false);
              setError('This video could not be loaded. Try the bundled clip or a supported video file.');
              if (run.current) finish(run.current, 'Video stopped');
            }}/>
          {!videoReady && source !== 'sample' && <div className="lw-video-empty">
            <span><Video size={24} aria-hidden="true"/></span>
            <strong>{source === 'webcam' ? 'Webcam is off' : 'No video loaded'}</strong>
            <p>{source === 'webcam' ? 'Enable the webcam in Video source to see its feed.' : 'Choose a local file in Video source.'}</p>
          </div>}
          {videoReady && (drawing || overlay !== fullFrame) && <div className={`lw-overlay${drawing ? ' lw-drawing' : ''}`} aria-hidden="true"
            onPointerDown={event => {
              if (!drawing) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              corner.current = point(event);
              setDraftRegion(box(corner.current, corner.current));
            }} onPointerMove={event => {
              if (corner.current) setDraftRegion(box(corner.current, point(event)));
            }} onPointerUp={event => {
              if (!corner.current) return;
              const next = box(corner.current, point(event));
              if (next.width >= .08 && next.height >= .08) { setRegion(next); setDrawing(false); }
              corner.current = null;
              setDraftRegion(null);
            }} onPointerCancel={() => { corner.current = null; setDraftRegion(null); }}>
            {(draftRegion || region !== fullFrame) && <div className="lw-region" style={{
              left: `${overlay.x * 100}%`, top: `${overlay.y * 100}%`,
              width: `${overlay.width * 100}%`, height: `${overlay.height * 100}%`,
            }}/>}
          </div>}
        </div>
        <div className="lw-actions">
          <button type="button" className="lw-button" disabled={!videoReady || running}
            onClick={() => setDrawing(value => !value)}><Scan size={16} aria-hidden="true"/>{drawing ? 'Cancel drawing' : 'Draw region'}</button>
          <button type="button" className="lw-button" disabled={running || region === fullFrame}
            onClick={() => { setRegion(fullFrame); setDrawing(false); }}>Use full frame</button>
        </div>
        <p id="lw-run-status" className="lw-state" role="status">
          {drawing ? 'Drag on the video to mark a region.' : status === 'Ready to start' ? blocked || status : status}
        </p>
        {error && <p className="lw-error" role="alert">{error}</p>}
      </section>
      <section className="lw-card lw-history" aria-labelledby="lw-history-title">
        <div className="lw-card-heading">
          <h2 id="lw-history-title"><Workflow size={17} aria-hidden="true"/> Execution history</h2>
          <span className="lw-pill">{history.length} {history.length === 1 ? 'event' : 'events'} shown</span>
        </div>
        {!history.length && <div className="lw-history-empty">
          <span><Workflow size={22} aria-hidden="true"/></span>
          <h3>No events yet</h3>
          <p className="lw-note">Evidence and alert decisions appear here after the workflow detects motion.</p>
        </div>}
        {history.map(entry => {
          const trigger = entry.frames.find(frame => frame.label === 'Trigger')!;
          return <article className="lw-event" key={entry.id}>
            <h3>{entry.alert ? 'In-app alert' : 'No alert'} · {entry.camera} · {trigger.seconds.toFixed(2)}s</h3>
            <ol className="lw-step-log">
              <li>Source read</li><li>Motion triggered</li><li>{entry.review}</li><li>{entry.alert ? 'Alert displayed' : 'Alert skipped'}</li>
            </ol>
            <p>{entry.observation}</p>
            {entry.alert && <p className="lw-message">{entry.alert}</p>}
            <div className="lw-frames">{entry.frames.map(frame => <figure key={frame.label}>
              <img src={`data:image/jpeg;base64,${frame.jpeg}`} alt={`${frame.label} frame`}/>
              <figcaption>{frame.label} · {frame.seconds.toFixed(2)}s</figcaption>
            </figure>)}</div>
          </article>;
        })}
      </section>
    </div>
  </>;
}

export default function LiveWorkflows() {
  const [cameraMode, setCameraMode] = useState(false);
  useEffect(() => {
    const originalTitle = document.title;
    document.title = 'Zenith · Live Workflows';
    return () => { document.title = originalTitle; };
  }, []);

  return <main className="lw-page">
    <header className="lw-header">
      <nav aria-label="Breadcrumb" className="lw-breadcrumb">
        <a href="#overview" className="lw-back"><ArrowLeft size={16} aria-hidden="true"/> zenith<span>.</span></a>
        <span className="lw-divider" aria-hidden="true"/>
        <span aria-current="page">Live Workflows</span>
      </nav>
      <a href="#cameras" className="lw-button"><Video size={16} aria-hidden="true"/> Cameras</a>
    </header>
    <div className="lw-intro">
      <div>
        <h1>Live Workflows</h1>
        <p>Connect video, define what to watch for, and review the resulting alerts.</p>
      </div>
      <div className="lw-mode-switch" role="group" aria-label="Workflow mode">
        <button type="button" className="lw-button" aria-pressed={!cameraMode} onClick={() => setCameraMode(false)}>Browser demo</button>
        <button type="button" className="lw-button" aria-pressed={cameraMode} onClick={() => setCameraMode(true)}>Saved cameras</button>
      </div>
    </div>
    {cameraMode ? <CameraWorkflow/> : <BrowserWorkflow/>}
  </main>;
}
