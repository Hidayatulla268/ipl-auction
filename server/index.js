import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { attachWebSocketServer } from './wsServer.js';
import { RoomManager } from './roomManager.js';
import { IPL_FRANCHISES, SET_ORDER } from './data/franchises.js';
import { IPL_PLAYERS } from './data/iplPlayers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.apk': 'application/vnd.android.package-archive',
};

function getLanUrls(port) {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 64) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export function createAppServer({ port = Number(process.env.PORT) || 3000 } = {}) {
  const roomManager = new RoomManager();

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, rooms: roomManager.rooms.size });
      }

      if (req.method === 'GET' && pathname === '/api/meta') {
        const addr = httpServer.address();
        const activePort = typeof addr === 'object' && addr ? addr.port : port;
        return sendJson(res, 200, {
          franchises: IPL_FRANCHISES,
          sets: SET_ORDER,
          totalPlayers: IPL_PLAYERS.length,
          lanUrls: getLanUrls(activePort),
        });
      }

      if (req.method === 'GET' && pathname === '/api/players') {
        return sendJson(res, 200, { players: IPL_PLAYERS });
      }

      if (req.method === 'POST' && pathname === '/api/rooms') {
        const body = await readJsonBody(req);
        if (!body.clientId) {
          return sendJson(res, 400, { error: 'clientId is required' });
        }
        const room = roomManager.createRoom({
          hostClientId: String(body.clientId),
          ownerName: body.ownerName,
          franchiseId: body.franchiseId,
          customTeamName: body.customTeamName,
          settings: body.settings,
        });
        return sendJson(res, 201, {
          code: room.code,
          state: roomManager.getRoomSnapshot(room, String(body.clientId)),
        });
      }

      if (req.method === 'POST' && pathname === '/api/rooms/join') {
        const body = await readJsonBody(req);
        if (!body.clientId || !body.code) {
          return sendJson(res, 400, { error: 'Room code and clientId are required' });
        }
        const { room } = roomManager.joinRoom({
          code: body.code,
          clientId: String(body.clientId),
          ownerName: body.ownerName,
          franchiseId: body.franchiseId,
          customTeamName: body.customTeamName,
        });
        return sendJson(res, 200, {
          code: room.code,
          state: roomManager.getRoomSnapshot(room, String(body.clientId)),
        });
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { error: 'Method not allowed' });
      }

      // Static file serving
      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const resolved = path.resolve(PUBLIC_DIR, relPath);
      if (!resolved.startsWith(PUBLIC_DIR)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      let filePath = resolved;
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(PUBLIC_DIR, 'index.html');
      }

      if (!fs.existsSync(filePath)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const content = fs.readFileSync(filePath);
      const headers = { 'Content-Type': contentType };
      if (ext === '.apk') {
        headers['Content-Disposition'] = `attachment; filename="${path.basename(filePath)}"`;
        headers['Content-Length'] = String(content.length);
      }
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(content);
      }
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'Bad request' });
    }
  });

  httpServer.on('clientError', (err, socket) => {
    if (err.code === 'ECONNRESET' || !socket.writable) return;
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  const wsHub = attachWebSocketServer(httpServer, (ws, req) => {
    const url = new URL(req.url || '/ws', 'http://localhost');
    const roomCode = (url.searchParams.get('room') || '').trim().toUpperCase();
    const clientId = (url.searchParams.get('clientId') || '').trim();

    if (!roomCode || !clientId || !roomManager.rooms.has(roomCode)) {
      ws.sendJSON({ type: 'ERROR', message: 'Invalid room or session' });
      ws.close(1008, 'Invalid room');
      return;
    }

    roomManager.attachSocket(ws, roomCode, clientId);
    ws.on('message', (data) => roomManager.handleMessage(ws, data));
    ws.on('close', () => roomManager.detachSocket(ws));
  });

  return {
    httpServer,
    roomManager,
    wsHub,
    start() {
      return new Promise((resolve) => {
        httpServer.listen(port, '0.0.0.0', () => {
          const addr = httpServer.address();
          const activePort = typeof addr === 'object' && addr ? addr.port : port;
          resolve({ port: activePort, lanUrls: getLanUrls(activePort) });
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        roomManager.shutdown();
        wsHub.closeAll();
        httpServer.close(() => resolve());
      });
    },
  };
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const app = createAppServer();
  app.start().then(({ port, lanUrls }) => {
    console.log(`\n🏏 IPL Auction Liquid Glass Server running!`);
    console.log(`   Local:   http://localhost:${port}`);
    for (const u of lanUrls) {
      console.log(`   Network: ${u}`);
    }
    console.log('');
  });
}
