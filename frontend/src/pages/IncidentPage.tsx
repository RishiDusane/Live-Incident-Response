import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { io } from 'socket.io-client';
import type { IncidentReviewTimeline, IncidentState, LateJoinSummary, RoleName } from '@cockpit/protocol';
import { ROLES } from '@cockpit/protocol';
import { config } from '../config';
import { IncidentMap } from '../components/IncidentMap';
import { IncidentDronePanel } from '../components/IncidentDronePanel';
import { IncidentComms } from '../components/IncidentComms';

const TOKEN_PREFIX = 'lir-token:';
const JOIN_PREFIX = 'lir-join:';

function clientId(): string {
  return crypto.randomUUID();
}

function saveToken(incidentId: string, token: string): void {
  localStorage.setItem(`${TOKEN_PREFIX}${incidentId}`, token);
}

interface ApiError {
  error?: string;
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`${config.apiUrl}${path}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
  });
  const body = (await response.json()) as T & ApiError;
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body;
}

export function IncidentHomePage() {
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [latitude, setLatitude] = useState('18.5613');
  const [longitude, setLongitude] = useState('73.6944');
  const [operatorKey, setOperatorKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function createIncident(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await request<{ incidentId: string; joinUrl: string; ownerToken: string }>('/api/incidents', {
        method: 'POST',
        headers: { 'x-operator-key': operatorKey },
        body: JSON.stringify({ clientId: clientId(), title, location: { latitude: Number(latitude), longitude: Number(longitude), label: '' } }),
      });
      saveToken(result.incidentId, result.ownerToken);
      localStorage.setItem(`${JOIN_PREFIX}${result.incidentId}`, result.joinUrl);
      navigate(`/incident/${result.incidentId}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Incident could not be created');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="incident-shell">
      <section className="incident-card" aria-labelledby="home-title">
        <p className="incident-kicker">LIVE INCIDENT RESPONSE</p>
        <h1 id="home-title">Start an emergency response</h1>
        <p className="incident-muted">Create an incident and share its private join link with responders.</p>
        <form className="incident-form" onSubmit={createIncident}>
          <label>
            Incident name
            <input data-testid="incident-title" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={120} placeholder="e.g. North Ridge search" />
          </label>
          <label>
            Incident latitude
            <input data-testid="incident-latitude" type="number" min="-90" max="90" step="any" value={latitude} onChange={(event) => setLatitude(event.target.value)} required />
          </label>
          <label>
            Incident longitude
            <input data-testid="incident-longitude" type="number" min="-180" max="180" step="any" value={longitude} onChange={(event) => setLongitude(event.target.value)} required />
          </label>
          <label>
            Local operator key
            <input data-testid="operator-key" value={operatorKey} onChange={(event) => setOperatorKey(event.target.value)} autoComplete="off" required />
          </label>
          <button className="btn btn-primary" data-testid="create-incident" disabled={busy} type="submit">
            {busy ? 'Creating…' : 'Create incident'}
          </button>
        </form>
        {error && <p className="incident-error" role="alert" data-testid="incident-error">{error}</p>}
        <p className="incident-muted incident-footnote">Already have an invitation? Open its join link.</p>
        <Link data-testid="operator-cockpit-link" to="/cockpit">Open operator cockpit</Link>
      </section>
    </main>
  );
}

