import { THRESHOLDS } from './thresholds.js';

export const ROLES = ['firefighter', 'police', 'paramedic', 'utility', 'commander', 'pilot', 'other'] as const;
export type RoleName = (typeof ROLES)[number];

export const GENESIS_HASH = 'GENESIS';

export type Audience =
  | { type: 'all' }
  | { type: 'direct'; participantId: string }
  | { type: 'group'; participantIds: string[] };

export interface GeoPoint {
  latitude: number;
  longitude: number;
}

export type MarkerKind = 'point' | 'boundary' | 'area' | 'sector' | 'staging';

export interface MarkerGeometry {
  points: GeoPoint[];
  radiusM?: number;
}

export interface Marker {
  id: string;
  name: string;
  kind: MarkerKind;
  version: number;
  retired: boolean;
  geometry: MarkerGeometry;
  assigneeIds: string[];
  updatedAt: number;
}

export interface Participant {
  id: string;
  name: string;
  role: string;
  joinedAt: number;
  leftAt: number | null;
  connected: boolean;
  lastSeen: number;
}

export interface PositionFix {
  latitude: number;
  longitude: number;
  ts: number;
  lastMoveAt: number;
  trail: { latitude: number; longitude: number; ts: number }[];
}

export interface ChatMessage {
  id: string;
  fromId: string;
  text: string;
  audience: Audience;
  ts: number;
  deliveredTo: string[];
  clientId: string;
}

export interface Order {
  id: string;
  fromId: string;
  text: string;
  audience: Audience;
  ts: number;
  receivedBy: string[];
  ackedBy: string[];
}

export interface FieldReport {
  id: string;
  fromId: string;
  kind: string;
  text: string;
  ts: number;
  latitude: number;
  longitude: number;
  photo?: string;
  clientId: string;
}

export interface DroneRequest {
  id: string;
  fromId: string;
  kind: 'look-behind' | 'stay-on-us';
  latitude: number | null;
  longitude: number | null;
  status: 'open' | 'accepted' | 'done';
  ts: number;
  updatedAt: number;
}

export interface DroneSample {
  deviceId: string;
  latitude: number;
  longitude: number;
  height: number;
  heading: number;
  battery: number;
  status: string;
  ts: number;
}

export interface TelemetryValue {
  ts: number;
  payload: unknown;
}

export interface DroneWarning {
  deviceId: string;
  level: string;
  code: string;
  message: string;
  ts: number;
}

export interface VideoProblem {
  deviceId: string;
  detail: string;
  ts: number;
}

export interface AreaVersion {
  latitude: number;
  longitude: number;
  radiusM: number;
  version: number;
  updatedAt: number;
}

export interface IncidentState {
  id: string;
  title: string;
  status: 'live' | 'ended';
  createdAt: number;
  endedAt: number | null;
  location: { latitude: number; longitude: number; label: string };
  area: AreaVersion;
  areaHistory: AreaVersion[];
  participants: Participant[];
  droneIds: string[];
  telemetry: Record<string, Record<string, TelemetryValue>>;
  positions: Record<string, PositionFix>;
  markers: Marker[];
  messages: ChatMessage[];
  orders: Order[];
  reports: FieldReport[];
  requests: DroneRequest[];
  samples: Record<string, DroneSample>;
  warnings: DroneWarning[];
  videoProblems: VideoProblem[];
  lastSeq: number;
  chainOk: boolean;
}

export type EventType =
  | 'incident.created'
  | 'incident.area'
  | 'incident.ended'
  | 'participant.joined'
  | 'participant.left'
  | 'participant.connection'
  | 'position.report'
  | 'marker.upsert'
  | 'message.post'
  | 'message.delivered'
  | 'order.post'
  | 'order.received'
  | 'order.ack'
  | 'report.post'
  | 'request.post'
  | 'request.update'
  | 'drone.sample'
  | 'drone.warning'
  | 'video.problem';

export const CLIENT_ACTION_TYPES: EventType[] = [
  'incident.area',
  'participant.left',
  'position.report',
  'marker.upsert',
  'message.post',
  'order.post',
  'order.ack',
  'report.post',
  'request.post',
  'request.update',
  'video.problem',
];

