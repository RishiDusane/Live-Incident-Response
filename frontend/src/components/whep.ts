export type WhepState = 'connecting' | 'playing' | 'reconnecting';

const RETRY_MS = 1500;
const STALL_MS = 4000;

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 3000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', check);
      clearTimeout(timer);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    const timer = setTimeout(done, timeoutMs);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

interface WhepSession {
  pc: RTCPeerConnection;
  stopFrameObserver: () => void;
}

async function openSession(url: string, video: HTMLVideoElement, onFrame: () => void, headers: Record<string, string>): Promise<WhepSession> {
  const pc = new RTCPeerConnection({ iceServers: [] });
  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.ontrack = (e) => {
    video.srcObject = e.streams[0] ?? new MediaStream([e.track]);
    void video.play().catch(() => undefined);
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIceGathering(pc);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/sdp', ...headers },
    body: pc.localDescription?.sdp ?? offer.sdp,
  });
  if (!res.ok) {
    pc.close();
    throw new Error(`WHEP ${res.status}`);
  }
  await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
  let stopped = false;
  let callbackId: number | null = null;
  const observeFrame = () => {
    if (stopped) return;
    callbackId = video.requestVideoFrameCallback(() => {
      onFrame();
      observeFrame();
    });
  };
  observeFrame();
  return {
    pc,
    stopFrameObserver: () => {
      stopped = true;
      if (callbackId !== null) video.cancelVideoFrameCallback(callbackId);
    },
  };
}

/**
 * Plays a WHEP stream and keeps it alive: any failure (path missing, peer
 * connection dropped, frames stalled) triggers a reconnect after a short pause,
 * forever, until the returned cleanup runs. That is what makes video faults
 * injected from the dashboard recover on their own.
 */
export function playWhep(
  url: string,
  video: HTMLVideoElement,
  onState: (s: WhepState) => void,
  headers: Record<string, string> = {},
): () => void {
  let pc: RTCPeerConnection | null = null;
  let stopFrameObserver: (() => void) | null = null;
  let cancelled = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let stallTimer: ReturnType<typeof setInterval> | null = null;
  let frameTimer: ReturnType<typeof setTimeout> | null = null;
  let lastFrameAt = 0;
  let first = true;

  const closePc = () => {
    if (stallTimer) clearInterval(stallTimer);
    stallTimer = null;
    if (frameTimer) clearTimeout(frameTimer);
    frameTimer = null;
    stopFrameObserver?.();
    stopFrameObserver = null;
    pc?.close();
    pc = null;
  };

  const scheduleRetry = () => {
    if (cancelled || retryTimer) return;
    closePc();
    onState('reconnecting');
    if (frameTimer) clearTimeout(frameTimer);
    frameTimer = null;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, RETRY_MS);
  };

  const watchStall = () => {
    stallTimer = setInterval(() => {
      if (Date.now() - lastFrameAt > STALL_MS) {
        scheduleRetry();
      }
    }, 1000);
  };

  const connect = async () => {
    if (cancelled) return;
    onState(first ? 'connecting' : 'reconnecting');
    first = false;
    let frameSeen = false;
    try {
      const next = await openSession(url, video, () => {
        frameSeen = true;
        lastFrameAt = Date.now();
        if (frameTimer) clearTimeout(frameTimer);
        frameTimer = null;
        if (!stallTimer) {
          onState('playing');
          watchStall();
        }
      }, headers);
      if (cancelled) {
        next.stopFrameObserver();
        next.pc.close();
        return;
      }
      pc = next.pc;
      stopFrameObserver = next.stopFrameObserver;
      if (!frameSeen) frameTimer = setTimeout(scheduleRetry, 5000);
      pc.onconnectionstatechange = () => {
        if (pc && ['failed', 'disconnected', 'closed'].includes(pc.connectionState)) scheduleRetry();
      };
    } catch {
      scheduleRetry();
    }
  };

  void connect();

  return () => {
    cancelled = true;
    if (retryTimer) clearTimeout(retryTimer);
    closePc();
    video.srcObject = null;
  };
}
