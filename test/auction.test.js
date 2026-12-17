import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import { IPL_PLAYERS } from '../server/data/iplPlayers.js';
import { IPL_FRANCHISES, SET_ORDER } from '../server/data/franchises.js';
import {
  buildAuctionQueue,
  canTeamBid,
  evaluateTeam,
  getMaxAllowedBid,
  getNextMinimumBid,
} from '../server/auctionEngine.js';
import { createAppServer } from '../server/index.js';
import { RoomManager } from '../public/shared/roomManager.js';

test('IPL players dataset has >=250 unique real players with 25L+ base prices and team logos', () => {
  assert.ok(IPL_PLAYERS.length >= 250, `Expected >=250 players, got ${IPL_PLAYERS.length}`);
  const ids = new Set();
  const names = new Set();
  const validRoles = new Set(['BAT', 'BOWL', 'AR', 'WK']);
  const validSets = new Set(SET_ORDER.map((s) => s.id));
  const validFranchises = new Set(IPL_FRANCHISES.map((f) => f.id));

  for (const player of IPL_PLAYERS) {
    assert.ok(!ids.has(player.id), `Duplicate player id: ${player.id}`);
    ids.add(player.id);
    assert.ok(!names.has(player.name), `Duplicate player name: ${player.name}`);
    names.add(player.name);
    assert.ok(validRoles.has(player.role), `Invalid role for ${player.name}`);
    assert.ok(validSets.has(player.set), `Invalid set for ${player.name}`);
    assert.ok(validFranchises.has(player.lastTeam), `Invalid lastTeam for ${player.name}`);
    assert.equal(player.overseas, player.country !== 'India');
    assert.ok(player.basePrice >= 0.25 && player.basePrice <= 2.0);
    assert.ok(player.rating >= 75 && player.rating <= 99);
  }

  for (const setMeta of SET_ORDER) {
    const count = IPL_PLAYERS.filter((p) => p.set === setMeta.id).length;
    assert.ok(count >= 10, `Expected >=10 players in set ${setMeta.id}, got ${count}`);
  }

  assert.equal(IPL_FRANCHISES.length, 10);
  for (const f of IPL_FRANCHISES) {
    const logoPath = path.resolve(process.cwd(), 'public/assets/logos', `${f.id}.svg`);
    assert.ok(fs.existsSync(logoPath), `Missing logo SVG for ${f.id}`);
  }
});

test('buildAuctionQueue respects conductor custom set order and scales to team count', () => {
  const customOrder = ['BATTERS', 'FAST_BOWLERS', 'SPINNERS', 'WICKETKEEPERS'];
  const queue2Teams = buildAuctionQueue(customOrder, {
    teamCount: 2,
    scaleToTeams: true,
    maxSquad: 22,
  });
  const queue6Teams = buildAuctionQueue(customOrder, {
    teamCount: 6,
    scaleToTeams: true,
    maxSquad: 22,
  });
  const queueFull = buildAuctionQueue(customOrder, {
    teamCount: 2,
    scaleToTeams: false,
  });

  assert.ok(queue2Teams.length < queue6Teams.length);
  assert.ok(queue6Teams.length <= queueFull.length);

  const orderIndex = new Map(customOrder.map((s, idx) => [s, idx]));
  let maxSeenIdx = 0;
  for (const pl of queue2Teams) {
    const idx = orderIndex.get(pl.set);
    assert.notEqual(idx, undefined);
    assert.ok(idx >= maxSeenIdx, `Out-of-order set ${pl.set} after index ${maxSeenIdx}`);
    maxSeenIdx = idx;
  }
});