export interface IncidentEvent {
  seq: number;
  ts: number;
  incidentId: string;
  actorId: string;
  clientId: string;
  type: EventType;
  payload: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface IncidentReviewEvent {
  seq: number;
  ts: number;
  type: EventType;
  actorId: string;
  actorName: string;
  text: string;
}

export interface IncidentReviewTimeline {
  incidentId: string;
  endedAt: number;
  events: IncidentReviewEvent[];
}

export function eventSigningString(event: Omit<IncidentEvent, 'hash'>): string {
  return JSON.stringify({
    seq: event.seq,
    ts: event.ts,
    incidentId: event.incidentId,
    actorId: event.actorId,
    clientId: event.clientId,
    type: event.type,
    payload: event.payload ?? {},
    prevHash: event.prevHash,
  });
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyChain(events: IncidentEvent[]): Promise<boolean> {
  let prev = GENESIS_HASH;
  for (const event of events) {
    if (event.prevHash !== prev) return false;
    const hash = await sha256Hex(eventSigningString(event));
    if (hash !== event.hash) return false;
    prev = event.hash;
  }
  return true;
}

const TRAIL_MAX = 40;

function asRecord(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function touch(participants: Participant[], id: string, ts: number): Participant[] {
  return participants.map((p) => (p.id === id ? { ...p, lastSeen: ts } : p));
}

export function applyIncidentEvent(state: IncidentState | null, event: IncidentEvent): IncidentState | null {
  const p = asRecord(event.payload);
  if (event.type === 'incident.created') {
    const location = asRecord(p.location);
    const lat = num(location.latitude) ?? 0;
    const lng = num(location.longitude) ?? 0;
    const area: AreaVersion = { latitude: lat, longitude: lng, radiusM: 200, version: 1, updatedAt: event.ts };
    const ownerId = String(p.ownerId ?? '');
    const owner = ownerId
      ? [{
          id: ownerId,
          name: String(p.ownerName ?? 'Incident owner'),
          role: String(p.ownerRole ?? 'commander'),
          joinedAt: event.ts,
          leftAt: null,
          connected: false,
          lastSeen: event.ts,
        }]
      : [];
    return {
      id: event.incidentId,
      title: String(p.title ?? 'Incident'),
      status: 'live',
      createdAt: event.ts,
      endedAt: null,
      location: { latitude: lat, longitude: lng, label: String(location.label ?? '') },
      area,
      areaHistory: [area],
      participants: owner,
      droneIds: Array.isArray(p.droneIds) ? p.droneIds.filter((id): id is string => typeof id === 'string') : [],
      telemetry: {},
      positions: {},
      markers: [],
      messages: [],
      orders: [],
      reports: [],
      requests: [],
      samples: {},
      warnings: [],
      videoProblems: [],
      lastSeq: event.seq,
      chainOk: true,
    };
  }
  if (!state) return state;
  const next = { ...state, lastSeq: event.seq };
  switch (event.type) {
    case 'incident.area': {
      const area: AreaVersion = {
        latitude: num(p.latitude) ?? state.area.latitude,
        longitude: num(p.longitude) ?? state.area.longitude,
        radiusM: num(p.radiusM) ?? state.area.radiusM,
        version: state.area.version + 1,
        updatedAt: event.ts,
      };
      return { ...next, area, areaHistory: [...state.areaHistory, area] };
    }
    case 'incident.ended':
      return { ...next, status: 'ended', endedAt: event.ts, participants: state.participants.map((x) => ({ ...x, connected: false })) };
    case 'participant.joined': {
      const id = String(p.participantId ?? '');
      if (!id || state.participants.some((x) => x.id === id)) return next;
      const participant: Participant = {
        id,
        name: String(p.name ?? 'Responder'),
        role: String(p.role ?? 'other'),
        joinedAt: event.ts,
        leftAt: null,
        connected: false,
        lastSeen: event.ts,
      };
      return { ...next, participants: [...state.participants, participant] };
    }
    case 'participant.left': {
      const id = String(p.participantId ?? event.actorId);
      return {
        ...next,
        participants: state.participants.map((x) => (x.id === id ? { ...x, leftAt: event.ts, connected: false, lastSeen: event.ts } : x)),
      };
    }
    case 'participant.connection': {
      const id = String(p.participantId ?? '');
      const connected = Boolean(p.connected);
      return {
        ...next,
        participants: state.participants.map((x) => (x.id === id ? { ...x, connected, lastSeen: event.ts } : x)),
      };
    }
    case 'position.report': {
      const lat = num(p.latitude);
      const lng = num(p.longitude);
      if (lat == null || lng == null) return next;
      const prev = state.positions[event.actorId];
      const moved = !prev || Math.hypot(prev.latitude - lat, prev.longitude - lng) > 0.00002;
      const trail = [...(prev?.trail ?? []), { latitude: lat, longitude: lng, ts: event.ts }].slice(-TRAIL_MAX);
      return {
        ...next,
        participants: touch(state.participants, event.actorId, event.ts),
        positions: {
          ...state.positions,
          [event.actorId]: { latitude: lat, longitude: lng, ts: event.ts, lastMoveAt: moved ? event.ts : prev!.lastMoveAt, trail },
        },
      };
    }
    case 'marker.upsert': {
      const id = String(p.id ?? '');
      if (!id) return next;
      const geometry = asRecord(p.geometry);
      const points = Array.isArray(geometry.points) ? (geometry.points as GeoPoint[]) : [];
      const version = state.markers.filter((m) => m.id === id).reduce((max, m) => Math.max(max, m.version), 0) + 1;
      const marker: Marker = {
        id,
        name: String(p.name ?? 'Marker'),
        kind: (String(p.kind ?? 'point') as MarkerKind),
        version,
        retired: false,
        geometry: { points, radiusM: num(geometry.radiusM) ?? undefined },
        assigneeIds: Array.isArray(p.assigneeIds) ? (p.assigneeIds as string[]) : [],
        updatedAt: event.ts,
      };
      const retired = state.markers.map((m) => (m.id === id && !m.retired ? { ...m, retired: true } : m));
      return { ...next, markers: [...retired, marker] };
    }
    case 'message.post': {
      const message: ChatMessage = {
        id: String(p.id ?? event.clientId),
        fromId: event.actorId,
        text: String(p.text ?? ''),
        audience: (p.audience as Audience) ?? { type: 'all' },
        ts: event.ts,
        deliveredTo: [],
        clientId: event.clientId,
      };
      return { ...next, messages: [...state.messages, message] };
    }
    case 'message.delivered': {
      const id = String(p.messageId ?? '');
      const who = String(p.participantId ?? '');
      return {
        ...next,
        messages: state.messages.map((m) => (m.id === id && who && !m.deliveredTo.includes(who) ? { ...m, deliveredTo: [...m.deliveredTo, who] } : m)),
      };
    }
    case 'order.post': {
      const order: Order = {
        id: String(p.id ?? event.clientId),
        fromId: event.actorId,
        text: String(p.text ?? ''),
        audience: (p.audience as Audience) ?? { type: 'all' },
        ts: event.ts,
        receivedBy: [],
        ackedBy: [],
      };
      return { ...next, orders: [...state.orders, order] };
    }
    case 'order.received': {
      const id = String(p.orderId ?? '');
      const who = String(p.participantId ?? '');
      return {
        ...next,
        orders: state.orders.map((o) => (o.id === id && who && !o.receivedBy.includes(who) ? { ...o, receivedBy: [...o.receivedBy, who] } : o)),
      };
    }
    case 'order.ack': {
      const id = String(p.orderId ?? '');
      return {
        ...next,
        orders: state.orders.map((o) => (o.id === id && !o.ackedBy.includes(event.actorId) ? { ...o, ackedBy: [...o.ackedBy, event.actorId] } : o)),
      };
    }
    case 'report.post': {
      const report: FieldReport = {
        id: String(p.id ?? event.clientId),
        fromId: event.actorId,
        kind: String(p.kind ?? 'note'),
        text: String(p.text ?? ''),
        ts: event.ts,
        latitude: num(p.latitude) ?? state.location.latitude,
        longitude: num(p.longitude) ?? state.location.longitude,
        photo: typeof p.photo === 'string' ? p.photo : undefined,
        clientId: event.clientId,
      };
      return { ...next, reports: [...state.reports, report] };
    }
    case 'request.post': {
      const request: DroneRequest = {
        id: String(p.id ?? event.clientId),
        fromId: event.actorId,
        kind: p.kind === 'stay-on-us' ? 'stay-on-us' : 'look-behind',
        latitude: num(p.latitude),
        longitude: num(p.longitude),
        status: 'open',
        ts: event.ts,
        updatedAt: event.ts,
      };
      return { ...next, requests: [...state.requests, request] };
    }
    case 'request.update': {
      const id = String(p.requestId ?? '');
      const status = p.status === 'done' ? 'done' : 'accepted';
      return { ...next, requests: state.requests.map((r) => (r.id === id ? { ...r, status, updatedAt: event.ts } : r)) };
    }
    case 'drone.sample': {
      const deviceId = String(p.deviceId ?? '');
      if (!deviceId) return next;
      const sample: DroneSample = {
        deviceId,
        latitude: num(p.latitude) ?? 0,
        longitude: num(p.longitude) ?? 0,
        height: num(p.height) ?? 0,
        heading: num(p.heading) ?? 0,
        battery: num(p.battery) ?? 0,
        status: String(p.status ?? ''),
        ts: event.ts,
      };
      return { ...next, samples: { ...state.samples, [deviceId]: sample } };
    }
    case 'drone.warning': {
      const warning: DroneWarning = {
        deviceId: String(p.deviceId ?? ''),
        level: String(p.level ?? 'warning'),
        code: String(p.code ?? ''),
        message: String(p.message ?? ''),
        ts: event.ts,
      };
      return { ...next, warnings: [...state.warnings, warning].slice(-40) };
    }
    case 'video.problem': {
      const problem: VideoProblem = { deviceId: String(p.deviceId ?? ''), detail: String(p.detail ?? ''), ts: event.ts };
      return { ...next, videoProblems: [...state.videoProblems, problem].slice(-40) };
    }
    default:
      return next;
  }
}

export function foldEvents(events: IncidentEvent[], untilTs?: number): IncidentState | null {
  let state: IncidentState | null = null;
  for (const event of events) {
    if (untilTs != null && event.ts > untilTs) break;
    state = applyIncidentEvent(state, event);
  }
  return state;
}

export function audienceVisible(audience: Audience | undefined, viewerId: string): boolean {
  if (!audience || audience.type === 'all') return true;
  if (audience.type === 'direct') return audience.participantId === viewerId;
  return audience.participantIds.includes(viewerId);
}

export function canSeeEvent(viewerId: string, event: IncidentEvent, leak: boolean): boolean {
  const p = asRecord(event.payload);
  if (event.type === 'message.post') {
    if (leak) return true;
    if (event.actorId === viewerId) return true;
    return audienceVisible(p.audience as Audience, viewerId);
  }
  if (event.type === 'message.delivered') {
    return event.actorId === viewerId || p.participantId === viewerId || p.fromId === viewerId;
  }
  if (event.type === 'order.post' || event.type === 'order.received' || event.type === 'order.ack') {
    if (event.actorId === viewerId || p.fromId === viewerId) return true;
    return audienceVisible(p.audience as Audience, viewerId);
  }
  return true;
}

export function filterState(state: IncidentState, viewerId: string, leak: boolean): IncidentState {
  if (leak) return state;
  return {
    ...state,
    messages: state.messages.filter((m) => m.fromId === viewerId || audienceVisible(m.audience, viewerId)),
    orders: state.orders.filter((o) => o.fromId === viewerId || audienceVisible(o.audience, viewerId)),
  };
}

export function recipientIds(audience: Audience, participants: Participant[], senderId: string): string[] {
  const active = participants.filter((p) => p.leftAt == null && p.id !== senderId).map((p) => p.id);
  if (audience.type === 'all') return active;
  if (audience.type === 'direct') return audience.participantId === senderId ? [] : [audience.participantId];
  return audience.participantIds.filter((id) => id !== senderId);
}

const SUMMARY_TYPES = new Set<EventType>([
  'incident.created',
  'incident.area',
  'participant.joined',
  'participant.left',
  'marker.upsert',
  'order.post',
  'report.post',
  'request.post',
  'request.update',
  'drone.warning',
  'video.problem',
  'incident.ended',
]);

export interface LateJoinSummary {
  area: AreaVersion;
  boundaries: Marker[];
  unackedOrders: Order[];
  recent: { seq: number; ts: number; type: EventType; text: string }[];
}

export function summarizeEvent(event: IncidentEvent): string {
  const p = asRecord(event.payload);
  switch (event.type) {
    case 'incident.created':
      return `Incident started: ${String(p.title ?? '')}`;
    case 'incident.area':
      return `Affected area updated (${String(p.radiusM ?? '')} m)`;
    case 'participant.joined':
      return `${String(p.name ?? 'Someone')} joined as ${String(p.role ?? '')}`;
    case 'participant.left':
      return 'Someone left';
    case 'marker.upsert':
      return `Marker ${String(p.name ?? '')} (${String(p.kind ?? '')})`;
    case 'order.post':
      return `Order: ${String(p.text ?? '')}`;
    case 'report.post':
      return `Report: ${String(p.text ?? p.kind ?? '')}`;
    case 'request.post':
      return p.kind === 'stay-on-us' ? 'Stay on us' : 'Look behind here';
    case 'request.update':
      return `Request ${String(p.status ?? '')}`;
    case 'drone.warning':
      return `Drone warning: ${String(p.message ?? p.code ?? '')}`;
    case 'video.problem':
      return `Video problem on ${String(p.deviceId ?? 'drone')}`;
    case 'incident.ended':
      return 'Incident ended';
    default:
      return event.type;
  }
}

export function lateJoinSummary(events: IncidentEvent[], state: IncidentState, viewerId: string, now: number, leak = false): LateJoinSummary {
  const start = now - THRESHOLDS.lateJoinWindowMs;
  const recent = events
    .filter((e) => e.ts >= start && SUMMARY_TYPES.has(e.type) && canSeeEvent(viewerId, e, leak))
    .map((e) => ({ seq: e.seq, ts: e.ts, type: e.type, text: summarizeEvent(e) }));
  const visibleOrders = leak ? state.orders : state.orders.filter((o) => o.fromId === viewerId || audienceVisible(o.audience, viewerId));
  return {
    area: state.area,
    boundaries: state.markers.filter((m) => m.kind === 'boundary' && !m.retired),
    unackedOrders: visibleOrders.filter((o) => o.fromId !== viewerId && audienceVisible(o.audience, viewerId) && !o.ackedBy.includes(viewerId)),
    recent,
  };
}

const R = 6371000;
const toRad = (d: number) => (d * Math.PI) / 180;
const toDeg = (r: number) => (r * 180) / Math.PI;

export function destinationPoint(from: GeoPoint, bearingDeg: number, distM: number): GeoPoint {
  const br = toRad(bearingDeg);
  const la1 = toRad(from.latitude);
  const lo1 = toRad(from.longitude);
  const ad = distM / R;
  const la2 = Math.asin(Math.sin(la1) * Math.cos(ad) + Math.cos(la1) * Math.sin(ad) * Math.cos(br));
  const lo2 = lo1 + Math.atan2(Math.sin(br) * Math.sin(ad) * Math.cos(la1), Math.cos(ad) - Math.sin(la1) * Math.sin(la2));
  return { latitude: toDeg(la2), longitude: ((toDeg(lo2) + 540) % 360) - 180 };
}

/** Wedge ahead of the drone. See THRESHOLDS.cameraFovDeg — this is an assumption, not a sensor reading. */
export function cameraFootprint(lat: number, lng: number, yawDeg: number): GeoPoint[] {
  const origin = { latitude: lat, longitude: lng };
  const left = yawDeg - THRESHOLDS.cameraFovDeg / 2;
  const right = yawDeg + THRESHOLDS.cameraFovDeg / 2;
  return [origin, destinationPoint(origin, left, THRESHOLDS.cameraRangeM), destinationPoint(origin, right, THRESHOLDS.cameraRangeM)];
}

export function isRecipient(audience: Audience, participantId: string, senderId: string): boolean {
  if (participantId === senderId) return false;
  return audienceVisible(audience, participantId);
}
