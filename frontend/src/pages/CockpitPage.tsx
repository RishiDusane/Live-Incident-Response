import { Suspense, lazy, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { DEVICES_TOPIC } from '@cockpit/protocol';
import type { DeviceInfo } from '@cockpit/protocol';
import { apiFetch } from '../api/client';
import { config } from '../config';
import { useDeviceSubscriptions } from '../hooks/useDeviceSubscriptions';
import { socketClient } from '../socket/socket-client';
import { useTelemetryStore } from '../store/telemetry.store';
import { AlertToasts } from '../components/AlertToasts';
import { DeviceList } from '../components/DeviceList';
import { SocketBadge } from '../components/SocketBadge';
import { TelemetryPanel } from '../components/TelemetryPanel';
import { VideoTile } from '../components/VideoTile';

const CesiumMap = lazy(() => import('../components/CesiumMap').then((m) => ({ default: m.CesiumMap })));

export function CockpitPage() {
  const devices = useTelemetryStore((s) => s.devices);
  const setDevices = useTelemetryStore((s) => s.setDevices);
  const [operatorKey, setOperatorKey] = useState('');
  const [authorized, setAuthorized] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!authorized) return;
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void apiFetch<{ devices: DeviceInfo[] }>('/api/devices', { headers: { 'x-operator-key': operatorKey } })
      .then((res) => {
        if (!active) return;
        if (useTelemetryStore.getState().devices.length === 0) setDevices(res.devices);
        socketClient.connect(config.apiUrl, config.orgId, operatorKey);
        unsubscribe = socketClient.subscribe(DEVICES_TOPIC, (payload) => {
          if (Array.isArray(payload)) setDevices(payload as DeviceInfo[]);
        });
        setConnecting(false);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        setError(reason instanceof Error ? reason.message : 'Operator access was denied');
        setAuthorized(false);
        setConnecting(false);
      });
    return () => {
      active = false;
      unsubscribe?.();
      socketClient.disconnect();
    };
  }, [authorized, operatorKey, setDevices]);

  useDeviceSubscriptions(authorized ? devices : [], config.orgId);

  function submitKey(event: FormEvent) {
    event.preventDefault();
    setError('');
    setConnecting(true);
    setAuthorized(true);
  }

  if (!authorized || connecting) {
    return (
      <main className="incident-shell">
        <section className="incident-card" aria-labelledby="cockpit-access-title">
          <p className="incident-kicker">OPERATOR ACCESS</p>
          <h1 id="cockpit-access-title">Open the operator cockpit</h1>
          <form className="incident-form" onSubmit={submitKey}>
            <label>
              Operator key
              <input
                data-testid="cockpit-operator-key"
                type="password"
                value={operatorKey}
                onChange={(event) => setOperatorKey(event.target.value)}
                autoComplete="current-password"
                required
              />
            </label>
            <button className="btn btn-primary" data-testid="cockpit-connect" disabled={connecting} type="submit">
              {connecting ? 'Connecting…' : 'Connect'}
            </button>
          </form>
          {error && <p className="incident-error" role="alert" data-testid="cockpit-access-error">{error}</p>}
        </section>
      </main>
    );
  }

  return (
    <div className="cockpit">
      <header className="cockpit-top">
        <div className="brand">FlytBase Cockpit</div>
        <div className="top-right">
          <SocketBadge />
          <a className="dashboard-link" href={`${config.apiUrl}/dashboard`} target="_blank" rel="noreferrer">
            Control panel →
          </a>
        </div>
      </header>
      <aside className="cockpit-left">
        <DeviceList />
        <TelemetryPanel />
      </aside>
      <main className="cockpit-map">
        <Suspense fallback={<div className="map-loading">Loading map…</div>}>
          <CesiumMap />
        </Suspense>
        <VideoTile operatorKey={operatorKey} />
      </main>
      <AlertToasts />
    </div>
  );
}