export function JoinIncidentPage() {
  const navigate = useNavigate();
  const { joinToken = '' } = useParams();
  const [name, setName] = useState('');
  const [role, setRole] = useState<RoleName>('firefighter');
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState('');

  async function joinIncident(event: FormEvent) {
    event.preventDefault();
    setJoining(true);
    setError('');
    try {
      const result = await request<{ state: IncidentState; participantToken: string; lateJoinSummary: LateJoinSummary }>('/api/incidents/join', {
        method: 'POST',
        body: JSON.stringify({ joinToken, clientId: clientId(), name, role }),
      });
      saveToken(result.state.id, result.participantToken);
      navigate(`/incident/${result.state.id}`, { state: { lateJoinSummary: result.lateJoinSummary } });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Join link could not be used');
    } finally {
      setJoining(false);
    }
  }

  return (
    <main className="incident-shell">
      <section className="incident-card" aria-labelledby="join-title">
        <p className="incident-kicker">RESPONDER JOIN</p>
        <h1 id="join-title">Join this incident</h1>
        <p className="incident-muted">Enter the name and role you want the response team to see.</p>
        <form className="incident-form" onSubmit={joinIncident}>
          <label>
            Name
            <input data-testid="join-name" value={name} onChange={(event) => setName(event.target.value)} autoComplete="name" maxLength={80} required />
          </label>
          <label>
            Role
            <select data-testid="join-role" value={role} onChange={(event) => setRole(event.target.value as RoleName)}>
              {ROLES.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
            </select>
          </label>
          <button className="btn btn-primary" data-testid="join-incident" disabled={joining || !name.trim()} type="submit">
            {joining ? 'Joining…' : 'Join incident'}
          </button>
        </form>
        {error && <p className="incident-error" role="alert" data-testid="incident-error">{error}</p>}
      </section>
    </main>
  );
}

export function IncidentRoomPage() {
  const { incidentId = '' } = useParams();
  const location = useLocation();
  const token = useMemo(() => localStorage.getItem(`${TOKEN_PREFIX}${incidentId}`) ?? '', [incidentId]);
  const lateJoinSummary = (location.state as { lateJoinSummary?: LateJoinSummary } | null)?.lateJoinSummary ?? null;
  const [state, setState] = useState<IncidentState | null>(null);
  const [owner, setOwner] = useState(false);
  const [participantId, setParticipantId] = useState('');
  const [review, setReview] = useState<IncidentReviewTimeline | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState('');
  const [error, setError] = useState('');
  const [socketConnected, setSocketConnected] = useState(false);
  const [browserOnline, setBrowserOnline] = useState(() => navigator.onLine);
  const [now, setNow] = useState(Date.now());
  const [positionMessage, setPositionMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const joinUrl = localStorage.getItem(`${JOIN_PREFIX}${incidentId}`);

  useEffect(() => {
    if (!token) {
      setError('This browser has no incident access token. Open the invitation link to join.');
      return;
    }
    let active = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const headers = { authorization: `Bearer ${token}` };
    let stateLoadSequence = 0;
    const loadState = () => {
      if (!navigator.onLine) return;
      const sequence = ++stateLoadSequence;
      void request<{ state: IncidentState; owner: boolean; participantId: string }>(`/api/incidents/${incidentId}`, { headers })
        .then((result) => {
          if (!active || sequence !== stateLoadSequence) return;
          setState(result.state);
          setOwner(result.owner);
          setParticipantId(result.participantId);
          setError('');
        })
        .catch((reason) => {
          if (active && sequence === stateLoadSequence) {
            setError(reason instanceof Error ? reason.message : 'Incident could not be loaded');
          }
        });
    };

    const socket = io(`${config.apiUrl}/incident`, { auth: { token }, transports: ['websocket'], autoConnect: false });
    const connectSocket = () => {
      if (!active || !navigator.onLine || socket.connected || socket.active) return;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      socket.connect();
    };
    const onOffline = () => {
      stateLoadSequence += 1;
      setBrowserOnline(false);
      setSocketConnected(false);
      setError('');
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      socket.disconnect();
    };
    const onOnline = () => {
      setBrowserOnline(true);
      setError('');
      loadState();
      connectSocket();
    };

    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    socket.on('incident:state', (next: IncidentState) => {
      if (active && next.id === incidentId) setState(next);
    });
    socket.on('incident:telemetry', (update: { incidentId: string; deviceId: string; attribute: string; value: { ts: number; payload: unknown } }) => {
      if (!active || update.incidentId !== incidentId) return;
      setState((current) => current ? {
        ...current,
        telemetry: {
          ...current.telemetry,
          [update.deviceId]: {
            ...(current.telemetry[update.deviceId] ?? {}),
            [update.attribute]: update.value,
          },
        },
      } : current);
    });
    socket.on('connect', () => {
      setSocketConnected(true);
      setError('');
    });
    socket.on('disconnect', (reason) => {
      setSocketConnected(false);
      if (reason === 'io server disconnect' && navigator.onLine) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connectSocket();
        }, 1000);
      }
    });
    socket.on('connect_error', (reason) => {
      setSocketConnected(false);
      if (!active) return;
      if (!navigator.onLine) return;
      setError(reason.message);
      if (!socket.active) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connectSocket();
        }, 1500);
      }
    });
    if (navigator.onLine) {
      loadState();
      connectSocket();
    } else {
      setBrowserOnline(false);
      setSocketConnected(false);
    }
    return () => {
      active = false;
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socket.disconnect();
    };
  }, [incidentId, token]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!owner || state?.status !== 'ended') return;
    let active = true;
    setReviewLoading(true);
    setReviewError('');
    void request<IncidentReviewTimeline>(`/api/incidents/${incidentId}/review`, {
      headers: { authorization: `Bearer ${token}` },
    })
      .then((result) => {
        if (active) setReview(result);
      })
      .catch((reason) => {
        if (active) setReviewError(reason instanceof Error ? reason.message : 'Review record could not be loaded');
      })
      .finally(() => {
        if (active) setReviewLoading(false);
      });
    return () => {
      active = false;
    };
  }, [incidentId, owner, state?.status, token]);

  async function reportPosition(position: { latitude: number; longitude: number }) {
    setPositionMessage('Sharing location…');
    try {
      const result = await request<{ state: IncidentState }>(`/api/incidents/${incidentId}/position`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...position, clientId: clientId() }),
      });
      setState(result.state);
      setPositionMessage('Your location is shared with this incident.');
    } catch (reason) {
      setPositionMessage(reason instanceof Error ? reason.message : 'Location could not be shared');
    }
  }

  async function upsertMarker(marker: { id: string; name: string; kind: 'point' | 'boundary'; geometry: { points: { latitude: number; longitude: number }[] } }) {
    try {
      const result = await request<{ state: IncidentState }>(`/api/incidents/${incidentId}/markers`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ ...marker, clientId: clientId(), assigneeIds: [] }),
      });
      setState(result.state);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Marker could not be saved');
    }
  }

  function shareDeviceLocation() {
    if (!navigator.geolocation) {
      setPositionMessage('Location is unavailable here. Tap the map to set it manually.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (result) => void reportPosition({ latitude: result.coords.latitude, longitude: result.coords.longitude }),
      () => setPositionMessage('Location permission was unavailable. Tap the map to set it manually.'),
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 10000 },
    );
  }

  async function finish(action: 'leave' | 'end') {
    setBusy(true);
    setError('');
    try {
      const result = await request<{ state: IncidentState }>(`/api/incidents/${incidentId}/${action}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ clientId: clientId() }),
      });
      setState(result.state);
      if (action === 'leave') {
        localStorage.removeItem(`${TOKEN_PREFIX}${incidentId}`);
        navigate('/');
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : `Could not ${action}`);
    } finally {
      setBusy(false);
    }
  }

  async function copyJoinLink() {
    if (joinUrl) await navigator.clipboard.writeText(new URL(joinUrl, window.location.origin).toString());
  }

  if (error && !state) {
    return <main className="incident-shell"><section className="incident-card"><h1>Incident unavailable</h1><p role="alert" data-testid="incident-error">{error}</p><Link to="/">Back</Link></section></main>;
  }
  if (!state && !browserOnline) return <main className="incident-shell"><p data-testid="incident-loading">Offline. Waiting for a network connection…</p></main>;
  if (!state) return <main className="incident-shell"><p data-testid="incident-loading">Loading incident…</p></main>;

  return (
    <main className="incident-shell">
      <section className="incident-card incident-room" data-testid="incident-room">
        <header className="incident-room-header">
          <div>
            <p className="incident-kicker">LIVE INCIDENT RESPONSE</p>
            <h1 data-testid="incident-name">{state.title}</h1>
          </div>
          <span className={`incident-status ${state.status}`} data-testid="incident-status">{state.status}</span>
        </header>
        {lateJoinSummary && (
          <section className="incident-panel late-join-summary" data-testid="late-join-summary" aria-labelledby="late-summary-title">
            <h2 id="late-summary-title">Scene summary</h2>
            <p className="incident-muted">
              Area radius: {lateJoinSummary.area.radiusM} m · version {lateJoinSummary.area.version}
            </p>
            <h3>Active boundaries</h3>
            {lateJoinSummary.boundaries.length
              ? <ul data-testid="late-summary-boundaries">{lateJoinSummary.boundaries.map((marker) => <li data-testid="late-summary-boundary" key={marker.id}>{marker.name}</li>)}</ul>
              : <p className="incident-muted">No active boundaries.</p>}
            <h3>Orders needing your acknowledgement</h3>
            {lateJoinSummary.unackedOrders.length
              ? <ul data-testid="late-summary-orders">{lateJoinSummary.unackedOrders.map((order) => <li data-testid="late-summary-order" key={order.id}>{order.text}</li>)}</ul>
              : <p className="incident-muted">No outstanding orders.</p>}
            <h3>Recent activity</h3>
            {lateJoinSummary.recent.length
              ? <ol data-testid="late-summary-events">{lateJoinSummary.recent.map((event) => <li data-seq={event.seq} key={event.seq}>{event.text}</li>)}</ol>
              : <p className="incident-muted">No recent activity.</p>}
          </section>
        )}
        {owner && joinUrl && state.status === 'live' && (
          <div className="join-link-box">
            <label htmlFor="join-link">Responder invitation</label>
            <div className="join-link-row">
              <input id="join-link" data-testid="incident-join-link" readOnly value={new URL(joinUrl, window.location.origin).toString()} />
              <button className="btn btn-small" type="button" onClick={copyJoinLink}>Copy link</button>
            </div>
          </div>
        )}
        {error && <p className="incident-error" role="alert" data-testid="incident-error">{error}</p>}
        <section aria-labelledby="roster-title">
          <h2 id="roster-title">Responders <span data-testid="roster-count">{state.participants.filter((person) => person.leftAt === null).length}</span></h2>
          <ul className="responder-list" data-testid="responder-roster">
            {state.participants.filter((person) => person.leftAt === null).map((person) => (
              <li key={person.id} data-testid="responder-row" data-participant-id={person.id}>
                <span className="responder-avatar">{person.name.slice(0, 1).toUpperCase()}</span>
                <span className="responder-description"><strong>{person.name}</strong><small>{person.role}</small></span>
                <span className={`responder-connection ${person.connected ? 'connected' : 'disconnected'}`} data-testid="responder-connection">
                  {person.connected ? 'connected' : 'disconnected'}
                </span>
              </li>
            ))}
          </ul>
        </section>
        <div className="incident-live-status">
          <span data-testid="incident-connection" data-freshness={socketConnected ? 'live' : 'disconnected'}>
            {socketConnected ? 'Live connection' : 'Reconnecting'}
          </span>
          <button className="btn btn-small" data-testid="share-location" type="button" onClick={shareDeviceLocation} disabled={state.status !== 'live'}>
            Share my location
          </button>
        </div>
        {positionMessage && <p className="incident-muted" data-testid="position-message">{positionMessage}</p>}
        <IncidentMap
          state={state}
          now={now}
          socketConnected={socketConnected}
          onSetPosition={(position) => void reportPosition(position)}
          onUpsertMarker={(marker) => void upsertMarker(marker)}
        />
        <IncidentDronePanel state={state} token={token} now={now} socketConnected={socketConnected} />
        {participantId && (
          <IncidentComms
            key={incidentId}
            incidentId={incidentId}
            token={token}
            participantId={participantId}
            state={state}
            socketConnected={socketConnected}
            onState={setState}
          />
        )}
        {owner && state.status === 'ended' && (
          <section className="incident-panel" data-testid="review-timeline" aria-labelledby="review-title">
            <h2 id="review-title">Read-only incident review</h2>
            {reviewLoading && <p data-testid="review-loading">Loading review…</p>}
            {reviewError && <p className="incident-error" role="alert" data-testid="review-error">{reviewError}</p>}
            {review && (
              <ol className="review-events">
                {review.events.map((event) => (
                  <li
                    data-testid="review-event"
                    data-seq={event.seq}
                    data-event-type={event.type}
                    data-actor-id={event.actorId}
                    data-actor-name={event.actorName}
                    key={event.seq}
                  >
                    <time dateTime={new Date(event.ts).toISOString()}>{new Date(event.ts).toLocaleString()}</time>
                    <strong>{event.actorName}</strong>
                    <span>{event.text}</span>
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}
        <div className="incident-actions">
          {owner && state.status === 'live'
            ? <button className="btn btn-danger" data-testid="end-incident" disabled={busy} onClick={() => void finish('end')}>End incident</button>
            : !owner && state.status === 'live'
              ? <button className="btn" data-testid="leave-incident" disabled={busy} onClick={() => void finish('leave')}>Leave incident</button>
              : null}
          <Link to="/">Home</Link>
        </div>
      </section>
    </main>
  );
}