test('Official 25L / 50L / 1Cr bid increment slabs and rule validation work', () => {
  assert.equal(getNextMinimumBid(null, 0.25), 0.25); // 25 Lakhs opening
  assert.equal(getNextMinimumBid(0.25, 0.25), 0.5); // 25L -> 50L
  assert.equal(getNextMinimumBid(0.5, 0.25), 0.75); // 50L -> 75L
  assert.equal(getNextMinimumBid(0.75, 0.25), 1.0); // 75L -> 1 Cr
  assert.equal(getNextMinimumBid(2.5, 2.0), 2.75); // +25L
  assert.equal(getNextMinimumBid(5.0, 2.0), 5.5); // +50L
  assert.equal(getNextMinimumBid(12.0, 2.0), 13.0); // +1 Cr

  const settings = { minSquad: 11, maxSquad: 22, maxOverseas: 8, purseCr: 100 };
  const team = {
    id: 't1',
    purseRemaining: 10.0,
    overseasCount: 8,
    squad: [],
  };
  // Needs 10 more players after this one => 10 * 0.25 = 2.50 Cr reserve => max 7.50 Cr
  assert.equal(getMaxAllowedBid(team, settings), 7.5);

  const overseasPlayer = { id: 'p1', overseas: true, basePrice: 2.0 };
  const osFail = canTeamBid(team, overseasPlayer, 2.0, {
    settings,
    currentBid: null,
    currentBidderId: null,
    roundState: 'BIDDING',
  });
  assert.equal(osFail.ok, false);
  assert.match(osFail.reason, /Overseas limit/);

  const domesticPlayer = { id: 'p2', overseas: false, basePrice: 2.0 };
  const invalidJumpFail = canTeamBid(team, domesticPlayer, 5.0, {
    settings,
    currentBid: 2.0,
    currentBidderId: 'other',
    roundState: 'BIDDING',
  });
  assert.equal(invalidJumpFail.ok, false);
  assert.match(invalidJumpFail.reason, /25 Lakhs, \+50 Lakhs, \+75 Lakhs, or \+1 Cr/);

  // All 4 step options (+25L, +50L, +75L, +1Cr) must be accepted when within purse
  for (const step of [0.25, 0.5, 0.75, 1.0]) {
    const stepRes = canTeamBid(team, domesticPlayer, 2.0 + step, {
      settings,
      currentBid: 2.0,
      currentBidderId: 'other',
      roundState: 'BIDDING',
    });
    assert.equal(stepRes.ok, true, `Expected +${step} Cr step to succeed`);
  }
});

test('evaluateTeam caps Best Playing XI at 4 overseas players', () => {
  const mkPlayer = (id, role, overseas, rating) => ({
    player: { id, name: id, role, overseas, rating },
    price: 2.0,
  });

  const team = {
    id: 'rcb',
    name: 'RCB',
    franchise: IPL_FRANCHISES[2],
    ownerName: 'Host',
    isBot: false,
    overseasCount: 6,
    purseRemaining: 60,
    squad: [
      mkPlayer('os1', 'BAT', true, 96),
      mkPlayer('os2', 'WK', true, 95),
      mkPlayer('os3', 'AR', true, 94),
      mkPlayer('os4', 'BOWL', true, 93),
      mkPlayer('os5', 'BOWL', true, 92),
      mkPlayer('os6', 'BAT', true, 91),
      mkPlayer('in1', 'BAT', false, 89),
      mkPlayer('in2', 'BAT', false, 88),
      mkPlayer('in3', 'AR', false, 87),
      mkPlayer('in4', 'BOWL', false, 86),
      mkPlayer('in5', 'BOWL', false, 85),
      mkPlayer('in6', 'WK', false, 84),
      mkPlayer('in7', 'BOWL', false, 83),
    ],
  };

  const evalResult = evaluateTeam(team, { purseCr: 100 });
  assert.equal(evalResult.bestXI.length, 11);
  const xiOverseas = evalResult.bestXI.filter((e) => e.player.overseas).length;
  assert.equal(xiOverseas, 4);
  assert.ok(evalResult.score > 70);
});

