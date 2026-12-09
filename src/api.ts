export function connection() {
  return { base: (sessionStorage.getItem('zenith.base') ?? import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/$/, ''), key: sessionStorage.getItem('zenith.key') || '' };
}

let localSessionUntil = 0;
const localHost = () => ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
export class WorkspaceCredentialsRequired extends Error {}

export async function ensureLocalSession(signal?: AbortSignal) {
  const {base, key} = connection();
  if (key) return;
  if (base || !localHost()) {
    throw new WorkspaceCredentialsRequired(base
      ? 'Enter the operator key in Connection Settings for this remote backend.'
      : 'Connect a workspace backend in Connection Settings, or open Live Workflows to use the browser demo.');
  }
  if (Date.now() < localSessionUntil) return;
  let response: Response;
  try {
    response = await fetch('/api/local-session', {method:'POST', credentials:'same-origin', signal:signal || AbortSignal.timeout(10000)});
  } catch {
    throw new Error('No backend responded. Start the laptop app with python start.py --local, or set the backend origin in Connection Settings.');
  }
  if (response.status === 403) {
    throw new WorkspaceCredentialsRequired('Automatic local access is disabled. Enter your operator key in Connection Settings.');
  }
  if (!response.ok) throw new Error(response.status === 404 || response.status === 405
    ? 'Local sign-in is unavailable. Start the full laptop app with python start.py --local, or open Live Workflows for the browser demo.'
    : 'Local session is unavailable. Use the operator key in Connection Settings, or start the laptop app with python start.py --local.');
  localSessionUntil = Date.now() + 7*3600*1000;
}

export async function request(path: string, init: RequestInit = {}) {
  const { base, key } = connection();
  const headers = new Headers(init.headers);
  if (key) headers.set('Authorization', `Bearer ${key}`);
  headers.set('ngrok-skip-browser-warning', 'zenith');
  if (init.body && !(init.body instanceof FormData)) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${base}/api${path}`, { ...init, headers, signal: init.signal || AbortSignal.timeout(120000) });
  if (!response.ok) {
    if (response.status === 405 && path.startsWith('/cameras')) {
      throw new Error('This running backend does not support the new camera controls. Stop the old API/worker launcher with Ctrl+C, restart it with python start.py using your existing options, then refresh the dashboard. If the UI is hosted separately, verify its API origin in Health & settings.');
    }
    let message = `Request failed (${response.status})`;
    try {
      const error = await response.json();
      message = typeof error.detail === 'string' ? error.detail : error.detail?.map((x: {msg: string}) => x.msg).join('; ') || message;
    } catch { /* A proxy can return a non-JSON error page. */ }
    throw new Error(message);
  }
  return response;
}

export async function json<T>(path: string, init?: RequestInit): Promise<T> {
  return (await request(path, init)).json();
}

export async function download(path: string, name: string) {
  const blob = await (await request(path)).blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = name; anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
