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
}

function coordinates(entry: TelemetryValue | undefined): Position | null {
  if (!entry || !entry.payload || typeof entry.payload !== 'object') return null;
  const position = (entry.payload as { position?: Position }).position;
  return position && Number.isFinite(position.latitude) && Number.isFinite(position.longitude) ? position : null;
}

export function IncidentMap({ state, now, socketConnected, onSetPosition }: Props) {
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

  function tapToSet(event: PointerEvent<SVGSVGElement>) {
    if (event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * 400;
    const y = ((event.clientY - rect.top) / rect.height) * 260;
    onSetPosition({
      latitude: center.latitude + ((130 - y) * halfSpanM) / (111320 * 110),
      longitude: center.longitude + ((x - 200) * halfSpanM) / (longitudeMeters * 180),
    });
  }

  return (
    <section className="incident-panel" aria-labelledby="map-title">
      <div className="incident-panel-heading">
        <h2 id="map-title">Shared map</h2>
        <span className="incident-muted">{center.label || `${center.latitude.toFixed(4)}, ${center.longitude.toFixed(4)}`}</span>
      </div>
      <svg className="incident-map" data-testid="incident-map" viewBox="0 0 400 260" role="img" aria-label="Incident map. Tap to set your location." onPointerUp={tapToSet}>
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
      <p className="map-tap-help">Use “Share my location” or tap the map to set your location.</p>
    </section>
  );
}
