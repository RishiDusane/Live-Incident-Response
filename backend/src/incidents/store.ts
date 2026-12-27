import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { applyIncidentEvent, audienceVisible, eventSigningString, foldEvents, GENESIS_HASH, THRESHOLDS } from '@cockpit/protocol';
import type { Audience, EventType, IncidentEvent, IncidentState, MarkerGeometry, MarkerKind, TelemetryValue } from '@cockpit/protocol';
import type { BugMode } from '../bug-injections.js';

export interface IncidentIdentity {
  incidentId: string;
  participantId: string;
  owner: boolean;
}

export interface CreateIncidentInput {
  clientId: string;
  title: string;
  location: { latitude: number; longitude: number; label: string };
  droneIds: string[];
  initialTelemetry: Array<{ deviceId: string; attribute: string; payload: unknown }>;
}

export interface CreateIncidentResult {
  incidentId: string;
  joinUrl: string;
  ownerToken: string;
  state: IncidentState;
}

export interface JoinIncidentResult {
  participantToken: string;
  state: IncidentState;
}

export interface IncidentTelemetryUpdate {
  incidentId: string;
  deviceId: string;
  attribute: string;
  value: TelemetryValue;
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super('clientId was already used for a different action');
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function equalHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

export class IncidentStore {
  readonly bugMode: BugMode | null;
  private readonly filePath: string;
  private readonly events = new Map<string, IncidentEvent[]>();
  private readonly states = new Map<string, IncidentState>();
  private readonly telemetry = new Map<string, Record<string, Record<string, TelemetryValue>>>();
  private readonly lastSampleAt = new Map<string, number>();

  constructor(directory: string, private readonly operatorKey: string, bugMode: BugMode | null = null) {
    this.bugMode = bugMode;
    mkdirSync(directory, { recursive: true });
    this.filePath = join(directory, 'events.jsonl');
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    const contents = readFileSync(this.filePath, 'utf8');
    let lineNumber = 0;
    for (const line of contents.split(/\r?\n/)) {
      if (!line) continue;
      lineNumber++;
      let event: IncidentEvent;
      try {
        event = JSON.parse(line) as IncidentEvent;
      } catch {
        throw new Error(`Invalid incident event JSON at line ${lineNumber}`);
      }
      const prior = this.events.get(event.incidentId) ?? [];
      const previousHash = prior.at(-1)?.hash ?? GENESIS_HASH;
      const expectedHash = createHash('sha256').update(eventSigningString(event)).digest('hex');
      if (event.seq !== prior.length + 1 || event.prevHash !== previousHash || event.hash !== expectedHash) {
        throw new Error(`Invalid incident event chain at line ${lineNumber}`);
      }
      prior.push(event);
      this.events.set(event.incidentId, prior);
      const rebuilt = applyIncidentEvent(this.states.get(event.incidentId) ?? null, event);
      if (!rebuilt) throw new Error(`Unable to rebuild incident at line ${lineNumber}`);
      this.states.set(event.incidentId, rebuilt);
    }
  }

  private mac(value: string): string {
    return createHmac('sha256', this.operatorKey).update(value).digest('base64url');
  }

  private videoUrl(incidentId: string, deviceId: string): string {
    const state = this.states.get(incidentId);
    const droneIds = state?.droneIds ?? [];
    let videoDeviceId = deviceId;
    if (this.bugMode === 'wrong-drone' && droneIds.length > 1) {
      const currentIndex = droneIds.indexOf(deviceId);
      videoDeviceId = droneIds[(currentIndex + 1 + droneIds.length) % droneIds.length];
    }
    return `/api/incidents/${incidentId}/video/${encodeURIComponent(videoDeviceId)}/whep`;
  }

  private async append(
    incidentId: string,
    actorId: string,
    clientId: string,
    type: EventType,
    payload: Record<string, unknown>,
  ): Promise<IncidentEvent> {
    const existing = (this.events.get(incidentId) ?? []).find((event) => event.clientId === clientId);
    if (existing) {
      if (existing.actorId === actorId && existing.type === type) return existing;
      throw new IdempotencyConflictError();
    }
    const previous = this.events.get(incidentId) ?? [];
    const unsigned = {
      seq: previous.length + 1,
      ts: Date.now(),
      incidentId,
      actorId,
      clientId,
      type,
      payload,
      prevHash: previous.at(-1)?.hash ?? GENESIS_HASH,
    };
    const event: IncidentEvent = {
      ...unsigned,
      hash: createHash('sha256').update(eventSigningString(unsigned)).digest('hex'),
    };
    appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, 'utf8');
    previous.push(event);
    this.events.set(incidentId, previous);
    const state = applyIncidentEvent(this.states.get(incidentId) ?? null, event);
    if (!state) throw new Error(`Incident ${incidentId} has no initial event`);
    this.states.set(incidentId, state);
    return event;
  }

