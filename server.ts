/**
 * Thin static host and reverse proxy to the canonical Python FastAPI backend.
 *
 * All parsing, segmentation, indexing, retrieval, confidence gating, multi-agent
 * debate (LangGraph), verification, evaluation, and persistence live exclusively
 * in `backend/app/main.py` (default http://127.0.0.1:8000).
 */

import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'path';
import http from 'http';
import https from 'https';
import { createServer as createViteServer } from 'vite';
import { handlePreviewApiRequest } from './server/previewBackend';

const PORT = Number(process.env.PORT || 3000);
const FASTAPI_URL = (process.env.FASTAPI_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
const parsedTarget = new URL(FASTAPI_URL);

const HEALTH_CACHE_MS = 3000;
let lastHealthCheckAt = 0;
let lastHealthIsClauseGuard = false;
let lastHealthError = '';

function verifyClauseGuardUpstream(): Promise<boolean> {
  const now = Date.now();
  if (now - lastHealthCheckAt < HEALTH_CACHE_MS) {
    return Promise.resolve(lastHealthIsClauseGuard);
  }
  const client = parsedTarget.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    const req = client.get(
      {
        protocol: parsedTarget.protocol,
        hostname: parsedTarget.hostname,
        port: parsedTarget.port || (parsedTarget.protocol === 'https:' ? 443 : 80),
        path: '/health',
        timeout: 3000,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 32_768) res.destroy();
        });
        res.on('end', () => {
          let ok = false;
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const json = JSON.parse(body) as Record<string, unknown>;
              ok =
                json !== null &&
                typeof json === 'object' &&
                ('run_mode' in json || 'provider' in json || 'fully_offline_ready' in json);
            } catch {
              ok = false;
            }
          }
          lastHealthCheckAt = Date.now();
          lastHealthIsClauseGuard = ok;
          lastHealthError = ok
            ? ''
            : `Another service is answering on ${FASTAPI_URL} (not ClauseGuard FastAPI).`;
          resolve(ok);
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      lastHealthCheckAt = Date.now();
      lastHealthIsClauseGuard = false;
      lastHealthError = `Timed out connecting to ClauseGuard FastAPI at ${FASTAPI_URL}.`;
      resolve(false);
    });
    req.on('error', (err) => {
      lastHealthCheckAt = Date.now();
      lastHealthIsClauseGuard = false;
      lastHealthError = `Cannot reach ClauseGuard FastAPI at ${FASTAPI_URL} (${err.message}).`;
      resolve(false);
    });
  });
}

async function proxyToFastApi(req: Request, res: Response): Promise<void> {
  // Prefer canonical Python FastAPI whenever it is running (Docker Compose / uvicorn)
  const isClauseGuard = await verifyClauseGuardUpstream();
  if (!isClauseGuard) {
    // Cloud preview fallback (Online 3-Agent only; never affects local FastAPI runs)
    await handlePreviewApiRequest(req, res);
    return;
  }

  // Strip leading /api prefix so /api/contracts -> /contracts on FastAPI
  const upstreamPath = req.originalUrl.replace(/^\/api(?=\/|$|\?)/, '') || '/';

  const client = parsedTarget.protocol === 'https:' ? https : http;

  const headers: http.OutgoingHttpHeaders = {
    ...req.headers,
    host: parsedTarget.host,
  };
  delete headers['accept-encoding'];

  const proxyReq = client.request(
    {
      protocol: parsedTarget.protocol,
      hostname: parsedTarget.hostname,
      port: parsedTarget.port || (parsedTarget.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: upstreamPath,
      headers,
    },
    (proxyRes) => {
      res.status(proxyRes.statusCode || 502);
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        if (v !== undefined) {
          res.setHeader(k, v);
        }
      }
      // Flush immediately for SSE streaming responses
      if ((proxyRes.headers['content-type'] || '').includes('text/event-stream')) {
        res.flushHeaders?.();
      }
      proxyRes.pipe(res, { end: true });
    },
  );

  proxyReq.on('error', (err) => {
    lastHealthCheckAt = 0;
    lastHealthIsClauseGuard = false;
    if (!res.headersSent) {
      res.status(503).json({
        error: `Canonical FastAPI backend is unreachable at ${FASTAPI_URL}. Start it with: docker compose up -d (or uvicorn app.main:app --port 8000).`,
        detail: err.message,
      });
    } else {
      res.end();
    }
  });

  req.pipe(proxyReq, { end: true });
}

async function start(): Promise<void> {
  const app = express();

  // Reverse proxy all /api/* traffic (including multipart uploads & SSE streams) directly to FastAPI
  app.use('/api', (req, res) => {
    void proxyToFastApi(req, res);
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (isProd) {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[ClauseGuard UI Proxy] Listening on http://0.0.0.0:${PORT} -> FastAPI at ${FASTAPI_URL}`);
  });
}

start().catch((err) => {
  console.error('Failed to start ClauseGuard UI host:', err);
  process.exit(1);
});
