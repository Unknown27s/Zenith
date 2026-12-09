import { Activity, Bell, Camera, Clock, FileCheck, Play, Square, Workflow } from 'lucide-react';
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { ensureLocalSession, json, request } from '../../api';
import type { CameraHealth, Incident, Notification, Point } from '../../types';

type Schedule = { start: string; end: string; timezone: string };
type Draft = {
  name: string;
  points: Point[];
  dwell_seconds: number;
  schedule: Schedule | null;
  recipients: string[];
  alert_cooldown_seconds: number;
};
type WorkflowCamera = CameraHealth & { id: string; name: string; workflow_version?: number };
type WorkflowIncident = Incident & {
  workflow_version: number;
  notifications: Pick<Notification, 'id' | 'status' | 'recipient' | 'error'>[];
};
type Snapshot = {
  camera: WorkflowCamera;
  draft: Draft | null;
  published_version: number | null;
  latest_analysis: { status: string; stage: string; created: number; error?: string } | null;
  incidents: WorkflowIncident[];
};
type Catalog = { cameras: WorkflowCamera[]; recipients: string[] };

const endpoint = '/camera-workflows';
const nodes = [
  { id: 'source', label: 'Saved camera', caption: 'Read the selected stream', Icon: Camera },
  { id: 'schedule', label: 'Schedule', caption: 'Limit the active hours', Icon: Clock },
  { id: 'zone', label: 'Zone + dwell', caption: 'Track a person in a zone', Icon: Activity },
  { id: 'incident', label: 'Save incident', caption: 'Keep match evidence', Icon: FileCheck },
  { id: 'notify', label: 'Send notification', caption: 'Queue Telegram or email', Icon: Bell },
] as const;
const defaultDraft: Draft = {
  name: 'Person in watched zone', points: [], dwell_seconds: 2, schedule: null,
  recipients: [], alert_cooldown_seconds: 300,
};
const defaultSchedule = (): Schedule => ({
  start: '22:00', end: '06:00', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
});
const recipientName = (recipient: string) => recipient.startsWith('telegram:')
  ? `Telegram · chat ${recipient.slice('telegram:'.length)}` : `Email · ${recipient}`;
const errorText = (error: unknown) => error instanceof Error ? error.message : 'The workflow request failed.';
const coordinatesText = (points: Point[]) => points.map(pair => pair.join(', ')).join('\n');

export default function CameraWorkflow() {
  const [catalog, setCatalog] = useState<Catalog>();
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
    setError('');
    void ensureLocalSession(signal).then(() => json<Catalog>(endpoint, {signal})).then(result => {
      if (controller.signal.aborted) return;
      setCatalog(result);
      const camera = result.cameras.find(item => item.active && item.workflow_version) ?? result.cameras[0];
      setSelected(camera?.id ?? '');
    }).catch(failure => { if (!controller.signal.aborted) setError(errorText(failure)); });
    return () => controller.abort();
  }, [attempt]);

  const camera = catalog?.cameras.find(item => item.id === selected);
  return <>
    <div className="lw-intro">
      <div>
        <h2>Saved-camera workflow</h2>
        <p>Runs on the Zenith server while the dashboard is closed.</p>
      </div>
      {Boolean(catalog?.cameras.length) && <label className="lw-camera-select">Camera
        <select value={selected} onChange={event => setSelected(event.target.value)}>
          {catalog?.cameras.map(item => <option key={item.id} value={item.id}>{item.name} · {item.protocol}</option>)}
        </select>
      </label>}
    </div>
    {error ? <section className="lw-card lw-connection">
      <p role="alert">{error} Saved-camera workflows require the full Zenith backend.</p>
      <div className="lw-actions">
        <button type="button" className="lw-button" onClick={() => setAttempt(value => value + 1)}>Retry connection</button>
        <a className="lw-button" href="#settings">Connection settings</a>
      </div>
    </section> : !catalog ? <p className="lw-state" role="status">Loading saved cameras…</p> : !camera ?
      <section className="lw-card lw-connection"><p>No saved cameras yet.</p><a className="lw-button" href="#cameras">Add a camera</a></section> :
      <CameraEditor key={camera.id} camera={camera} recipients={catalog.recipients}/>}
  </>;
}