  create(input: CreateIncidentInput): Promise<CreateIncidentResult> {
    const existing = [...this.events.values()]
      .flat()
      .find((event) => event.type === 'incident.created' && event.clientId === input.clientId);
    if (existing) {
      this.initializeTelemetry(existing.incidentId, input.initialTelemetry);
      const ownerToken = this.mac(`owner:${existing.incidentId}:${input.clientId}`);
      const linkSecret = this.mac(`join:${existing.incidentId}:${input.clientId}`);
      return Promise.resolve({
        incidentId: existing.incidentId,
        joinUrl: `/join/${existing.incidentId}.${linkSecret}`,
        ownerToken,
        state: this.getState(existing.incidentId)!,
      });
    }

    const incidentId = randomUUID();
    const ownerId = randomUUID();
    const ownerToken = this.mac(`owner:${incidentId}:${input.clientId}`);
    const linkSecret = this.mac(`join:${incidentId}:${input.clientId}`);
    const joinUrl = `/join/${incidentId}.${linkSecret}`;
    const joinSecretHash = digest(linkSecret);
    const ownerTokenHash = digest(ownerToken);
    return this.append(incidentId, ownerId, input.clientId, 'incident.created', {
      title: input.title,
      location: input.location,
      ownerId,
      ownerName: 'Incident owner',
      ownerRole: 'commander',
      ownerTokenHash,
      joinSecretHash,
      droneIds: input.droneIds,
    }).then(() => {
      this.initializeTelemetry(incidentId, input.initialTelemetry);
      return {
        incidentId,
        joinUrl,
        ownerToken,
        state: this.getState(incidentId)!,
      };
    });
  }

  private initializeTelemetry(incidentId: string, initialTelemetry: CreateIncidentInput['initialTelemetry']): void {
    const state = this.states.get(incidentId);
    if (!state || initialTelemetry.length === 0) return;
    const byDevice = this.telemetry.get(incidentId) ?? {};
    for (const { deviceId, attribute, payload } of initialTelemetry) {
      if (!state.droneIds.includes(deviceId)) continue;
      const byAttribute = byDevice[deviceId] ?? {};
      let nextPayload = payload;
      if (attribute === 'video' && payload && typeof payload === 'object') {
        const video = payload as { enabled?: unknown };
        nextPayload = {
          ...video,
          url: video.enabled === true ? this.videoUrl(incidentId, deviceId) : null,
        };
      }
      byDevice[deviceId] = {
        ...byAttribute,
        [attribute]: { ts: Date.now(), payload: nextPayload },
      };
    }
    this.telemetry.set(incidentId, byDevice);
  }

  async join(joinToken: string, clientId: string, name: string, role: string): Promise<JoinIncidentResult | null> {
    const separator = joinToken.indexOf('.');
    if (separator <= 0) return null;
    const incidentId = joinToken.slice(0, separator);
    const secret = joinToken.slice(separator + 1);
    const created = this.events.get(incidentId)?.find((event) => event.type === 'incident.created');
    if (!created || !equalHex(String(created.payload.joinSecretHash ?? ''), digest(secret))) return null;
    const state = this.getState(incidentId);
    if (!state || state.status !== 'live') return null;

    const prior = this.events.get(incidentId)?.find((event) => event.type === 'participant.joined' && event.clientId === clientId);
    const participantId = prior && this.bugMode !== 'double-join' ? String(prior.payload.participantId) : randomUUID();
    const participantToken = this.mac(`participant:${incidentId}:${participantId}`);
    if (!prior || this.bugMode === 'double-join') {
      const eventClientId = prior ? `${clientId}:duplicate:${randomUUID()}` : clientId;
      await this.append(incidentId, participantId, eventClientId, 'participant.joined', {
        participantId,
        name,
        role,
        tokenHash: digest(participantToken),
      });
    }
    return { participantToken, state: this.getState(incidentId)! };
  }

  getState(incidentId: string): IncidentState | null {
    const state = this.states.get(incidentId);
    if (!state) return null;
    return { ...state, telemetry: structuredClone(this.telemetry.get(incidentId) ?? {}) };
  }

