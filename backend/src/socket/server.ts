import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { timingSafeEqual } from 'node:crypto';
import { CLIENT_EVENTS, SIM_EVENTS } from '@cockpit/protocol';
import type { Command, CommandAck, PublishMessage } from '@cockpit/protocol';
import type { RetainedStore } from './retained.js';
import type { FaultController } from '../control/faults.js';
import type { IncidentState } from '@cockpit/protocol';
import { IncidentStore } from '../incidents/store.js';
import { publishIncidentState } from '../incidents/broadcast.js';

export interface SocketDeps {
  operatorKey: string;
  incidents: IncidentStore;
  simSharedSecret: string;
  corsOrigin: string[];
  retained: RetainedStore;
  onCommand: (cmd: Command) => Promise<CommandAck>;
  onSimStatus: (connected: boolean) => void;
  /** Set after construction so the controller can kick sockets through the hub. */
  faults?: () => FaultController | undefined;
}

export interface SocketHub {
  io: Server;
  incidentIo: ReturnType<Server['of']>;
  publish: (msg: PublishMessage) => void;
  publishIncident: (state: IncidentState) => void;
  kickClients: () => void;
  kickSimulator: () => void;
}

export function attachSocket(httpServer: HttpServer, deps: SocketDeps): SocketHub {
  const origin = deps.corsOrigin.includes('*') ? '*' : deps.corsOrigin;
  const io = new Server(httpServer, { cors: { origin }, pingInterval: 4000, pingTimeout: 6000 });
  const incidentIo = io.of('/incident');

  const faults = () => deps.faults?.();

  const publish = (msg: PublishMessage) => {
    const f = faults();
    if (f?.shouldDrop(msg.topic)) return;
    if (!msg.topic.endsWith('/alerts')) deps.retained.set(msg.topic, msg.payload);
    const observedAt = Date.now();
    const emit = () => {
      io.of('/').to(msg.topic).emit(msg.topic, msg.payload);
      void deps.incidents.publishTelemetry(msg.topic, msg.payload, observedAt).then((updates) => {
        for (const update of updates) {
          incidentIo.to(`incident:${update.incidentId}`).emit('incident:telemetry', update);
        }
      }).catch((error: unknown) => {
        console.error(`[backend] incident telemetry publish failed: ${(error as Error).message}`);
      });
    };
    const delay = f?.delayFor() ?? 0;
    if (delay > 0) setTimeout(emit, delay);
    else emit();
  };

  io.of('/').use((socket, next) => {
    if (faults()?.socketRefused()) return next(new Error('unavailable'));
    const supplied = Buffer.from(String(socket.handshake.auth?.operatorKey ?? ''));
    const expected = Buffer.from(deps.operatorKey);
    if (supplied.length !== expected.length || supplied.length === 0 || !timingSafeEqual(supplied, expected)) {
      return next(new Error('operator key required'));
    }
    next();
  });

  io.of('/').on('connection', (socket) => {
    socket.on(CLIENT_EVENTS.SUBSCRIBE, ({ topic }: { topic: string }) => {
      if (typeof topic !== 'string') return;
      socket.join(topic);
      const last = deps.retained.get(topic);
      if (last !== undefined) socket.emit(topic, last);
    });

    socket.on(CLIENT_EVENTS.UNSUBSCRIBE, ({ topic }: { topic: string }) => {
      if (typeof topic === 'string') socket.leave(topic);
    });

    socket.on(CLIENT_EVENTS.COMMAND, async (cmd: Command, ack?: (a: CommandAck) => void) => {
      const reply = (a: CommandAck) => ack?.(a);
      if (!cmd || typeof cmd.deviceId !== 'string' || typeof cmd.type !== 'string') {
        return reply({ ok: false, error: 'invalid command' });
      }
      reply(await deps.onCommand(cmd));
    });
  });

  incidentIo.use((socket, next) => {
    if (faults()?.socketRefused()) return next(new Error('unavailable'));
    const token = typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : '';
    const identity = deps.incidents.authenticate(token);
    if (!identity) return next(new Error('incident token required'));
    socket.data.identity = identity;
    next();
  });
  incidentIo.on('connection', async (socket) => {
    const identity = socket.data.identity as ReturnType<IncidentStore['authenticate']>;
    if (!identity) return socket.disconnect(true);
    const state = await deps.incidents.setConnection(identity, true);
    if (!state) return socket.disconnect(true);
    socket.join(`incident:${identity.incidentId}`);
    socket.data.replayPending = true;
    await publishIncidentState(incidentIo, deps.incidents, state);
    socket.on('disconnect', async () => {
      const anotherSocketIsConnected = [...incidentIo.sockets.values()].some((other) => {
        const otherIdentity = other.data.identity as typeof identity | undefined;
        return (
          other.id !== socket.id &&
          other.connected &&
          otherIdentity?.incidentId === identity.incidentId &&
          otherIdentity.participantId === identity.participantId
        );
      });
      if (anotherSocketIsConnected) return;
      const nextState = await deps.incidents.setConnection(identity, false);
      if (nextState) await publishIncidentState(incidentIo, deps.incidents, nextState);
    });
  });

  const sim = io.of('/sim');
  sim.use((socket, next) => {
    if (socket.handshake.auth?.secret !== deps.simSharedSecret) return next(new Error('unauthorized'));
    if (faults()?.simRefused()) return next(new Error('unavailable'));
    next();
  });
  sim.on('connection', (socket) => {
    deps.onSimStatus(true);
    socket.on(SIM_EVENTS.PUBLISH, (msg: PublishMessage) => {
      if (msg && typeof msg.topic === 'string') publish(msg);
    });
    socket.on('disconnect', () => deps.onSimStatus(sim.sockets.size > 0));
  });

  return {
    io,
    incidentIo,
    publish,
    publishIncident: (state) => {
      void publishIncidentState(incidentIo, deps.incidents, state).catch((error: unknown) => {
        console.error(`[backend] incident state publish failed: ${(error as Error).message}`);
      });
    },
    kickClients: () => {
      io.of('/').disconnectSockets(true);
      incidentIo.disconnectSockets(true);
    },
    kickSimulator: () => sim.disconnectSockets(true),
  };
}
