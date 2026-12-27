import { useState } from 'react';
import type { IncidentState, TelemetryValue } from '@cockpit/protocol';
import { classifyAge } from '@cockpit/protocol';
import type { PointerEvent } from 'react';

interface Position {
  latitude: number;
  longitude: number;
}

interface Props {
  state: IncidentState;
  now: number;
  socketConnected: boolean;
  onSetPosition: (position: Position) => void;
  onUpsertMarker: (marker: { id: string; name: string; kind: 'point' | 'boundary'; geometry: { points: Position[] } }) => void;
}

function coordinates(entry: TelemetryValue | undefined): Position | null {
  if (!entry || !entry.payload || typeof entry.payload !== 'object') return null;
  const position = (entry.payload as { position?: Position }).position;
  return position && Number.isFinite(position.latitude) && Number.isFinite(position.longitude) ? position : null;
}

export function IncidentMap({ state, now, socketConnected, onSetPosition, onUpsertMarker }: Props) {
  const [mode, setMode] = useState<'position' | 'point' | 'boundary'>('position');
  const [markerId, setMarkerId] = useState('');
  const [markerName, setMarkerName] = useState('No-go boundary');
  const [boundaryPoints, setBoundaryPoints] = useState<Position[]>([]);
  const center = state.location;
  const halfSpanM = Math.max(600, state.area.radiusM * 2);
  const longitudeMeters = 111320 * Math.max(0.2, Math.cos((center.latitude * Math.PI) / 180));
  const project = (point: Position) => ({
    x: 200 + ((point.longitude - center.longitude) * longitudeMeters * 180) / halfSpanM,
    y: 130 - ((point.latitude - center.latitude) * 111320 * 110) / halfSpanM,
  });
  const pin = (point: Position) => {
    const position = project(point);
    return { x: Math.max(8, Math.min(392, position.x)), y: Math.max(8, Math.min(252, position.y)) };
  };
  const areaRadius = Math.min(108, (state.area.radiusM / halfSpanM) * 110);
  const dronePositions = state.droneIds.flatMap((deviceId) => {
    const entry = state.telemetry[deviceId]?.global_position;
    const position = coordinates(entry);
    if (!position || !entry) return [];
    return [{
      deviceId,
      entry,
      position,
      pin: pin(position),
      heading: Number((state.telemetry[deviceId]?.attitude?.payload as { yaw?: number } | undefined)?.yaw ?? 0),
    }];
  });

  function pointAt(event: PointerEvent<SVGSVGElement>): Position {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * 400;
    const y = ((event.clientY - rect.top) / rect.height) * 260;
    return {
      latitude: center.latitude + ((130 - y) * halfSpanM) / (111320 * 110),
      longitude: center.longitude + ((x - 200) * halfSpanM) / (longitudeMeters * 180),
    };
  }

  function handleMapTap(event: PointerEvent<SVGSVGElement>) {
    if (event.button !== 0) return;
    const point = pointAt(event);
    if (mode === 'position') {
      onSetPosition(point);
      return;
    }
    if (mode === 'boundary') {
      setBoundaryPoints((current) => [...current, point].slice(-30));
      return;
    }
    const id = markerId || crypto.randomUUID();
    const existing = state.markers.find((marker) => marker.id === id && !marker.retired);
    onUpsertMarker({
      id,
      name: markerName || 'Marker',
      kind: 'point',
      geometry: { points: [point] },
    });
    setMarkerId(id);
    if (existing) setMarkerName(existing.name);
  }

  function saveBoundary() {
    if (boundaryPoints.length < 3) return;
    const id = markerId || crypto.randomUUID();
    const existing = state.markers.find((marker) => marker.id === id && !marker.retired);
    onUpsertMarker({
      id,
      name: markerName || 'No-go boundary',
      kind: 'boundary',
      geometry: { points: boundaryPoints },
    });
    setMarkerId(id);
    if (existing) setMarkerName(existing.name);
    setBoundaryPoints([]);
  }

  return (
    <section className="incident-panel" aria-labelledby="map-title">
      <div className="incident-panel-heading">
        <h2 id="map-title">Shared map</h2>
        <span className="incident-muted">{center.label || `${center.latitude.toFixed(4)}, ${center.longitude.toFixed(4)}`}</span>
      </div>
      <svg className="incident-map" data-testid="incident-map" viewBox="0 0 400 260" role="img" aria-label="Incident map. Tap to set your location or place a marker." onPointerUp={handleMapTap}>
        <defs>
          <pattern id="map-grid" width="32" height="32" patternUnits="userSpaceOnUse">
            <path d="M 32 0 L 0 0 0 32" fill="none" stroke="#ffffff12" strokeWidth="1" />
          </pattern>
        </defs>
        <rect width="400" height="260" rx="12" fill="#19232b" />
        <rect width="400" height="260" rx="12" fill="url(#map-grid)" />
        <circle cx="200" cy="130" r={areaRadius} fill="#f8473a25" stroke="#f8473a" strokeDasharray="5 4" />
        <g data-testid="incident-location" aria-label="Incident location">
          <circle cx="200" cy="130" r="7" fill="#fdb022" stroke="#fff" strokeWidth="2" />
          <text x="211" y="126" fill="#fff" fontSize="10">Incident</text>
        </g>
        {state.markers.filter((marker) => !marker.retired).map((marker) => {
          const points = marker.geometry.points.map((point) => pin(point));
          const pointList = points.map((point) => `${point.x},${point.y}`).join(' ');
          return (
            <g key={marker.id} data-testid={`map-marker-${marker.id}`} data-version={marker.version} data-kind={marker.kind}>
              {marker.kind === 'boundary' || marker.kind === 'sector'
                ? <polygon points={pointList} fill="#f8473a20" stroke="#fb9189" strokeWidth="2" strokeDasharray="5 3" />
                : <circle cx={points[0]?.x ?? 0} cy={points[0]?.y ?? 0} r="7" fill="#bb9eff" stroke="#fff" strokeWidth="2" />}
              <text x={(points[0]?.x ?? 0) + 10} y={(points[0]?.y ?? 0) + 4} fill="#f2eaff" fontSize="9">{marker.name}</text>
            </g>
          );
        })}
        {dronePositions.map(({ deviceId, entry, position, pin: at, heading }) => (
          <g key={deviceId} data-testid={`map-drone-${deviceId}`} data-latitude={position.latitude} data-longitude={position.longitude} data-freshness={classifyAge(now - entry.ts, true, socketConnected)} transform={`translate(${at.x} ${at.y})`}>
            <path d="M 0 -12 L 8 8 L 0 4 L -8 8 Z" fill="#72b7ff" stroke="#101822" strokeWidth="2" transform={`rotate(${heading})`} />
            <text x="10" y="4" fill="#eaf4ff" fontSize="10">{deviceId}</text>
          </g>
        ))}
        {state.participants.filter((person) => person.leftAt === null).map((person) => {
          const position = state.positions[person.id];
          if (!position) return null;
          const at = pin(position);
          const freshness = classifyAge(now - position.ts, true, person.connected);
          return (
            <g key={person.id} data-testid={`map-person-${person.id}`} data-latitude={position.latitude} data-longitude={position.longitude} data-freshness={freshness} transform={`translate(${at.x} ${at.y})`}>
              <circle r="7" fill="#78cea7" stroke="#101822" strokeWidth="2" />
              <text x="10" y="4" fill="#eafff3" fontSize="10">{person.name}</text>
              <text x="10" y="14" fill="#ffffff8a" fontSize="8">{freshness}</text>
            </g>
          );
        })}
      </svg>
      <div className="map-edit-controls">
        <label>
          Map action
          <select data-testid="map-mode" value={mode} onChange={(event) => {
            setMode(event.target.value as typeof mode);
            setBoundaryPoints([]);
          }}>
            <option value="position">Set my position</option>
            <option value="point">Place marker</option>
            <option value="boundary">Draw no-go boundary</option>
          </select>
        </label>
        {mode !== 'position' && (
          <>
            <label>
              Marker name
              <input data-testid="marker-name" value={markerName} maxLength={80} onChange={(event) => setMarkerName(event.target.value)} />
            </label>
            <label>
              Edit marker
              <select data-testid="marker-target" value={markerId} onChange={(event) => {
                const nextId = event.target.value;
                setMarkerId(nextId);
                const existing = state.markers.find((marker) => marker.id === nextId && !marker.retired);
                if (existing) setMarkerName(existing.name);
              }}>
                <option value="">New marker</option>
                {state.markers.filter((marker) => !marker.retired).map((marker) => (
                  <option key={marker.id} value={marker.id}>{marker.name} · v{marker.version}</option>
                ))}
              </select>
            </label>
            {mode === 'boundary' && (
              <div className="boundary-actions">
                <span data-testid="boundary-point-count">{boundaryPoints.length} boundary points</span>
                <button className="btn btn-small" data-testid="save-boundary" type="button" disabled={boundaryPoints.length < 3 || state.status !== 'live'} onClick={saveBoundary}>
                  Save boundary
                </button>
                <button className="btn btn-small" type="button" onClick={() => setBoundaryPoints([])}>Clear points</button>
              </div>
            )}
          </>
        )}
      </div>
      {boundaryPoints.length > 0 && <p className="map-tap-help" data-testid="boundary-draft">Tap the map to add boundary vertices.</p>}
      <p className="map-tap-help">{mode === 'position' ? 'Use “Share my location” or tap the map to set your location.' : mode === 'boundary' ? 'Tap at least three boundary points, then save.' : 'Tap the map to place or update a marker.'}</p>
    </section>
  );
}