test('End-to-end multiplayer WebSocket auction with conductor Batters-first set order', async () => {
  const app = createAppServer({ port: 0 });
  const { port } = await app.start();
  const baseHttp = `http://127.0.0.1:${port}`;
  const baseWs = `ws://127.0.0.1:${port}`;

  const waitForState = (ws, predicate) =>
    new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for WS state')), 5000);
      const onMsg = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'STATE' && predicate(msg.state)) {
          clearTimeout(timeout);
          ws.removeEventListener('message', onMsg);
          resolve(msg.state);
        }
      };
      ws.addEventListener('message', onMsg);
    });

  try {
    const createRes = await fetch(`${baseHttp}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'host-1',
        ownerName: 'Aarav',
        franchiseId: 'RCB',
        settings: {
          purseCr: 100,
          bidTimerSec: 12,
          rtmCards: 2,
          scaleToTeams: true,
          sets: ['BATTERS', 'FAST_BOWLERS', 'SPINNERS', 'WICKETKEEPERS'],
        },
      }),
    });
    assert.equal(createRes.status, 201);
    const { code: roomCode } = await createRes.json();

    await fetch(`${baseHttp}/api/rooms/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: roomCode,
        clientId: 'friend-2',
        ownerName: 'Riya',
        franchiseId: 'CSK',
      }),
    });

    const ws1 = new WebSocket(`${baseWs}/ws?room=${roomCode}&clientId=host-1`);
    const ws2 = new WebSocket(`${baseWs}/ws?room=${roomCode}&clientId=friend-2`);

    await Promise.all([
      waitForState(ws1, (s) => s.teams.length === 2),
      waitForState(ws2, (s) => s.teams.length === 2),
    ]);

    const auctionStartedP1 = waitForState(ws1, (s) => s.phase === 'AUCTION' && s.currentPlayer);
    const auctionStartedP2 = waitForState(ws2, (s) => s.phase === 'AUCTION' && s.currentPlayer);
    ws1.send(JSON.stringify({ type: 'START_AUCTION' }));
    const [a1] = await Promise.all([auctionStartedP1, auctionStartedP2]);

    assert.equal(a1.currentPlayer.set, 'BATTERS');
    assert.equal(a1.setBreakdown[0].id, 'BATTERS');
    assert.ok(a1.upcomingPlayers.length >= 1);

    const bid1Wait = waitForState(ws2, (s) => s.currentBid === a1.currentPlayer.basePrice);
    ws1.send(JSON.stringify({ type: 'PLACE_BID', amount: a1.currentPlayer.basePrice }));
    const afterBid1 = await bid1Wait;

    // Friend 2 chooses the +75 Lakhs (+0.75 Cr) bid option
    const step75L = Math.round((afterBid1.currentBid + 0.75) * 100) / 100;
    const bid2Wait = waitForState(ws1, (s) => s.currentBid === step75L);
    ws2.send(JSON.stringify({ type: 'PLACE_BID', amount: step75L }));
    await bid2Wait;

    const resolvedWait = waitForState(
      ws2,
      (s) => s.roundState === 'HAMMER' || s.roundState === 'RTM_OFFER'
    );
    ws1.send(JSON.stringify({ type: 'SKIP_PLAYER' }));
    let resolved = await resolvedWait;

    let expectedOwnerClient = 'friend-2';
    if (resolved.roundState === 'RTM_OFFER') {
      const counterWait = waitForState(ws2, (s) => s.roundState === 'RTM_COUNTER');
      ws1.send(JSON.stringify({ type: 'RTM_DECISION', useRtm: true }));
      await counterWait;

      const rtmSoldWait = waitForState(ws1, (s) => s.roundState === 'HAMMER');
      ws2.send(JSON.stringify({ type: 'RTM_COUNTER_PASS' }));
      resolved = await rtmSoldWait;
      expectedOwnerClient = 'host-1';
      assert.equal(resolved.lastHammerResult.viaRtm, true);
    }

    const buyerWs = expectedOwnerClient === 'host-1' ? ws1 : ws2;
    const expectedFranchise = expectedOwnerClient === 'host-1' ? 'RCB' : 'CSK';
    const buyerTeam = resolved.teams.find((t) => t.franchise.id === expectedFranchise);
    assert.equal(buyerTeam.squad.length, 1);
    assert.equal(buyerTeam.purseRemaining, 100 - step75L);

    const capWait = waitForState(
      buyerWs,
      (s) => s.teams.find((t) => t.id === s.myTeamId)?.captainId === a1.currentPlayer.id
    );
    buyerWs.send(
      JSON.stringify({ type: 'SET_LEADERSHIP', captainId: a1.currentPlayer.id })
    );
    await capWait;

    const endWait = waitForState(ws1, (s) => s.phase === 'COMPLETED');
    ws1.send(JSON.stringify({ type: 'END_AUCTION' }));
    const ended = await endWait;
    assert.equal(ended.standings.length, 2);

    ws1.close();
    ws2.close();
  } finally {
    await app.stop();
  }
});