  async publishTelemetry(topic: string, payload: unknown, observedAt = Date.now()): Promise<IncidentTelemetryUpdate[]> {
    const parts = topic.split('/');
    if (parts.length !== 4 || parts[2] !== 'telemetry') return [];
    const [, deviceId, , attribute] = parts;
    if (!deviceId || !attribute) return [];
    const now = observedAt;
    const updates: IncidentTelemetryUpdate[] = [];
    for (const [incidentId, incident] of this.states) {
      if (incident.status !== 'live' || !incident.droneIds.includes(deviceId)) continue;
      const byDevice = this.telemetry.get(incidentId) ?? {};
      const byAttribute = byDevice[deviceId] ?? {};
      let nextPayload = payload;
      if (attribute === 'video' && payload && typeof payload === 'object') {
        const video = payload as { enabled?: unknown };
        nextPayload = {
          ...video,
          url: video.enabled === true ? this.videoUrl(incidentId, deviceId) : null,
        };
      }
      const value = { ts: this.bugMode === 'fake-live' ? Date.now() : now, payload: nextPayload };
      this.telemetry.set(incidentId, {
        ...byDevice,
        [deviceId]: { ...byAttribute, [attribute]: value },
      });
      updates.push({ incidentId, deviceId, attribute, value });

      if (attribute === 'global_position') await this.sampleDrone(incidentId, deviceId, now);
    }
    return updates;
  }

  private async sampleDrone(incidentId: string, deviceId: string, now: number): Promise<void> {
    const sampleKey = `${incidentId}:${deviceId}`;
    const previousTs = this.lastSampleAt.get(sampleKey) ?? this.states.get(incidentId)?.samples[deviceId]?.ts ?? 0;
    if (now - previousTs < THRESHOLDS.droneSampleMs) return;
    const telemetry = this.telemetry.get(incidentId)?.[deviceId] ?? {};
    const positionPayload = (telemetry.global_position?.payload ?? {}) as {
      position?: { latitude?: number; longitude?: number; height?: number };
    };
    const position = positionPayload.position ?? {};
    const numberOrZero = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0;
    const attitude = (telemetry.attitude?.payload ?? {}) as { yaw?: number };
    const battery = (telemetry.battery?.payload ?? {}) as { percent?: number };
    const flight = (telemetry.flight_status?.payload ?? {}) as { flight_status?: string };
    await this.append(incidentId, 'system', `drone-sample:${deviceId}:${now}`, 'drone.sample', {
      deviceId,
      latitude: numberOrZero(position.latitude),
      longitude: numberOrZero(position.longitude),
      height: numberOrZero(position.height),
      heading: numberOrZero(attitude.yaw),
      battery: numberOrZero(battery.percent),
      status: String(flight.flight_status ?? ''),
    });
    this.lastSampleAt.set(sampleKey, now);
  }

  eventsFor(incidentId: string): IncidentEvent[] {
    return [...(this.events.get(incidentId) ?? [])];
  }

  authenticate(token: string): IncidentIdentity | null {
    const tokenHash = digest(token);
    for (const [incidentId, events] of this.events) {
      const created = events.find((event) => event.type === 'incident.created');
      if (created && equalHex(String(created.payload.ownerTokenHash ?? ''), tokenHash)) {
        return { incidentId, participantId: String(created.payload.ownerId), owner: true };
      }
      for (const event of events) {
        if (event.type !== 'participant.joined' || !equalHex(String(event.payload.tokenHash ?? ''), tokenHash)) continue;
        const participantId = String(event.payload.participantId);
        const left = events.some(
          (candidate) =>
            candidate.type === 'participant.left' &&
            String(candidate.payload.participantId ?? candidate.actorId) === participantId,
        );
        if (!left) return { incidentId, participantId, owner: false };
      }
    }
    return null;
  }

  async leave(identity: IncidentIdentity, clientId: string): Promise<IncidentState | null> {
    if (identity.owner) return null;
    const state = this.getState(identity.incidentId);
    if (!state || state.status !== 'live') return null;
    await this.append(identity.incidentId, identity.participantId, clientId, 'participant.left', {
      participantId: identity.participantId,
    });
    return this.getState(identity.incidentId);
  }

  async reportPosition(identity: IncidentIdentity, clientId: string, latitude: number, longitude: number): Promise<IncidentState | null> {
    const state = this.getState(identity.incidentId);
    const participant = state?.participants.find((entry) => entry.id === identity.participantId);
    if (!state || state.status !== 'live' || !participant || participant.leftAt !== null) return null;
    await this.append(identity.incidentId, identity.participantId, clientId, 'position.report', { latitude, longitude });
    return this.getState(identity.incidentId);
  }

  async upsertMarker(
    identity: IncidentIdentity,
    clientId: string,
    marker: { id: string; name: string; kind: MarkerKind; geometry: MarkerGeometry; assigneeIds: string[] },
  ): Promise<IncidentState | null> {
    const state = this.getState(identity.incidentId);
    const participant = state?.participants.find((entry) => entry.id === identity.participantId);
    if (!state || state.status !== 'live' || !participant || participant.leftAt !== null) return null;
    await this.append(identity.incidentId, identity.participantId, clientId, 'marker.upsert', marker);
    return this.getState(identity.incidentId);
  }

