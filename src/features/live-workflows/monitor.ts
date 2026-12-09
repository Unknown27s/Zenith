export type Region = {x: number; y: number; width: number; height: number};
export const fullFrame: Region = {x: 0, y: 0, width: 1, height: 1};

export type Frame = {label: 'Before' | 'Trigger' | 'After'; seconds: number; jpeg: string};
type Snapshot = Omit<Frame, 'label'>;
export type Review = {
  verdict: 'match' | 'no_match' | 'unclear';
  observation: string;
  draft: string;
  model: string;
};

export async function reviewEvidence(condition: string, message: string, frames: Frame[], signal: AbortSignal) {
  const timeout = AbortSignal.timeout(25_000);
  const response = await fetch('/api/workflow-demo/review', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({condition, message, frames}),
    signal: AbortSignal.any([signal, timeout]),
  }).catch(() => {
    signal.throwIfAborted();
    throw new Error(timeout.aborted ? 'Gemini review timed out.' : 'The Gemini review endpoint could not be reached.');
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(typeof data?.detail === 'string' ? data.detail : 'The Gemini review endpoint returned an error.');
  }
  if (!data || !['match', 'no_match', 'unclear'].includes(data.verdict) ||
      typeof data.observation !== 'string' || typeof data.draft !== 'string' || typeof data.model !== 'string' ||
      (data.verdict === 'match' && !data.draft.trim())) {
    throw new Error('The Gemini review endpoint returned an invalid result.');
  }
  return data as Review;
}

export function watchMotion(
  video: HTMLVideoElement, region: Region, threshold: number, dwell: number,
  onEvidence: (frames: Frame[]) => void, onError: () => void,
) {
  const pixels = document.createElement('canvas');
  pixels.width = 128;
  pixels.height = 72;
  const probe = pixels.getContext('2d', {willReadFrequently: true});
  const image = document.createElement('canvas');
  const evidence = image.getContext('2d');
  if (!probe || !evidence) throw new Error('This browser could not prepare the video sampler.');

  let previous: Uint8ClampedArray | null = null;
  let lastTime = -1;
  let movingSince: number | null = null;
  let armed = true;
  let cooldownUntil = 0;
  let snapshots: Snapshot[] = [];
  let pending: Frame[] | null = null;
  let afterTime = 0;

  const snapshot = (seconds: number, x: number, y: number, width: number, height: number) => {
    const scale = Math.min(1, 480 / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    if (image.width !== w) image.width = w;
    if (image.height !== h) image.height = h;
    evidence.drawImage(video, x, y, width, height, 0, 0, w, h);
    return {seconds, jpeg: image.toDataURL('image/jpeg', 0.68).split(',')[1]};
  };

  function flush() {
    if (!pending) return;
    const frames = pending;
    const after = snapshots.at(-1);
    if (after && after.seconds > frames[frames.length - 1].seconds) frames.push({...after, label: 'After'});
    pending = null;
    onEvidence(frames);
  }

  function sample() {
    if (video.readyState < 2 || !video.videoWidth || video.seeking) return;
    const seconds = video.currentTime;
    if (seconds === lastTime) return;
    if (lastTime >= 0 && (seconds < lastTime || seconds - lastTime > 0.75)) {
      previous = null;
      movingSince = null;
      flush();
      snapshots = [];
    }
    lastTime = seconds;
    const x = region.x * video.videoWidth;
    const y = region.y * video.videoHeight;
    const width = region.width * video.videoWidth;
    const height = region.height * video.videoHeight;
    probe!.drawImage(video, x, y, width, height, 0, 0, pixels.width, pixels.height);
    const current = probe!.getImageData(0, 0, pixels.width, pixels.height).data;
    let changed = 0;
    if (previous) {
      for (let i = 0; i < current.length; i += 4) {
        const delta = Math.abs(current[i] - previous[i]) + Math.abs(current[i + 1] - previous[i + 1]) +
          Math.abs(current[i + 2] - previous[i + 2]);
        if (delta > 65) changed++;
      }
    }
    previous = current;
    const moving = changed * 4 / current.length >= threshold;
    const latest = snapshot(seconds, x, y, width, height);
    if (!moving) {
      armed = true;
      movingSince = null;
    } else {
      movingSince ??= seconds;
      if (armed && !pending && seconds >= cooldownUntil && seconds - movingSince >= dwell) {
        const before = snapshots[0];
        pending = before ? [{...before, label: 'Before'}] : [];
        pending.push({...latest, label: 'Trigger'});
        afterTime = seconds + 0.65;
        cooldownUntil = seconds + 5;
        armed = false;
      }
    }
    snapshots = [...snapshots.filter(frame => frame.seconds >= seconds - 1.5), latest];
    if (pending && seconds >= afterTime) flush();
  }

  const timer = window.setInterval(() => {
    try { sample(); }
    catch {
      window.clearInterval(timer);
      onError();
    }
  }, 180);
  return (finish = false) => {
    window.clearInterval(timer);
    if (finish) flush();
  };
}
