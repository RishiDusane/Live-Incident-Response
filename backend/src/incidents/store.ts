import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { applyIncidentEvent, eventSigningString, foldEvents, GENESIS_HASH } from '@cockpit/protocol';
import type { EventType, IncidentEvent, IncidentState } from '@cockpit/protocol';

export interface IncidentIdentity {
  incidentId: string;
  participantId: string;
  owner: boolean;
}

export interface CreateIncidentInput {
  clientId: string;
  title: string;
  location: { latitude: number; longitude: number; label: string };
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
  private readonly filePath: string;
  private readonly events = new Map<string, IncidentEvent[]>();
  private readonly states = new Map<string, IncidentState>();

  constructor(directory: string, private readonly operatorKey: string) {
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
    }).then(() => ({
      incidentId,
      joinUrl,
      ownerToken,
      state: this.getState(incidentId)!,
    }));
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
    const participantId = prior ? String(prior.payload.participantId) : randomUUID();
    const participantToken = this.mac(`participant:${incidentId}:${participantId}`);
    if (!prior) {
      await this.append(incidentId, participantId, clientId, 'participant.joined', {
        participantId,
        name,
        role,
        tokenHash: digest(participantToken),
      });
    }
    return { participantToken, state: this.getState(incidentId)! };
  }

  getState(incidentId: string): IncidentState | null {
    return this.states.get(incidentId) ?? null;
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