  private audienceAllowed(state: IncidentState, senderId: string, audience: Audience): boolean {
    if (audience.type === 'all') return true;
    const ids = audience.type === 'direct' ? [audience.participantId] : audience.participantIds;
    const active = new Set(state.participants.filter((person) => person.leftAt === null).map((person) => person.id));
    return ids.length > 0 && new Set(ids).size === ids.length && ids.every((id) => id !== senderId && active.has(id));
  }

  async postMessage(identity: IncidentIdentity, clientId: string, text: string, audience: Audience): Promise<IncidentState | null> {
    const state = this.getState(identity.incidentId);
    const participant = state?.participants.find((entry) => entry.id === identity.participantId);
    if (!state || state.status !== 'live' || !participant || participant.leftAt !== null || !this.audienceAllowed(state, identity.participantId, audience)) return null;
    await this.append(identity.incidentId, identity.participantId, clientId, 'message.post', {
      id: randomUUID(),
      text,
      audience,
    });
    return this.getState(identity.incidentId);
  }

  async postOrder(identity: IncidentIdentity, clientId: string, text: string, audience: Audience): Promise<IncidentState | null> {
    const state = this.getState(identity.incidentId);
    const participant = state?.participants.find((entry) => entry.id === identity.participantId);
    if (!state || state.status !== 'live' || !participant || participant.leftAt !== null || !this.audienceAllowed(state, identity.participantId, audience)) return null;
    await this.append(identity.incidentId, identity.participantId, clientId, 'order.post', {
      id: randomUUID(),
      text,
      audience,
    });
    return this.getState(identity.incidentId);
  }

  async acknowledgeOrder(identity: IncidentIdentity, clientId: string, orderId: string): Promise<IncidentState | null> {
    const state = this.getState(identity.incidentId);
    const participant = state?.participants.find((entry) => entry.id === identity.participantId);
    const order = state?.orders.find((entry) => entry.id === orderId);
    if (
      !state || state.status !== 'live' || !participant || participant.leftAt !== null ||
      !order || order.fromId === identity.participantId || !audienceVisible(order.audience, identity.participantId)
    ) return null;
    await this.append(identity.incidentId, identity.participantId, clientId, 'order.ack', { orderId });
    return this.getState(identity.incidentId);
  }

  async markDelivered(identity: IncidentIdentity): Promise<IncidentState | null> {
    const state = this.getState(identity.incidentId);
    const participant = state?.participants.find((entry) => entry.id === identity.participantId);
    if (!state || state.status !== 'live' || !participant || participant.leftAt !== null || !participant.connected) return state;
    for (const message of state.messages) {
      if (message.fromId === participant.id || !audienceVisible(message.audience, participant.id) || message.deliveredTo.includes(participant.id)) continue;
      await this.append(state.id, participant.id, `message-delivered:${message.id}:${participant.id}`, 'message.delivered', {
        messageId: message.id,
        participantId: participant.id,
      });
    }
    const latest = this.getState(identity.incidentId);
    if (!latest) return null;
    for (const order of latest.orders) {
      if (order.fromId === participant.id || !audienceVisible(order.audience, participant.id) || order.receivedBy.includes(participant.id)) continue;
      await this.append(latest.id, participant.id, `order-received:${order.id}:${participant.id}`, 'order.received', {
        orderId: order.id,
        participantId: participant.id,
      });
    }
    return this.getState(identity.incidentId);
  }

  async end(identity: IncidentIdentity, clientId: string): Promise<IncidentState | null> {
    if (!identity.owner) return null;
    const state = this.getState(identity.incidentId);
    if (!state) return null;
    if (state.status !== 'ended') {
      await this.append(identity.incidentId, identity.participantId, clientId, 'incident.ended', {});
    }
    return this.getState(identity.incidentId);
  }

  async setConnection(identity: IncidentIdentity, connected: boolean): Promise<IncidentState | null> {
    const state = this.getState(identity.incidentId);
    if (!state || state.status !== 'live') return state;
    const participant = state.participants.find((entry) => entry.id === identity.participantId);
    if (!participant || participant.leftAt !== null || participant.connected === connected) return state;
    await this.append(
      identity.incidentId,
      identity.participantId,
      `connection:${identity.participantId}:${connected ? 'up' : 'down'}:${randomUUID()}`,
      'participant.connection',
      { participantId: identity.participantId, connected },
    );
    return this.getState(identity.incidentId);
  }

  allStates(): IncidentState[] {
    return [...this.states.values()];
  }
}
