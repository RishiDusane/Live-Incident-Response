import { useEffect, useMemo, useRef, useState } from 'react';
import type { IncidentState } from '@cockpit/protocol';
import { classifyAge, DRONE_ATTRIBUTES, THRESHOLDS } from '@cockpit/protocol';
import { config } from '../config';
import { playWhep, type WhepState } from './whep';

interface Props {
  state: IncidentState;
  token: string;
  now: number;
  socketConnected: boolean;
}

function display(payload: unknown): string {
  if (payload === undefined || payload === null) return 'Unavailable';
  return typeof payload === 'string' ? payload : JSON.stringify(payload);
}

export function IncidentDronePanel({ state, token, now, socketConnected }: Props) {
  const [selected, setSelected] = useState(state.droneIds[0] ?? '');
  const videoRef = useRef<HTMLVideoElement>(null);
  const lastPresentedFrames = useRef(-1);
  const [lastFrameAt, setLastFrameAt] = useState<number | null>(null);
  const [videoState, setVideoState] = useState<WhepState>('connecting');
  const droneIds = useMemo(() => state.droneIds, [state.droneIds]);
  const telemetry = selected ? state.telemetry[selected] ?? {} : {};
  const attributes = [...new Set([...DRONE_ATTRIBUTES, ...Object.keys(telemetry)])].sort();
  const videoValue = telemetry.video?.payload as { enabled?: boolean; url?: string | null } | undefined;
  const videoUrl = videoValue?.enabled && videoValue.url
    ? new URL(videoValue.url, config.apiUrl).toString()
    : '';

  useEffect(() => {
    setSelected((current) => droneIds.includes(current) ? current : droneIds[0] ?? '');
  }, [droneIds]);

  useEffect(() => {
    const element = videoRef.current;
    if (!element || !videoUrl || state.status !== 'live') {
      setVideoState('connecting');
      setLastFrameAt(null);
      return;
    }
    return playWhep(videoUrl, element, setVideoState, { authorization: `Bearer ${token}` });
  }, [state.status, token, videoUrl]);

  useEffect(() => {
    const element = videoRef.current;
    lastPresentedFrames.current = -1;
    setLastFrameAt(null);
    if (!element || !videoUrl) return;
    let active = true;
    let callbackId: number | null = null;
    const observeFrame = (_now: number, metadata: VideoFrameCallbackMetadata) => {
      if (!active) return;
      if (metadata.presentedFrames !== lastPresentedFrames.current) {
        lastPresentedFrames.current = metadata.presentedFrames;
        setLastFrameAt(Date.now());
      }
      callbackId = element.requestVideoFrameCallback(observeFrame);
    };
    callbackId = element.requestVideoFrameCallback(observeFrame);
    return () => {
      active = false;
      if (callbackId !== null) element.cancelVideoFrameCallback(callbackId);
    };
  }, [videoUrl]);

  const videoFreshness = videoValue?.enabled && videoUrl
    ? classifyAge(
        lastFrameAt === null ? null : now - lastFrameAt,
        lastFrameAt !== null,
        socketConnected,
        { liveMs: THRESHOLDS.videoLiveMs, delayedMs: THRESHOLDS.videoDelayedMs },
      )
    : 'unavailable';

  return (
    <section className="incident-panel" aria-labelledby="drone-panel-title">
      <div className="incident-panel-heading">
        <h2 id="drone-panel-title">Drone telemetry</h2>
        <select aria-label="Select drone" data-testid="incident-drone-select" value={selected} onChange={(event) => setSelected(event.target.value)}>
          {droneIds.map((deviceId) => <option key={deviceId} value={deviceId}>{deviceId}</option>)}
        </select>
      </div>
      {droneIds.length === 0 ? <p className="incident-muted">No drones were available when this incident started.</p> : (
        <dl className="incident-telemetry" data-testid="incident-telemetry">
          {attributes.map((attribute) => {
            const value = telemetry[attribute];
            const freshness = classifyAge(value ? now - value.ts : null, value !== undefined, socketConnected);
            return (
              <div className="incident-telemetry-row" key={attribute}>
                <dt>{attribute}<span className="freshness-tag" data-testid={`freshness-${selected}-${attribute}`} data-freshness={freshness}>{freshness}</span></dt>
                <dd data-testid={`telemetry-${selected}-${attribute}`} data-freshness={freshness}>{display(value?.payload)}</dd>
              </div>
            );
          })}
        </dl>
      )}
      <div className="incident-video-wrap">
        <div className="incident-panel-heading">
          <h2 data-testid="incident-video-drone">Live video · {selected || '—'}</h2>
          <span data-testid="incident-video-state" data-freshness={videoFreshness}>
            {videoValue?.enabled ? videoState : 'off'}
          </span>
        </div>
        {videoValue?.enabled && videoUrl
          ? <video ref={videoRef} data-testid="incident-video" autoPlay muted playsInline />
          : <div className="incident-video-placeholder" data-testid="incident-video">Video unavailable</div>}
      </div>
    </section>
  );
}
