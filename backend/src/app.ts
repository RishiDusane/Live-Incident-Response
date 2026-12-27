import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import type { Command, CommandAck } from '@cockpit/protocol';
import { controlRouter } from './control/router.js';
import { FaultController } from './control/faults.js';
import { SimClient } from './control/sim-client.js';
import { VideoController } from './control/video.js';
import { RetainedStore } from './socket/retained.js';
import { attachSocket } from './socket/server.js';
import { IncidentStore } from './incidents/store.js';
import { incidentRouter } from './incidents/router.js';
import type { BugMode } from './bug-injections.js';

export interface AppOptions {
  simSharedSecret: string;
  simUrl: string;
  corsOrigin: string[];
  orgId: string;
  videoApiUrl: string;
  videoRtspInternal: string;
  videoWhepPublicUrl: string;
  videoWhepInternalUrl?: string;
  videoSampleFiles: string[];
  operatorKey?: string;
  bugMode?: BugMode | null;
  incidentDataDir?: string;
}

const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp(opts: AppOptions) {
  const app = express();
  const httpServer = createServer(app);
  const retained = new RetainedStore();
  const operatorKey = opts.operatorKey ?? 'local-operator-key';
  const incidents = new IncidentStore(
    opts.incidentDataDir ?? process.env.INCIDENT_DATA_DIR ?? join(process.cwd(), 'data'),
    operatorKey,
    opts.bugMode ?? null,
  );
  const sim = new SimClient(opts.simUrl);
  const startedAt = Date.now();
  let simConnected = false;
  let faults: FaultController | undefined;

  const hub = attachSocket(httpServer, {
    operatorKey,
    incidents,
    simSharedSecret: opts.simSharedSecret,
    corsOrigin: opts.corsOrigin,
    retained,
    onCommand: async (cmd: Command): Promise<CommandAck> => {
      try {
        return await sim.command(cmd);
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },
    onSimStatus: (connected) => {
      simConnected = connected;
    },
    faults: () => faults,
  });

  const video = new VideoController({
    apiUrl: opts.videoApiUrl,
    rtspInternal: opts.videoRtspInternal,
    whepPublicUrl: opts.videoWhepPublicUrl,
    sampleFiles: opts.videoSampleFiles,
    orgId: opts.orgId,
    publish: hub.publish,
  });

  faults = new FaultController({
    kickClients: hub.kickClients,
    kickSimulator: hub.kickSimulator,
    video,
    droneIds: async () => (await sim.devices()).filter((d) => d.type === 'drone').map((d) => d.id),
  });

  app.use(cors({ origin: opts.corsOrigin.includes('*') ? '*' : opts.corsOrigin }));
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.method !== 'GET') console.log(`[backend] ${req.method} ${req.path} from ${req.ip} ua=${(req.get('user-agent') ?? '').slice(0, 40)} ref=${req.get('referer') ?? '-'}`);
    next();
  });

  app.get('/api/health', async (_req, res) => {
    res.json({
      status: 'ok',
      simulator: simConnected ? 'connected' : 'disconnected',
      video: (await video.isUp()) ? 'up' : 'down',
      uptime: Math.round((Date.now() - startedAt) / 1000),
    });
  });

  app.get('/api/devices', async (req, res) => {
    const supplied = Buffer.from(req.header('x-operator-key') ?? '');
    const expected = Buffer.from(operatorKey);
    if (supplied.length !== expected.length || supplied.length === 0 || !timingSafeEqual(supplied, expected)) {
      return res.status(401).json({ error: 'operator key required' });
    }
    try {
      const devices = await sim.devices();
      res.json({ devices, orgId: opts.orgId });
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  app.post(
    '/api/operator/video/:deviceId/whep',
    express.text({ type: 'application/sdp', limit: '1mb' }),
    async (req, res) => {
      const supplied = Buffer.from(req.header('x-operator-key') ?? '');
      const expected = Buffer.from(operatorKey);
      if (supplied.length !== expected.length || supplied.length === 0 || !timingSafeEqual(supplied, expected)) {
        return res.status(401).json({ error: 'operator key required' });
      }
      if (!/^[a-zA-Z0-9._-]+$/.test(req.params.deviceId) || !video.isEnabled(req.params.deviceId)) {
        return res.status(404).json({ error: 'video stream not found' });
      }
      try {
        const upstream = await fetch(
          `${opts.videoWhepInternalUrl ?? 'http://localhost:8889'}/${encodeURIComponent(req.params.deviceId)}/whep`,
          { method: 'POST', headers: { 'content-type': 'application/sdp' }, body: req.body },
        );
        res.status(upstream.status);
        const contentType = upstream.headers.get('content-type');
        if (contentType) res.setHeader('content-type', contentType);
        return res.send(await upstream.text());
      } catch (error) {
        return res.status(502).json({ error: `video negotiation failed: ${(error as Error).message}` });
      }
    },
  );

  app.use(
    '/api/incidents',
    incidentRouter(
      incidents,
      operatorKey,
      hub.incidentIo,
      async () => {
        try {
          return (await sim.devices()).filter((device) => device.type === 'drone').map((device) => device.id);
        } catch (error) {
          console.warn(`[backend] incident created without drone inventory: ${(error as Error).message}`);
          return [];
        }
      },
      () => retained.entries(),
      opts.videoWhepInternalUrl ?? 'http://localhost:8889',
      (deviceId) => video.isEnabled(deviceId),
    ),
  );
  app.use('/api/control', controlRouter(sim, video, faults));

  app.get('/dashboard', (_req, res) => res.sendFile(join(publicDir, 'dashboard.html')));
  app.use('/dashboard', express.static(publicDir));
  app.get('/', (_req, res) => res.redirect('/dashboard'));

  return { app, httpServer, io: hub.io, publish: hub.publish, sim, video, retained, faults, incidents };
}