test('WSServer handles abrupt TCP ECONNRESET without crashing server', async () => {
  const app = createAppServer({ port: 0 });
  const { port } = await app.start();
  const baseHttp = `http://127.0.0.1:${port}`;

  try {
    const createRes = await fetch(`${baseHttp}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'host-reset',
        ownerName: 'Host',
        franchiseId: 'RCB',
      }),
    });
    const { code } = await createRes.json();

    await new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          [
            `GET /ws?room=${code}&clientId=host-reset HTTP/1.1`,
            `Host: 127.0.0.1:${port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${key}`,
            'Sec-WebSocket-Version: 13',
            '',
            '',
          ].join('\r\n')
        );
      });

      sock.once('data', () => {
        // Trigger an immediate TCP RST (ECONNRESET on server socket)
        sock.resetAndDestroy();
        setTimeout(resolve, 60);
      });
      sock.on('error', reject);
    });

    const health = await fetch(`${baseHttp}/api/health`);
    assert.equal(health.status, 200);
  } finally {
    await app.stop();
  }
});

test('Offline localMode supports Solo vs AI and Pass & Play multi-seat bidding', () => {
  const mgr = new RoomManager();
  let latest = null;
  const virtualWs = {
    sendJSON(obj) {
      if (obj.type === 'STATE') latest = obj.state;
      else if (obj.type === 'ERROR') throw new Error(obj.message);
    },
    close() {},
  };

  try {
    const room = mgr.createRoom({
      hostClientId: 'offline-host',
      ownerName: 'Shaik',
      franchiseId: 'RCB',
      settings: { purseCr: 100, bidTimerSec: 12, rtmCards: 0, sets: ['BATTERS'] },
      localMode: true,
    });
    mgr.attachSocket(virtualWs, room.code, 'offline-host');

    mgr.handleMessage(virtualWs, {
      type: 'ADD_HUMAN_SEAT',
      ownerName: 'Riya',
      franchiseId: 'CSK',
    });
    mgr.handleMessage(virtualWs, { type: 'ADD_AI_BOT' });

    assert.equal(latest.localMode, true);
    assert.equal(latest.teams.length, 3);

    mgr.handleMessage(virtualWs, { type: 'START_AUCTION' });
    assert.equal(latest.phase, 'AUCTION');

    const seat1 = latest.teams.find((t) => t.franchise.id === 'RCB');
    const seat2 = latest.teams.find((t) => t.franchise.id === 'CSK');

    const base = latest.currentPlayer.basePrice;
    mgr.handleMessage(virtualWs, { type: 'PLACE_BID', amount: base, teamId: seat1.id });
    assert.equal(latest.currentBidderId, seat1.id);

    const raise50L = Math.round((base + 0.5) * 100) / 100;
    mgr.handleMessage(virtualWs, { type: 'PLACE_BID', amount: raise50L, teamId: seat2.id });
    assert.equal(latest.currentBidderId, seat2.id);

    mgr.handleMessage(virtualWs, { type: 'SKIP_PLAYER' });
    assert.equal(latest.roundState, 'HAMMER');
    assert.equal(latest.lastHammerResult.sold, true);
    assert.equal(latest.lastHammerResult.teamId, seat2.id);

    // Test pause & resume flow
    mgr.handleMessage(virtualWs, { type: 'TOGGLE_PAUSE' });
    assert.equal(latest.roundState, 'HAMMER'); // HAMMER does not pause; ensure safe no-op
  } finally {
    mgr.shutdown();
  }
});

test('Server serves CORS headers and RoomManager prunes stale idle rooms', async () => {
  const mgr = new RoomManager();
  try {
    const oldRoom = mgr.createRoom({
      hostClientId: 'old-host',
      ownerName: 'Old',
      franchiseId: 'MI',
    });
    oldRoom.createdAt = Date.now() - 8 * 60 * 60 * 1000;
    oldRoom.lastActivityAt = oldRoom.createdAt;

    const activeRoom = mgr.createRoom({
      hostClientId: 'live-host',
      ownerName: 'Live',
      franchiseId: 'CSK',
    });

    mgr.pruneStaleRooms(6 * 60 * 60 * 1000);
    assert.equal(mgr.rooms.has(oldRoom.code), false);
    assert.equal(mgr.rooms.has(activeRoom.code), true);
  } finally {
    mgr.shutdown();
  }

  const app = createAppServer({ port: 0 });
  const { port } = await app.start();
  try {
    const optRes = await fetch(`http://127.0.0.1:${port}/api/health`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('access-control-allow-origin'), '*');
  } finally {
    await app.stop();
  }
});
