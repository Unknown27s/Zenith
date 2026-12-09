import { useEffect, useRef, useState } from 'react';
import { Activity, Check, LoaderCircle, RefreshCw, Send, ShieldCheck } from 'lucide-react';
import { connection, json, request } from './api';
import type { Status, VisionStatus } from './types';

type CheckState = 'pass' | 'warning' | 'fail' | 'unchecked' | 'checking' | 'not_applicable';
type CheckResult = {state: CheckState; detail: string};
type CheckId = 'api' | 'database' | 'worker' | 'storage' | 'vision' | 'gemini' | 'telegram' | 'stream' | 'action';
type BackendHealth = {status: string; service: string};
type GeminiHealth = {status: 'ok' | 'degraded' | 'not_configured' | 'error'; model?: string; detail: string};
const labels: Record<CheckId, string> = {
  api: 'Backend API', database: 'Database', worker: 'Analysis worker', storage: 'Clip storage capacity',
  vision: 'Vision review provider', gemini: 'Gemini (Live Workflows)', telegram: 'Telegram bot',
  stream: 'YouTube / camera stream', action: 'Fight & fall model',
};
const stateLabels: Record<CheckState, string> = {
  pass: 'Passed', warning: 'Needs attention', fail: 'Failed', unchecked: 'Not tested', checking: 'Checking…',
  not_applicable: 'Workspace only',
};
const unchecked = (detail: string): CheckResult => ({state: 'unchecked', detail});
const failed = (error: unknown): CheckResult => ({state: 'fail', detail: error instanceof Error ? error.message : 'Check failed'});
const demoOnly: CheckResult = {state: 'not_applicable', detail: 'Connect the full workspace backend to use this service.'};
const privateChecks = ['worker', 'storage', 'vision', 'telegram', 'stream', 'action'] as const;
const demoService = 'zenith-live-workflows';

async function demoJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(`/api/workflow-demo${path}`, {signal});
  if (response.status === 404 || response.status === 405) throw new Error('This deployment does not expose the Live Workflows check. Redeploy the current backend.');
  if (!response.ok) throw new Error(`The Live Workflows server returned HTTP ${response.status}.`);
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('The Live Workflows endpoint did not return JSON. Check the deployment routes.');
  }
  return response.json();
}

async function backendHealth(sameOrigin: boolean, signal: AbortSignal): Promise<BackendHealth> {
  try {
    const response = await request('/health', {signal});
    if (!response.headers.get('content-type')?.includes('application/json')) {
      throw new Error('The health URL did not return JSON. Check that the API origin points to a Zenith backend.');
    }
    const result: BackendHealth = await response.json();
    if (result?.status === 'ok' && ['zenith', demoService].includes(result.service)) return result;
    throw new Error('The endpoint did not return a Zenith health response.');
  } catch (failure) {
    if (sameOrigin && !signal.aborted) {
      // Older demo deployments only expose the dedicated workflow endpoint.
      const demo = await demoJson<BackendHealth>('/health', signal).catch(() => null);
      if (demo?.status === 'ok' && demo.service === demoService) return demo;
    }
    throw failure;
  }
}

function snapshot(status: Status | null): Record<CheckId, CheckResult> {
  return {
    api: unchecked('Run checks to test whether the API responds.'),
    database: unchecked('Run checks to query the application database.'),
    worker: unchecked('Run checks to inspect the worker heartbeat.'),
    storage: unchecked('Run checks to compare recorded clip usage against the storage quota.'),
    vision: unchecked(status?.vision?.configured ? `${status.vision.model} configured; connection not tested.` : 'Optional. Configure NVIDIA, TypeSafe or a local vision model on the backend.'),
    gemini: unchecked('Run checks to verify Gemini model access for the browser demo on this server.'),
    telegram: unchecked(status?.channels?.telegram.configured ? 'Configured; bot connection not tested.' : 'Optional. Configure your bot token and approved chat IDs on the backend.'),
    stream: unchecked(status?.camera?.configured ? `${status.camera.protocol} configured; frame access not tested.` : 'Configure a permissioned YouTube live, RTSP or HLS input on the backend.'),
    action: unchecked('A separate action checkpoint is required for possible fights and falls.'),
  };
}