function CameraEditor({camera, recipients}: {camera: WorkflowCamera; recipients: string[]}) {
  const path = `${endpoint}/${encodeURIComponent(camera.id)}`;
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [draft, setDraft] = useState<Draft>(defaultDraft);
  const [nodeId, setNodeId] = useState<(typeof nodes)[number]['id']>('source');
  const [work, setWork] = useState('');
  const [error, setError] = useState('');
  const [pollError, setPollError] = useState('');
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState<Blob>();
  const [drawing, setDrawing] = useState(false);
  const [coordinates, setCoordinates] = useState('');
  const [coordinatesDirty, setCoordinatesDirty] = useState(false);
  const previewUrl = useBlobUrl(preview);
  const revision = useRef(0);
  const working = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    let loading = false;
    let initialized = false;
    async function refresh() {
      if (working.current || loading) return;
      const version = revision.current;
      loading = true;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
        const data = await json<Snapshot>(path, {signal});
        if (controller.signal.aborted || version !== revision.current) return;
        if (!initialized && data.draft) {
          setDraft(data.draft);
          setCoordinates(coordinatesText(data.draft.points));
        }
        initialized = true;
        setSnapshot(data);
        setPollError('');
      } catch (failure) {
        if (!controller.signal.aborted && version === revision.current) setPollError(errorText(failure));
      } finally {
        loading = false;
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [path]);

  const status = snapshot?.camera ?? camera;
  const active = Boolean(status.active && status.workflow_version);
  const externalCapture = Boolean(status.active && !active);
  const node = nodes.find(item => item.id === nodeId)!;
  const editing = Boolean(snapshot && !work && !active);
  const staleRecipient = draft.recipients.some(item => !recipients.includes(item));
  const scheduleInvalid = draft.schedule && (!draft.schedule.start || !draft.schedule.end ||
    draft.schedule.start === draft.schedule.end || !draft.schedule.timezone.trim());
  const canSave = editing && Boolean(draft.name.trim()) && Number.isFinite(draft.dwell_seconds) &&
    draft.dwell_seconds >= 0.2 && draft.dwell_seconds <= 120 &&
    Number.isFinite(draft.alert_cooldown_seconds) && draft.alert_cooldown_seconds >= 0 &&
    draft.alert_cooldown_seconds <= 86400 && !scheduleInvalid && !coordinatesDirty;
  const canStart = canSave && !externalCapture && draft.points.length >= 3 && !staleRecipient && !pollError;

  function update(change: Partial<Draft>) {
    setDraft(previous => ({...previous, ...change}));
    setNotice('');
  }

  function updatePoints(points: Point[]) {
    update({points});
    setCoordinates(coordinatesText(points));
    setCoordinatesDirty(false);
  }

  function applyCoordinates() {
    const points = coordinates.trim().split('\n').filter(Boolean).map(line =>
      line.split(',').map(value => value.trim() ? Number(value) : NaN));
    if (points.length > 12 || points.some(pair => pair.length !== 2 ||
      pair.some(value => !Number.isFinite(value) || value < 0 || value > 1))) {
      setError('Use up to 12 x,y pairs between 0 and 1.');
      return;
    }
    setError('');
    updatePoints(points as Point[]);
  }

  function markPoint(event: MouseEvent<SVGSVGElement>) {
    if (!drawing || !editing || draft.points.length >= 12) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const normalize = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000;
    updatePoints([...draft.points, [
      normalize((event.clientX - bounds.left) / bounds.width),
      normalize((event.clientY - bounds.top) / bounds.height),
    ]]);
  }

  async function act(action: 'preview' | 'draft' | 'start' | 'stop') {
    if (working.current) return;
    working.current = true;
    revision.current++;
    setWork(action);
    setNotice('');
    setError('');
    try {
      if (action === 'preview') {
        const result = await request(`/cameras/${encodeURIComponent(camera.id)}/preview`);
        setPreview(await result.blob());
      } else if (action === 'draft') {
        const saved = await json<Draft>(`${path}/draft`, {method: 'POST', body: JSON.stringify(draft)});
        setDraft(saved);
        setNotice('Draft saved on the server.');
      } else if (action === 'start') {
        const published = await json<Pick<Snapshot, 'camera' | 'published_version'>>(
          `${path}/start`, {method: 'POST', body: JSON.stringify(draft)});
        setSnapshot(previous => previous && {...previous, ...published, latest_analysis: null});
        setDrawing(false);
        setNotice(`Version ${published.published_version} started. You can close this page.`);
      } else {
        const stopped = await json<WorkflowCamera>(`${path}/stop`, {method: 'POST'});
        setSnapshot(previous => previous && {...previous, camera: stopped});
        setNotice('Stop requested. Clips already queued may still finish and send notifications.');
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      working.current = false;
      setWork('');
    }
  }

  return <>
    <div className="lw-run-controls lw-camera-controls">
      <span className="lw-pill lw-run-state" data-running={active}><span aria-hidden="true"/>{status.state}</span>
      {snapshot?.published_version && <span className="lw-pill">Published version {snapshot.published_version}</span>}
      <button type="button" className="lw-button" disabled={!canSave} onClick={() => void act('draft')}>Save draft</button>
      {active ? <button type="button" className="lw-primary" disabled={Boolean(work) || status.state === 'stopping'}
        onClick={() => void act('stop')}><Square size={15} aria-hidden="true"/> Stop workflow</button> :
        <button type="button" className="lw-primary" disabled={!canStart} onClick={() => void act('start')}>
          <Play size={15} aria-hidden="true"/> Publish &amp; start</button>}
    </div>
    {externalCapture && <p className="lw-state">This camera is already recording in <a href="#cameras">Cameras</a>. Stop that capture before publishing.</p>}
    {notice && <p className="lw-state" role="status">{notice}</p>}
    {pollError && <p className="lw-error" role="alert">Could not refresh workflow state: {pollError}</p>}
    {error && <p className="lw-error" role="alert">{error}</p>}
    {snapshot?.latest_analysis?.status === 'failed' && <p className="lw-error" role="alert">
      Retained clip from {new Date(snapshot.latest_analysis.created * 1000).toLocaleString()} failed analysis: {snapshot.latest_analysis.error || snapshot.latest_analysis.stage}</p>}
    <div className="lw-editor">
      <section className="lw-card" aria-labelledby="lw-camera-workflow-title">
        <div className="lw-card-heading">
          <h2 id="lw-camera-workflow-title"><Workflow size={17} aria-hidden="true"/> Workflow nodes</h2>
        </div>
        <ol className="lw-camera-nodes">
          {nodes.map(item => <li key={item.id}>
            <button type="button" className="lw-node" aria-pressed={nodeId === item.id} onClick={() => setNodeId(item.id)}>
              <span className="lw-node-icon"><item.Icon size={17} aria-hidden="true"/></span>
              <strong>{item.label}</strong>
              <small>{item.id === 'schedule' && !draft.schedule ? 'All hours' :
                item.id === 'notify' && !draft.recipients.length ? 'No recipients selected' : item.caption}</small>
            </button>
          </li>)}
        </ol>
        <p className="lw-state">The worker analyzes short clips, so tracking resets at clip boundaries. Source and storage limits still apply.</p>
      </section>
      <section className="lw-card lw-settings" aria-labelledby="lw-camera-node-settings">
        <div className="lw-card-heading"><h2 id="lw-camera-node-settings">Node settings</h2></div>
        <div className="lw-inspector-header">
          <span className="lw-node-icon"><node.Icon size={18} aria-hidden="true"/></span>
          <div><h3>{node.label}</h3><p>{node.caption}</p></div>
        </div>
        <fieldset disabled={!editing} aria-label={`${node.label} settings`}>
          {nodeId === 'source' && <>
            <label>Workflow name<input value={draft.name} maxLength={100} onChange={event => update({name: event.target.value})}/></label>
            <p className="lw-note">Using {camera.name}. Manage stream settings in <a href="#cameras">Cameras</a>.</p>
          </>}
          {nodeId === 'schedule' && <>
            <label className="lw-consent"><input type="checkbox" checked={Boolean(draft.schedule)}
              onChange={event => update({schedule: event.target.checked ? defaultSchedule() : null})}/> Limit to daily hours</label>
            {draft.schedule && <ScheduleFields schedule={draft.schedule} onChange={schedule => update({schedule})}/>}
          </>}
          {nodeId === 'zone' && <>
            <label>Minimum time in zone (seconds)<input type="number" min={0.2} max={120} step="any"
              value={Number.isFinite(draft.dwell_seconds) ? draft.dwell_seconds : ''}
              onChange={event => update({dwell_seconds: event.target.valueAsNumber})}/></label>
            <p className="lw-note">Draw at least three points on the camera preview. Review the zone before publishing.</p>
          </>}
          {nodeId === 'incident' && <p className="lw-note">Matching incidents and evidence are saved automatically.
            Completed clips with no match and full coverage are discarded. Open <a href="#incidents">Incidents &amp; evidence</a> to review them.</p>}
          {nodeId === 'notify' && <>
            <p className="lw-note">Select up to five configured contacts. Leave all unchecked to save incidents without sending notifications.</p>
            {!recipients.length && <p className="lw-note">No contacts configured. Open <a href="#settings">Settings</a> for setup.</p>}
            {[...new Set([...recipients, ...draft.recipients])].map(item => <label className="lw-consent" key={item}>
              <input type="checkbox" checked={draft.recipients.includes(item)}
                disabled={!draft.recipients.includes(item) && draft.recipients.length >= 5}
                onChange={event => update({recipients: event.target.checked ? [...draft.recipients, item] :
                  draft.recipients.filter(recipient => recipient !== item)})}/>
              {recipientName(item)}{recipients.includes(item) ? '' : ' (no longer configured)'}
            </label>)}
            <label>Repeat-alert cooldown (seconds)<input type="number" min={0} max={86400} step="any"
              value={Number.isFinite(draft.alert_cooldown_seconds) ? draft.alert_cooldown_seconds : ''}
              onChange={event => update({alert_cooldown_seconds: event.target.valueAsNumber})}/></label>
          </>}
        </fieldset>
        <div className="lw-inspector-footer">{active ? 'Stop the workflow to edit this published version.' :
          staleRecipient ? 'Remove unavailable recipients before publishing.' :
          'Publishing starts this rule immediately or at its next scheduled window.'}</div>
      </section>
    </div>
    <div className="lw-workbench">
      <section className="lw-card" aria-labelledby="lw-camera-preview">
        <div className="lw-card-heading">
          <h2 id="lw-camera-preview"><Camera size={17} aria-hidden="true"/> Camera preview and zone</h2>
          <button type="button" className="lw-button" disabled={!snapshot || Boolean(work)} onClick={() => void act('preview')}>
            {work === 'preview' ? 'Loading…' : 'Get preview frame'}
          </button>
        </div>
        {previewUrl ? <div className="lw-video lw-camera-preview">
          <img src={previewUrl} alt={`Preview from ${camera.name}`}/>
          <svg className={`lw-overlay${drawing && editing ? ' lw-drawing' : ''}`} viewBox="0 0 1000 1000"
            preserveAspectRatio="none" aria-hidden="true" onClick={markPoint}>
            <polygon points={draft.points.map(([x, y]) => `${x * 1000},${y * 1000}`).join(' ')}
              fill="#55dbb240" stroke="#69f3c5" strokeWidth="2" vectorEffect="non-scaling-stroke"/>
            {draft.points.map(([x, y], index) => <circle key={index} cx={x * 1000} cy={y * 1000} r="8" fill="#69f3c5"/>)}
          </svg>
        </div> : <div className="lw-video lw-video-empty">
          <Camera size={24} aria-hidden="true"/><p>Get a still from the selected camera to mark your zone.</p>
        </div>}
        <div className="lw-actions">
          <button type="button" className="lw-button" disabled={!editing || !previewUrl} onClick={() => setDrawing(value => !value)}>
            {drawing ? 'Finish drawing' : 'Draw zone'}</button>
          <button type="button" className="lw-button" disabled={!editing || !draft.points.length}
            onClick={() => updatePoints(draft.points.slice(0, -1))}>Undo point</button>
          <button type="button" className="lw-button" disabled={!editing || !draft.points.length}
            onClick={() => updatePoints([])}>Clear zone</button>
        </div>
        <p className="lw-state" role="status">{draft.points.length} zone points. {drawing ? 'Click the corners in order, then finish drawing.' :
          'At least three are required to publish.'}</p>
        <details className="lw-coordinates">
          <summary>Edit zone coordinates with keyboard</summary>
          <p className="lw-note">One x,y pair per line. Use values from 0 to 1.</p>
          <textarea aria-label="Zone coordinates" rows={4} value={coordinates} disabled={!editing}
            onChange={event => { setCoordinates(event.target.value); setCoordinatesDirty(true); }}/>
          <button type="button" className="lw-button" disabled={!editing || !coordinatesDirty} onClick={applyCoordinates}>Apply coordinates</button>
        </details>
      </section>
      <section className="lw-card" aria-labelledby="lw-camera-executions">
        <div className="lw-card-heading">
          <h2 id="lw-camera-executions"><FileCheck size={17} aria-hidden="true"/> Saved execution history</h2>
          <a href="#incidents" className="lw-button">All incidents</a>
        </div>
        {!snapshot ? <p className="lw-state" role="status">Loading saved workflow…</p> : !snapshot.incidents.length ?
          <div className="lw-history-empty"><p className="lw-note">No saved incidents for this workflow yet.</p></div> :
          snapshot.incidents.map(event => <SavedIncident key={event.id} incident={event}/>)}
      </section>
    </div>
  </>;
}

function ScheduleFields({schedule, onChange}: {schedule: Schedule; onChange: (value: Schedule) => void}) {
  return <>
    <div className="lw-fields">
      <label>Start time<input type="time" value={schedule.start} onChange={event => onChange({...schedule, start: event.target.value})}/></label>
      <label>End time<input type="time" value={schedule.end} onChange={event => onChange({...schedule, end: event.target.value})}/></label>
    </div>
    <label>Timezone<input value={schedule.timezone} maxLength={80} placeholder="Asia/Kolkata"
      onChange={event => onChange({...schedule, timezone: event.target.value})}/></label>
    <p className="lw-note">If the end is earlier than the start, the window runs past midnight.</p>
  </>;
}

const deliveryLabel: Record<string, string> = {
  pending: 'Queued', retry: 'Retry pending', sent: 'Sent (provider accepted)', preview: 'Preview only',
  failed: 'Failed', blocked: 'Blocked', needs_reconciliation: 'Delivery uncertain', cancelled: 'Cancelled',
};

function SavedIncident({incident}: {incident: WorkflowIncident}) {
  return <article className="lw-event">
    <h3>{incident.title} · Version {incident.workflow_version}</h3>
    <p className="lw-note">{new Date(incident.created * 1000).toLocaleString()} · {incident.source_seconds.toFixed(2)}s into clip · {incident.operator_status}</p>
    <p>{incident.detail}</p>
    {!incident.notifications.length && <p className="lw-note">{incident.alert?.status === 'suppressed'
      ? 'Notification suppressed by cooldown.' : 'No notification requested.'}</p>}
    {incident.notifications.map(notice => <p key={notice.id}>
      <strong>{deliveryLabel[notice.status] ?? notice.status}</strong> · {recipientName(notice.recipient)}
      {notice.error ? ` · ${notice.error}` : ''}
    </p>)}
    {Boolean(incident.frames.length) && <EvidenceFrames incident={incident}/>}
  </article>;
}

function EvidenceFrames({incident}: {incident: WorkflowIncident}) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Evidence ({incident.frames.length})</summary>
    {open && <div className="lw-frames">{incident.frames.map(frame =>
      <EvidenceImage key={frame} eventId={incident.id} frame={frame}/>)}</div>}
  </details>;
}

function EvidenceImage({eventId, frame}: {eventId: string; frame: string}) {
  const [blob, setBlob] = useState<Blob>();
  const [failed, setFailed] = useState(false);
  const url = useBlobUrl(blob);
  const label = frame.split('-').at(-1)?.replace('.jpg', '') ?? 'evidence';
  useEffect(() => {
    const controller = new AbortController();
    void request(`/events/${encodeURIComponent(eventId)}/evidence/${encodeURIComponent(frame)}`, {signal: controller.signal})
      .then(response => response.blob()).then(result => {
        if (!controller.signal.aborted) setBlob(result);
      }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [eventId, frame]);
  return <figure>
    {url ? <img src={url} alt={`${label} frame`}/> : <p className="lw-note">{failed ? 'Frame unavailable' : 'Loading frame…'}</p>}
    <figcaption>{label}</figcaption>
  </figure>;
}

function useBlobUrl(blob?: Blob) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!blob) return;
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return url;
}