export default function HealthPanel({status, connected, refresh}: {
  status: Status | null; connected: boolean; refresh: () => void;
}) {
  const [checks, setChecks] = useState(() => snapshot(status));
  const [busy, setBusy] = useState(false);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState('');
  const [previewing, setPreviewing] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const sendPending = useRef<AbortController | null>(null);
  const previewPending = useRef<AbortController | null>(null);
  const session = connection();
  const identity = JSON.stringify([session.base, session.key]);
  const scope = JSON.stringify([identity, status?.vision?.provider, status?.vision?.model,
    status?.vision?.available, status?.channels?.telegram.configured, status?.camera?.configured, status?.camera?.protocol]);
  useEffect(() => {
    pending.current?.abort(); sendPending.current?.abort(); previewPending.current?.abort();
    setChecks(snapshot(status)); setCheckedAt(null); setBusy(false); setMessage(''); setSending(false); setPreviewing(false);
    return () => { pending.current?.abort(); sendPending.current?.abort(); previewPending.current?.abort(); };
    // Reset results when the connected workspace or provider configuration changes.
  }, [scope]);

  function put(id: CheckId, result: CheckResult, controller: AbortController) {
    if (!controller.signal.aborted) setChecks(previous => ({...previous, [id]: result}));
  }

  async function runChecks() {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const signal = () => AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    const backend = backendHealth(!session.base || session.base === location.origin, signal());
    const backendService = backend.then(result => result.service, () => null);
    setBusy(true); setCheckedAt(null);
    setChecks(Object.fromEntries(Object.keys(labels).map(id => [id, {state: 'checking', detail: 'Waiting for this check…'}])) as Record<CheckId, CheckResult>);
    async function check(id: CheckId, run: () => Promise<CheckResult>) {
      try { put(id, await run(), controller); }
      catch (error) { put(id, failed(error), controller); }
    }
    await Promise.allSettled([
      check('api', async () => {
        const result = await backend;
        return {state: 'pass', detail: result.service === demoService
          ? 'Live Workflows demo API responded. The full workspace uses a separate backend.'
          : 'Zenith workspace API responded. This alone does not mean analysis is ready.'};
      }),
      check('gemini', async () => {
        const result = await demoJson<GeminiHealth>('/gemini/status', signal());
        const states: Record<GeminiHealth['status'], CheckState> = {
          ok: 'pass', degraded: 'warning', not_configured: 'unchecked', error: 'fail',
        };
        if (typeof result?.detail !== 'string' || !Object.hasOwn(states, result.status)) {
          throw new Error('The endpoint did not return a Gemini status response.');
        }
        return {state: states[result.status], detail: `${result.model ? `${result.model} · ` : ''}${result.detail} No footage or inference requests sent.`};
      }),
      check('database', async () => {
        if (await backendService === demoService) return demoOnly;
        const result = await json<{database: {ready: boolean; detail: string}}>('/ready', {signal: signal()});
        return {state: result.database.ready ? 'pass' : 'fail', detail: result.database.detail};
      }),
      (async () => {
        if (await backendService === demoService) {
          for (const id of privateChecks) put(id, demoOnly, controller);
          return;
        }
        let current: Status;
        try { current = await json<Status>('/status', {signal: signal()}); }
        catch (error) {
          for (const id of privateChecks) {
            put(id, {state: 'fail', detail: `Cannot read authenticated backend status: ${failed(error).detail}`}, controller);
          }
          return;
        }
        const age = current.worker_age_seconds;
        put('worker', {state: current.worker_online ? 'pass' : 'fail',
          detail: current.worker_online ? `Heartbeat ${typeof age !== 'number' ? 'available' : `${Math.max(0, Math.round(age))} seconds old`}. Model inference has not been tested.`
            : 'No fresh worker heartbeat. Start the worker before analysis.'}, controller);
        const used = current.storage_used_mb, limit = current.storage_limit_mb;
        put('storage', used === undefined || limit === undefined ? unchecked('Storage quota data unavailable.') : {
          state: used >= limit ? 'fail' : used >= limit * .9 ? 'warning' : 'pass',
          detail: `${used} / ${limit} MB of recorded clips. Quota check only, not a disk-write or free-space test.`,
        }, controller);
        put('stream', current.saved_cameras?.length ? {state: 'warning',
          detail: `${current.saved_cameras.length} saved YouTube input(s). ${current.saved_cameras.map(item => `${item.name}: ${item.state}`).join(' · ')}. Open Cameras & live streams to test each preview.`}
          : current.camera?.configured ? {state: current.camera.state === 'capture failed' ? 'fail' : 'warning',
          detail: `${current.camera.protocol} · ${current.camera.state}. Use “Check stream frame” to test access without starting analysis.`}
          : {state: 'warning', detail: 'No stream configured. Paste a YouTube URL in Cameras & live streams, or configure an RTSP/HLS input on the backend.'}, controller);
        put('action', {state: current.models?.action.checkpoint_present ? 'warning' : 'unchecked',
          detail: current.models?.action.checkpoint_present ? 'Checkpoint is present. Loading and inference are only tested by an analysis run.'
            : 'No action checkpoint installed. Zone and traffic analysis do not require it.'}, controller);
        await Promise.allSettled([
          current.vision?.configured ? check('vision', async () => {
            const result = await json<VisionStatus>('/vision/status', {signal: signal()});
            return {state: result.model_access && result.available ? 'pass' : result.reachable === false || result.model_access === false ? 'fail' : 'warning',
              detail: `${result.detail} ${result.available ? 'Model-list check only; no frames or inference requests sent.' : 'Frame sharing/review is disabled.'}`};
          }) : Promise.resolve(put('vision', {state: 'unchecked', detail: 'Optional vision review is off or not configured. YOLO triggers can still alert.'}, controller)),
          !current.channels?.telegram.configured ? Promise.resolve(put('telegram', {state: 'unchecked', detail: 'Bot token and chat allowlist are not configured.'}, controller))
            : !current.is_admin ? Promise.resolve(put('telegram', {state: 'warning', detail: 'Configured. Telegram setup checks are available in the main workspace.'}, controller))
            : check('telegram', async () => {
              const result = await json<{reachable: boolean | null; detail: string}>('/notifications/status', {signal: signal()});
              return {state: result.reachable === true ? 'pass' : result.reachable === false ? 'fail' : 'warning',
                detail: `${result.detail} No message sent; chat delivery is not tested.`};
            }),
        ]);
      })(),
    ]);
    if (!controller.signal.aborted) { setBusy(false); setCheckedAt(Date.now()); refresh(); }
  }

  async function checkStream() {
    const controller = new AbortController(); previewPending.current = controller;
    setPreviewing(true);
    put('stream', {state: 'checking', detail: 'Reading one stream frame; no analysis run is created.'}, controller);
    try {
      const response = await request('/cameras/rtsp/preview', {signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45000)])});
      const blob = await response.blob();
      if (!blob.size || !blob.type.startsWith('image/')) throw new Error('Stream did not return an image.');
      put('stream', {state: 'pass', detail: 'One stream frame received. This does not guarantee continuous coverage. Draw and confirm a rule in Studio to start analysis.'}, controller);
    } catch (error) { put('stream', failed(error), controller); }
    finally { if (!controller.signal.aborted) setPreviewing(false); }
  }

  async function sendTest() {
    if (!window.confirm('Send a labelled setup-test message to every Telegram chat approved on this backend?')) return;
    const controller = new AbortController(); sendPending.current = controller;
    setSending(true); setMessage('');
    try {
      const result = await json<{bot: string; results: {chat: string; delivered: boolean; detail: string}[]}>('/notifications/test',
        {method: 'POST', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120000)])});
      if (!controller.signal.aborted) {
        setMessage([result.bot, ...result.results.map(item => `Chat ${item.chat}: ${item.detail}`)].join(' · '));
        refresh();
      }
    } catch (error) { if (!controller.signal.aborted) setMessage(failed(error).detail); }
    finally { if (!controller.signal.aborted) setSending(false); }
  }

  const passed = Object.values(checks).filter(check => check.state === 'pass').length;
  const applicable = Object.values(checks).filter(check => check.state !== 'not_applicable').length;
  const isDemoOnly = checks.database.state === 'not_applicable';
  return <section className="panel health-checks" aria-labelledby="health-title">
    <div className="panel-heading"><div><h2 id="health-title"><Activity size={19}/> System health checks</h2>
      <p>Test connections without sending alerts or sharing footage with an AI provider.</p></div>
      <button className="button secondary" disabled={busy || previewing} onClick={() => void runChecks()}>
        {busy ? <LoaderCircle size={16} className="spin"/> : <RefreshCw size={16}/>}
        {busy ? 'Checking services…' : 'Run health checks'}
      </button>
    </div>
    <div className="health-check-summary" role="status">
      {busy ? 'Checking services…' : checkedAt ? `${passed} of ${applicable} checks passed · checked ${new Date(checkedAt).toLocaleTimeString()}` : 'Not tested yet. Configured does not mean connected.'}
      {!connected && <p>{isDemoOnly ? 'The browser demo is available without a workspace connection.' :
        'Workspace disconnected. Public API, database and Gemini checks can still run; private checks need operator access.'}</p>}
      {checkedAt && <p>This is a point-in-time check, not an uptime monitor.</p>}
    </div>
    <div className="health-check-list">{(Object.keys(labels) as CheckId[]).map(id => <div className="health-check-item" key={id}>
      <div><strong>{labels[id]}</strong><span className={`health-check-badge health-${checks[id].state === 'not_applicable' ? 'unchecked' : checks[id].state}`}>
        {checks[id].state === 'pass' && <Check size={12}/>}
        {stateLabels[checks[id].state]}
      </span></div>
      <p>{checks[id].detail}</p>
    </div>)}</div>
    <div className="health-check-actions">
      <button className="button secondary" disabled={!connected || !status?.camera?.configured || busy || previewing}
        onClick={() => void checkStream()}>{previewing ? 'Reading stream…' : 'Check stream frame'}</button>
      {status?.is_admin && <button className="button secondary" disabled={!connected || !status.channels?.telegram.configured || sending}
        onClick={() => void sendTest()}><Send size={15}/>{sending ? 'Sending test…' : 'Send test Telegram alert'}</button>}
      <a className="text-link" href="#cameras">Open cameras & live streams →</a>
    </div>
    {message && <p className="health-check-message" role="status">{message}</p>}
    <p className="health-check-footnote"><ShieldCheck size={15}/> Bot and model checks test connectivity only. Email delivery, detector accuracy and full end-to-end incident delivery are not verified here.</p>
  </section>;
}
