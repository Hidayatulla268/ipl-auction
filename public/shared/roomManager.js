import { IPL_FRANCHISES, SET_ORDER } from './data/franchises.js';
import {
  buildAuctionQueue,
  canTeamBid,
  computeAiValuation,
  evaluateTeam,
  getAvailableFranchise,
  getMaxAllowedBid,
  getNextMinimumBid,
  roundCr,
} from './auctionEngine.js';

const ROOM_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function safeUuid() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function unrefTimer(t) {
  if (t && typeof t.unref === 'function') {
    t.unref();
  }
}

function generateRoomCode() {
  let code = '';
  for (let i = 0; i < 5; i++) {
    code += ROOM_CODE_CHARS[Math.floor(Math.random() * ROOM_CODE_CHARS.length)];
  }
  return code;
}

export class RoomManager {
  constructor() {
    this.rooms = new Map();
    this.socketMeta = new Map(); // ws -> { roomCode, clientId }
  }

  createRoom({
    hostClientId,
    ownerName,
    franchiseId,
    customTeamName,
    settings,
    localMode = false,
  }) {
    this.pruneStaleRooms();

    let code = generateRoomCode();
    while (this.rooms.has(code)) {
      code = generateRoomCode();
    }

    const cleanSettings = this.#normalizeSettings(settings);
    const room = {
      code,
      hostClientId,
      localMode: Boolean(localMode),
      phase: 'LOBBY',
      roundState: 'IDLE',
      settings: cleanSettings,
      teams: [],
      queue: [],
      queueIndex: -1,
      unsoldPool: [],
      soldLog: [],
      chat: [],
      currentPlayer: null,
      currentBid: null,
      currentBidderId: null,
      passedTeamIds: new Set(),
      bidHistory: [],
      rtmContext: null,
      timerEndsAt: null,
      remainingOnPauseMs: 0,
      roundNumber: 1,
      lastHammerResult: null,
      aiValuations: new Map(),
      tickInterval: null,
      aiTimeout: null,
      hammerTimeout: null,
      createdAt: Date.now(),
    };

    const team = this.#createTeam(room, {
      clientId: hostClientId,
      ownerName,
      franchiseId,
      customTeamName,
      isBot: false,
      isLocalSeat: Boolean(localMode),
    });
    room.teams.push(team);
    this.rooms.set(code, room);

    this.#addLog(
      room,
      'SYSTEM',
      `${team.ownerName} created ${localMode ? 'offline ' : ''}room ${code} as ${team.franchise.short}`
    );
    return room;
  }

  joinRoom({ code, clientId, ownerName, franchiseId, customTeamName }) {
    const cleanCode = String(code || '').trim().toUpperCase();
    const room = this.rooms.get(cleanCode);
    if (!room) {
      throw new Error(`Room "${cleanCode}" not found. Check the code and try again.`);
    }

    const existing = room.teams.find((t) => t.clientId === clientId && !t.isBot);
    if (existing) {
      existing.connected = true;
      if (ownerName && room.phase === 'LOBBY') {
        existing.ownerName = ownerName.trim().slice(0, 22) || existing.ownerName;
      }
      this.#broadcastState(room);
      return { room, team: existing, reconnected: true };
    }

    if (room.phase !== 'LOBBY') {
      throw new Error('Auction already started. Rejoin with your original browser tab or ask host to restart.');
    }

    if (room.teams.length >= 10) {
      throw new Error('Room is full (maximum 10 franchises).');
    }

    const team = this.#createTeam(room, {
      clientId,
      ownerName,
      franchiseId,
      customTeamName,
      isBot: false,
    });
    room.teams.push(team);
    this.#addLog(room, 'SYSTEM', `${team.ownerName} joined as ${team.franchise.short}`);
    this.#broadcastState(room);
    return { room, team, reconnected: false };
  }

  attachSocket(ws, roomCode, clientId) {
    this.socketMeta.set(ws, { roomCode, clientId });
    const room = this.rooms.get(roomCode);
    if (room) {
      const team = room.teams.find((t) => t.clientId === clientId);
      if (team) team.connected = true;
      this.sendStateToSocket(ws, room, clientId);
      this.#broadcastState(room, ws);
    }
  }

  detachSocket(ws) {
    const meta = this.socketMeta.get(ws);
    if (!meta) return;
    this.socketMeta.delete(ws);

    const room = this.rooms.get(meta.roomCode);
    if (!room) return;

    let stillConnected = false;
    for (const [, other] of this.socketMeta.entries()) {
      if (other.roomCode === meta.roomCode && other.clientId === meta.clientId) {
        stillConnected = true;
        break;
      }
    }

    const team = room.teams.find((t) => t.clientId === meta.clientId);
    if (team && !stillConnected) {
      team.connected = false;
      this.#broadcastState(room);
    }
  }

  handleMessage(ws, raw) {
    let msg;
    try {
      msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      ws.sendJSON({ type: 'ERROR', message: 'Invalid JSON payload' });
      return;
    }

    const meta = this.socketMeta.get(ws);
    if (!meta) {
      ws.sendJSON({ type: 'ERROR', message: 'Socket not attached to a room' });
      return;
    }

    const room = this.rooms.get(meta.roomCode);
    if (!room) {
      ws.sendJSON({ type: 'ERROR', message: 'Room no longer exists' });
      return;
    }

    const clientId = meta.clientId;
    try {
      switch (msg.type) {
        case 'UPDATE_TEAM':
          this.#handleUpdateTeam(room, clientId, msg);
          break;
        case 'UPDATE_SETTINGS':
          this.#handleUpdateSettings(room, clientId, msg.settings);
          break;
        case 'ADD_AI_BOT':
          this.#handleAddBot(room, clientId);
          break;
        case 'ADD_HUMAN_SEAT':
          this.#handleAddHumanSeat(room, clientId, msg);
          break;
        case 'REMOVE_BOT':
          this.#handleRemoveTeam(room, clientId, msg.teamId);
          break;
        case 'START_AUCTION':
          this.#handleStartAuction(room, clientId);
          break;
        case 'PLACE_BID':
          this.#handlePlaceBid(room, clientId, msg.amount, msg.teamId);
          break;
        case 'PASS_PLAYER':
          this.#handlePassPlayer(room, clientId, msg.teamId);
          break;
        case 'RTM_DECISION':
          this.#handleRtmDecision(room, clientId, Boolean(msg.useRtm), msg.teamId);
          break;
        case 'RTM_COUNTER_BID':
          this.#handleRtmCounter(room, clientId, msg.amount, msg.teamId);
          break;
        case 'RTM_COUNTER_PASS':
          this.#handleRtmCounterPass(room, clientId, msg.teamId);
          break;
        case 'TOGGLE_PAUSE':
          this.#handleTogglePause(room, clientId);
          break;
        case 'SKIP_PLAYER':
          this.#handleSkipPlayer(room, clientId);
          break;
        case 'REAUCTION_UNSOLD':
          this.#handleReauctionUnsold(room, clientId);
          break;
        case 'END_AUCTION':
          this.#handleEndAuction(room, clientId);
          break;
        case 'SET_LEADERSHIP':
          this.#handleSetLeadership(room, clientId, msg);
          break;
        case 'CHAT':
          this.#handleChat(room, clientId, msg.text, msg.isReaction, msg.teamId);
          break;
        default:
          ws.sendJSON({ type: 'ERROR', message: `Unknown action: ${msg.type}` });
      }
    } catch (err) {
      ws.sendJSON({ type: 'ERROR', message: err.message || 'Action failed' });
    }
  }

  getRoomSnapshot(room, viewerClientId) {
    return {
      code: room.code,
      hostClientId: room.hostClientId,
      localMode: Boolean(room.localMode),
      isHost: room.hostClientId === viewerClientId,
      myTeamId: room.teams.find((t) => t.clientId === viewerClientId)?.id || null,
      phase: room.phase,
      roundState: room.roundState,
      roundNumber: room.roundNumber,
      settings: room.settings,
      previewPoolCount: buildAuctionQueue(room.settings.sets, {
        teamCount: Math.max(2, room.teams.length),
        scaleToTeams: room.settings.scaleToTeams,
        maxSquad: room.settings.maxSquad,
      }).length,
      teams: room.teams.map((t) => ({
        id: t.id,
        clientId: t.clientId === viewerClientId ? t.clientId : undefined,
        ownerName: t.ownerName,
        name: t.name,
        franchise: t.franchise,
        isBot: t.isBot,
        isLocalSeat: Boolean(t.isLocalSeat),
        connected: t.connected,
        purseRemaining: t.purseRemaining,
        overseasCount: t.overseasCount,
        rtmRemaining: t.rtmRemaining,
        captainId: t.captainId,
        viceCaptainId: t.viceCaptainId,
        squad: t.squad,
        passed: room.passedTeamIds.has(t.id),
      })),
      currentPlayer: room.currentPlayer,
      currentSetMeta: room.currentPlayer
        ? SET_ORDER.find((s) => s.id === room.currentPlayer.set) || null
        : null,
      setBreakdown: room.settings.sets
        .map((sid) => {
          const meta = SET_ORDER.find((s) => s.id === sid);
          const totalInSet = room.queue.filter((q) => q.set === sid).length;
          const doneInSet = room.queue
            .slice(0, Math.max(0, room.queueIndex))
            .filter((q) => q.set === sid).length;
          return {
            ...meta,
            total: totalInSet,
            done: doneInSet,
            active: room.currentPlayer?.set === sid,
          };
        })
        .filter((s) => s.total > 0),
      upcomingPlayers:
        room.phase === 'AUCTION'
          ? room.queue.slice(room.queueIndex + 1, room.queueIndex + 6)
          : [],
      currentBid: room.currentBid,
      currentBidderId: room.currentBidderId,
      rtmContext: room.rtmContext,
      nextMinBid: room.currentPlayer
        ? getNextMinimumBid(room.currentBid, room.currentPlayer.basePrice)
        : null,
      bidHistory: room.bidHistory.slice(0, 12),
      timerEndsAt: room.timerEndsAt,
      remainingOnPauseMs: room.remainingOnPauseMs,
      serverNow: Date.now(),
      queueRemaining: Math.max(0, room.queue.length - room.queueIndex - 1),
      queueTotal: room.queue.length,
      queueIndex: room.queueIndex,
      unsoldCount: room.unsoldPool.length,
      unsoldPool: room.unsoldPool,
      soldLog: room.soldLog.slice(0, 30),
      lastHammerResult: room.lastHammerResult,
      chat: room.chat.slice(-40),
      standings:
        room.phase === 'COMPLETED'
          ? room.teams
              .map((t) => evaluateTeam(t, room.settings))
              .sort((a, b) => b.score - a.score)
          : [],
    };
  }

  sendStateToSocket(ws, room, clientId) {
    ws.sendJSON({
      type: 'STATE',
      state: this.getRoomSnapshot(room, clientId),
    });
  }

  #createTeam(
    room,
    { clientId, ownerName, franchiseId, customTeamName, isBot, isLocalSeat = false }
  ) {
    const taken = room.teams.map((t) => t.franchise.id);
    const chosenFranchise =
      (franchiseId &&
        !taken.includes(franchiseId) &&
        IPL_FRANCHISES.find((f) => f.id === franchiseId)) ||
      getAvailableFranchise(taken);

    const cleanOwner =
      String(ownerName || (isBot ? `${chosenFranchise.short} AI` : 'Manager'))
        .trim()
        .slice(0, 22) || 'Manager';

    const cleanTeamName =
      String(customTeamName || chosenFranchise.name).trim().slice(0, 30) ||
      chosenFranchise.name;

    return {
      id: safeUuid(),
      clientId,
      ownerName: cleanOwner,
      name: cleanTeamName,
      franchise: chosenFranchise,
      isBot: Boolean(isBot),
      isLocalSeat: Boolean(isLocalSeat),
      connected: true,
      purseRemaining: room.settings.purseCr,
      overseasCount: 0,
      rtmRemaining: room.settings.rtmCards,
      captainId: null,
      viceCaptainId: null,
      squad: [],
    };
  }

  #normalizeSettings(input = {}) {
    const purseCr = [80, 100, 120].includes(Number(input.purseCr))
      ? Number(input.purseCr)
      : 100;
    const maxSquad = [15, 18, 22, 25].includes(Number(input.maxSquad))
      ? Number(input.maxSquad)
      : 22;
    const minSquad = Math.min(11, maxSquad);
    const maxOverseas = [4, 6, 8].includes(Number(input.maxOverseas))
      ? Number(input.maxOverseas)
      : 8;
    const bidTimerSec = [8, 12, 15, 20].includes(Number(input.bidTimerSec))
      ? Number(input.bidTimerSec)
      : 12;
    const rtmCards = [0, 1, 2, 3].includes(Number(input.rtmCards))
      ? Number(input.rtmCards)
      : 2;
    const scaleToTeams =
      typeof input.scaleToTeams === 'boolean' ? input.scaleToTeams : true;
    const validSets = new Set(SET_ORDER.map((s) => s.id));
    const defaultOrder = [
      'BATTERS',
      'FAST_BOWLERS',
      'SPINNERS',
      'WICKETKEEPERS',
      'ALL_ROUNDERS',
      'MARQUEE',
      'UNCAPPED_BATTERS',
      'UNCAPPED_PACERS',
      'UNCAPPED_SPINNERS',
      'UNCAPPED_WICKETKEEPERS',
      'UNCAPPED_ALL_ROUNDERS',
    ];
    const seen = new Set();
    const sets = Array.isArray(input.sets)
      ? input.sets.filter((s) => {
          if (!validSets.has(s) || seen.has(s)) return false;
          seen.add(s);
          return true;
        })
      : defaultOrder;

    return {
      purseCr,
      maxSquad,
      minSquad,
      maxOverseas,
      bidTimerSec,
      rtmCards,
      scaleToTeams,
      sets: sets.length > 0 ? sets : defaultOrder,
    };
  }

  #requireHost(room, clientId) {
    if (room.hostClientId !== clientId) {
      throw new Error('Only the room host can perform this action');
    }
  }

  #resolveActingHumanTeam(room, clientId, teamId) {
    if (room.localMode && clientId === room.hostClientId && teamId) {
      const target = room.teams.find((t) => t.id === teamId && !t.isBot);
      if (target) return target;
    }
    return room.teams.find((t) => t.clientId === clientId && !t.isBot) || null;
  }

  #handleUpdateTeam(room, clientId, msg) {
    if (room.phase !== 'LOBBY') {
      throw new Error('Teams cannot be changed after the auction starts');
    }
    const team = this.#resolveActingHumanTeam(room, clientId, msg.teamId);
    if (!team) return;

    if (msg.franchiseId) {
      const takenByOther = room.teams.some(
        (t) => t.id !== team.id && t.franchise.id === msg.franchiseId
      );
      if (takenByOther) {
        throw new Error('That franchise is already picked by another friend');
      }
      const found = IPL_FRANCHISES.find((f) => f.id === msg.franchiseId);
      if (found) {
        team.franchise = found;
        if (!msg.customTeamName) team.name = found.name;
      }
    }

    if (typeof msg.ownerName === 'string' && msg.ownerName.trim()) {
      team.ownerName = msg.ownerName.trim().slice(0, 22);
    }
    if (typeof msg.customTeamName === 'string' && msg.customTeamName.trim()) {
      team.name = msg.customTeamName.trim().slice(0, 30);
    }

    this.#broadcastState(room);
  }

  #handleUpdateSettings(room, clientId, settings) {
    this.#requireHost(room, clientId);
    if (room.phase !== 'LOBBY') {
      throw new Error('Settings can only be changed in the lobby');
    }
    room.settings = this.#normalizeSettings(settings);
    for (const t of room.teams) {
      t.purseRemaining = room.settings.purseCr;
      t.rtmRemaining = room.settings.rtmCards;
    }
    this.#broadcastState(room);
  }

  #handleAddBot(room, clientId) {
    this.#requireHost(room, clientId);
    if (room.phase !== 'LOBBY') {
      throw new Error('Bots can only be added in the lobby');
    }
    if (room.teams.length >= 10) {
      throw new Error('Maximum 10 franchises per room');
    }
    const bot = this.#createTeam(room, {
      clientId: `bot-${safeUuid()}`,
      isBot: true,
    });
    bot.ownerName = `${bot.franchise.short} AI`;
    room.teams.push(bot);
    this.#addLog(room, 'SYSTEM', `Added AI franchise ${bot.franchise.name}`);
    this.#broadcastState(room);
  }

  #handleAddHumanSeat(room, clientId, msg = {}) {
    this.#requireHost(room, clientId);
    if (!room.localMode) {
      throw new Error('Pass & Play seats are only available in offline mode');
    }
    if (room.phase !== 'LOBBY') {
      throw new Error('Teams can only be added in the lobby');
    }
    if (room.teams.length >= 10) {
      throw new Error('Maximum 10 franchises per room');
    }
    const humanCount = room.teams.filter((t) => !t.isBot).length;
    const seat = this.#createTeam(room, {
      clientId: `seat-${safeUuid()}`,
      ownerName: msg.ownerName || `Friend ${humanCount + 1}`,
      franchiseId: msg.franchiseId,
      isBot: false,
      isLocalSeat: true,
    });
    room.teams.push(seat);
    this.#addLog(room, 'SYSTEM', `Added local Pass & Play team ${seat.franchise.short} (${seat.ownerName})`);
    this.#broadcastState(room);
  }

  #handleRemoveTeam(room, clientId, teamId) {
    this.#requireHost(room, clientId);
    if (room.phase !== 'LOBBY') return;
    const idx = room.teams.findIndex(
      (t) => t.id === teamId && (t.isBot || (room.localMode && t.clientId !== room.hostClientId))
    );
    if (idx !== -1) {
      const [removed] = room.teams.splice(idx, 1);
      this.#addLog(room, 'SYSTEM', `Removed franchise ${removed.franchise.short}`);
      this.#broadcastState(room);
    }
  }

  #handleStartAuction(room, clientId) {
    this.#requireHost(room, clientId);
    if (room.phase !== 'LOBBY') return;
    if (room.teams.length < 2) {
      throw new Error('Need at least 2 franchises (invite a friend or add an AI bot) to start!');
    }

    room.queue = buildAuctionQueue(room.settings.sets, {
      teamCount: room.teams.length,
      scaleToTeams: room.settings.scaleToTeams,
      maxSquad: room.settings.maxSquad,
    });
    room.queueIndex = -1;
    room.unsoldPool = [];
    room.soldLog = [];
    room.roundNumber = 1;
    room.phase = 'AUCTION';

    this.#addLog(
      room,
      'SYSTEM',
      `IPL Auction started with ${room.teams.length} franchises & ${room.queue.length} players!`
    );
    this.#advanceToNextPlayer(room);
  }

  #handlePlaceBid(room, clientId, amount, teamId) {
    const team = this.#resolveActingHumanTeam(room, clientId, teamId);
    if (!team) throw new Error('You do not control a team in this room');
    this.#executeBid(room, team, amount);
  }

  #executeBid(room, team, amount) {
    const check = canTeamBid(team, room.currentPlayer, amount, room);
    if (!check.ok) {
      if (!team.isBot) throw new Error(check.reason);
      return false;
    }

    room.currentBid = check.bidAmount;
    room.currentBidderId = team.id;
    room.passedTeamIds.delete(team.id);

    room.bidHistory.unshift({
      id: safeUuid(),
      teamId: team.id,
      franchiseShort: team.franchise.short,
      franchiseAccent: team.franchise.accent,
      ownerName: team.ownerName,
      amount: check.bidAmount,
      at: Date.now(),
    });

    const minExtensionMs = Math.min(room.settings.bidTimerSec * 1000, 6000);
    const now = Date.now();
    const remaining = (room.timerEndsAt || now) - now;
    if (remaining < minExtensionMs) {
      room.timerEndsAt = now + minExtensionMs;
    }

    this.#broadcastState(room);
    this.#scheduleAiBid(room);
    return true;
  }

  #handlePassPlayer(room, clientId, teamId) {
    if (room.roundState !== 'BIDDING') return;
    const team = this.#resolveActingHumanTeam(room, clientId, teamId);
    if (!team) return;
    if (room.currentBidderId === team.id) {
      throw new Error('You hold the highest bid and cannot pass');
    }

    room.passedTeamIds.add(team.id);
    this.#broadcastState(room);

    const activeHumans = room.teams.filter(
      (t) =>
        !t.isBot &&
        t.id !== room.currentBidderId &&
        !room.passedTeamIds.has(t.id) &&
        canTeamBid(t, room.currentPlayer, null, room).ok
    );

    if (activeHumans.length === 0) {
      const willingBot = this.#findWillingAiBot(room);
      if (!willingBot) {
        this.#finalizeCurrentPlayer(room);
      }
    }
  }

  #handleRtmDecision(room, clientId, useRtm, teamId) {
    if (room.roundState !== 'RTM_OFFER' && room.roundState !== 'RTM_FINAL') return;
    const ctx = room.rtmContext;
    if (!ctx) return;
    const rtmTeam = room.teams.find((t) => t.id === ctx.rtmTeamId);
    const acting = this.#resolveActingHumanTeam(room, clientId, teamId || ctx.rtmTeamId);
    if (!rtmTeam || !acting || acting.id !== rtmTeam.id) {
      throw new Error('Only the RTM franchise can decide');
    }
    this.#applyRtmDecision(room, rtmTeam, useRtm);
  }

  #applyRtmDecision(room, rtmTeam, useRtm) {
    const ctx = room.rtmContext;
    const winner = room.teams.find((t) => t.id === ctx.winnerTeamId);

    if (!useRtm) {
      this.#addLog(room, 'SYSTEM', `${rtmTeam.franchise.short} declined RTM`);
      this.#awardPlayerToWinner(room, winner, ctx.price, false);
      return;
    }

    if (room.roundState === 'RTM_OFFER') {
      const maxWinner = getMaxAllowedBid(winner, room.settings);
      const minCounter = getNextMinimumBid(ctx.price, room.currentPlayer.basePrice);
      if (maxWinner < minCounter) {
        this.#awardPlayerToWinner(room, rtmTeam, ctx.price, true);
        return;
      }

      this.#clearTimers(room);
      room.roundState = 'RTM_COUNTER';
      room.timerEndsAt = Date.now() + 10000;
      this.#addLog(
        room,
        'SYSTEM',
        `${rtmTeam.franchise.short} triggered RTM! ${winner.franchise.short} has 1 final counter-raise.`
      );
      this.#startTickLoop(room);
      this.#broadcastState(room);

      if (winner.isBot) {
        const val = room.aiValuations.get(winner.id) || 0;
        const doRaise = val >= minCounter && Math.random() < 0.65;
        room.aiTimeout = setTimeout(() => {
          if (room.roundState !== 'RTM_COUNTER') return;
          if (doRaise) {
            this.#applyRtmCounter(room, winner, minCounter);
          } else {
            this.#awardPlayerToWinner(room, rtmTeam, ctx.price, true);
          }
        }, 1200);
        unrefTimer(room.aiTimeout);
      }
    } else if (room.roundState === 'RTM_FINAL') {
      const maxRtm = getMaxAllowedBid(rtmTeam, room.settings);
      if (maxRtm < ctx.price) {
        this.#awardPlayerToWinner(room, winner, ctx.price, false);
        return;
      }
      this.#awardPlayerToWinner(room, rtmTeam, ctx.price, true);
    }
  }

  #handleRtmCounter(room, clientId, amount, teamId) {
    if (room.roundState !== 'RTM_COUNTER') return;
    const ctx = room.rtmContext;
    const winner = room.teams.find((t) => t.id === ctx?.winnerTeamId);
    const acting = this.#resolveActingHumanTeam(room, clientId, teamId || ctx?.winnerTeamId);
    if (!winner || !acting || acting.id !== winner.id) {
      throw new Error('Only the winning bidder can counter-raise');
    }
    this.#applyRtmCounter(room, winner, amount);
  }

  #applyRtmCounter(room, winner, amount) {
    const ctx = room.rtmContext;
    const minCounter = getNextMinimumBid(ctx.price, room.currentPlayer.basePrice);
    const target = roundCr(amount ?? minCounter);
    const maxWinner = getMaxAllowedBid(winner, room.settings);

    if (target < minCounter) {
      throw new Error(`Counter bid must be at least ₹${minCounter.toFixed(2)} Cr`);
    }
    if (target > maxWinner) {
      throw new Error(`Exceeds max safe bid (₹${maxWinner.toFixed(2)} Cr)`);
    }

    this.#clearTimers(room);
    ctx.price = target;
    room.currentBid = target;
    const rtmTeam = room.teams.find((t) => t.id === ctx.rtmTeamId);

    if (getMaxAllowedBid(rtmTeam, room.settings) < target) {
      this.#addLog(
        room,
        'SYSTEM',
        `${winner.franchise.short} raised to ₹${target.toFixed(2)} Cr — exceeds ${rtmTeam.franchise.short}'s max purse!`
      );
      this.#awardPlayerToWinner(room, winner, target, false);
      return;
    }

    room.roundState = 'RTM_FINAL';
    room.timerEndsAt = Date.now() + 10000;
    this.#addLog(
      room,
      'SYSTEM',
      `${winner.franchise.short} counter-raised to ₹${target.toFixed(2)} Cr! ${rtmTeam.franchise.short} to match or pass.`
    );
    this.#startTickLoop(room);
    this.#broadcastState(room);

    if (rtmTeam.isBot) {
      const val = room.aiValuations.get(rtmTeam.id) || 0;
      room.aiTimeout = setTimeout(() => {
        if (room.roundState !== 'RTM_FINAL') return;
        this.#applyRtmDecision(room, rtmTeam, val >= target);
      }, 1200);
      unrefTimer(room.aiTimeout);
    }
  }

  #handleRtmCounterPass(room, clientId, teamId) {
    if (room.roundState !== 'RTM_COUNTER') return;
    const ctx = room.rtmContext;
    const winner = room.teams.find((t) => t.id === ctx?.winnerTeamId);
    const acting = this.#resolveActingHumanTeam(room, clientId, teamId || ctx?.winnerTeamId);
    if (!winner || !acting || acting.id !== winner.id) return;
    const rtmTeam = room.teams.find((t) => t.id === ctx.rtmTeamId);
    this.#awardPlayerToWinner(room, rtmTeam, ctx.price, true);
  }

  #handleTogglePause(room, clientId) {
    this.#requireHost(room, clientId);
    if (room.phase !== 'AUCTION') return;

    if (room.roundState === 'BIDDING') {
      room.remainingOnPauseMs = Math.max(1000, (room.timerEndsAt || Date.now()) - Date.now());
      room.timerEndsAt = null;
      room.roundState = 'PAUSED';
      this.#clearTimers(room);
      this.#addLog(room, 'SYSTEM', 'Host paused the auction');
      this.#broadcastState(room);
    } else if (room.roundState === 'PAUSED') {
      room.roundState = 'BIDDING';
      room.timerEndsAt = Date.now() + (room.remainingOnPauseMs || room.settings.bidTimerSec * 1000);
      room.remainingOnPauseMs = 0;
      this.#addLog(room, 'SYSTEM', 'Auction resumed');
      this.#startTickLoop(room);
      this.#scheduleAiBid(room);
      this.#broadcastState(room);
    }
  }

  #handleSkipPlayer(room, clientId) {
    this.#requireHost(room, clientId);
    if (room.phase !== 'AUCTION') return;
    if (room.roundState !== 'BIDDING' && room.roundState !== 'PAUSED') return;
    this.#finalizeCurrentPlayer(room);
  }

  #handleReauctionUnsold(room, clientId) {
    this.#requireHost(room, clientId);
    if (room.unsoldPool.length === 0) {
      throw new Error('No unsold players available to re-auction');
    }
    if (room.roundState === 'HAMMER') return;

    this.#clearTimers(room);
    room.queue = [...room.unsoldPool];
    room.unsoldPool = [];
    room.queueIndex = -1;
    room.roundNumber += 1;
    room.phase = 'AUCTION';
    this.#addLog(
      room,
      'SYSTEM',
      `Accelerated Round ${room.roundNumber}: ${room.queue.length} unsold players returning!`
    );
    this.#advanceToNextPlayer(room);
  }

  #handleEndAuction(room, clientId) {
    this.#requireHost(room, clientId);
    this.#finishAuction(room);
  }

  #handleSetLeadership(room, clientId, msg) {
    const team = this.#resolveActingHumanTeam(room, clientId, msg.teamId);
    if (!team) return;
    const squadIds = new Set(team.squad.map((s) => s.player.id));
    if (msg.captainId !== undefined) {
      team.captainId = msg.captainId && squadIds.has(msg.captainId) ? msg.captainId : null;
    }
    if (msg.viceCaptainId !== undefined) {
      team.viceCaptainId =
        msg.viceCaptainId && squadIds.has(msg.viceCaptainId) && msg.viceCaptainId !== team.captainId
          ? msg.viceCaptainId
          : null;
    }
    this.#broadcastState(room);
  }

  #handleChat(room, clientId, text, isReaction, teamId) {
    const team = this.#resolveActingHumanTeam(room, clientId, teamId);
    const clean = String(text || '').trim().slice(0, 140);
    if (!clean || !team) return;

    this.#addLog(room, isReaction ? 'REACTION' : 'CHAT', clean, team);
    this.#broadcastState(room);
  }

  #advanceToNextPlayer(room) {
    this.#clearTimers(room);
    room.queueIndex += 1;

    if (room.queueIndex >= room.queue.length) {
      this.#finishAuction(room);
      return;
    }

    const prevSet = room.currentPlayer?.set || null;
    const player = room.queue[room.queueIndex];
    room.currentPlayer = player;
    room.currentBid = null;
    room.currentBidderId = null;
    room.rtmContext = null;
    room.passedTeamIds = new Set();
    room.bidHistory = [];
    room.lastHammerResult = null;
    room.roundState = 'BIDDING';
    room.timerEndsAt = Date.now() + room.settings.bidTimerSec * 1000;

    if (prevSet !== player.set) {
      const setMeta = SET_ORDER.find((s) => s.id === player.set);
      const countInSet = room.queue.filter((q) => q.set === player.set).length;
      if (setMeta) {
        this.#addLog(
          room,
          'SYSTEM',
          `🎙️ Presenting Set ${setMeta.code}: ${setMeta.label} (${countInSet} players)`
        );
      }
    }

    room.aiValuations = new Map();
    for (const t of room.teams) {
      if (t.isBot) {
        room.aiValuations.set(t.id, computeAiValuation(t, player, room.settings));
      }
    }

    this.#startTickLoop(room);
    this.#scheduleAiBid(room);
    this.#broadcastState(room);
  }

  #startTickLoop(room) {
    if (room.tickInterval) clearInterval(room.tickInterval);
    room.tickInterval = setInterval(() => {
      if (!room.timerEndsAt) return;
      if (Date.now() < room.timerEndsAt) return;

      if (room.roundState === 'BIDDING') {
        this.#finalizeCurrentPlayer(room);
      } else if (room.roundState === 'RTM_OFFER' || room.roundState === 'RTM_FINAL') {
        const winner = room.teams.find((t) => t.id === room.rtmContext?.winnerTeamId);
        this.#awardPlayerToWinner(room, winner, room.rtmContext.price, false);
      } else if (room.roundState === 'RTM_COUNTER') {
        const rtmTeam = room.teams.find((t) => t.id === room.rtmContext?.rtmTeamId);
        this.#awardPlayerToWinner(room, rtmTeam, room.rtmContext.price, true);
      }
    }, 200);
    unrefTimer(room.tickInterval);
  }

  #findWillingAiBot(room) {
    const player = room.currentPlayer;
    if (!player) return null;
    const minNext = getNextMinimumBid(room.currentBid, player.basePrice);

    const candidates = room.teams.filter((t) => {
      if (!t.isBot) return false;
      const val = room.aiValuations.get(t.id) || 0;
      if (minNext > val) return false;
      return canTeamBid(t, player, minNext, room).ok;
    });

    if (candidates.length === 0) return null;
    candidates.sort(
      (a, b) =>
        (room.aiValuations.get(b.id) || 0) - (room.aiValuations.get(a.id) || 0)
    );
    const pickIdx = candidates.length > 1 && Math.random() < 0.35 ? 1 : 0;
    return { bot: candidates[pickIdx], bidAmount: minNext };
  }

  #scheduleAiBid(room) {
    if (room.aiTimeout) {
      clearTimeout(room.aiTimeout);
      room.aiTimeout = null;
    }
    if (room.roundState !== 'BIDDING') return;

    const pick = this.#findWillingAiBot(room);
    if (!pick) return;

    const delayMs = 900 + Math.floor(Math.random() * 1400);
    room.aiTimeout = setTimeout(() => {
      if (room.roundState !== 'BIDDING') return;
      const recheck = this.#findWillingAiBot(room);
      if (recheck) {
        this.#executeBid(room, recheck.bot, recheck.bidAmount);
      }
    }, delayMs);
    unrefTimer(room.aiTimeout);
  }

  #finalizeCurrentPlayer(room) {
    if (room.roundState !== 'BIDDING' && room.roundState !== 'PAUSED') return;
    this.#clearTimers(room);

    const player = room.currentPlayer;
    if (!player) return;

    if (room.currentBidderId && room.currentBid !== null) {
      const winner = room.teams.find((t) => t.id === room.currentBidderId);
      const rtmTeam = room.teams.find(
        (t) =>
          t.id !== winner?.id &&
          t.franchise.id === player.lastTeam &&
          t.rtmRemaining > 0 &&
          t.squad.length < room.settings.maxSquad &&
          !(player.overseas && t.overseasCount >= room.settings.maxOverseas) &&
          getMaxAllowedBid(t, room.settings) >= room.currentBid
      );

      if (rtmTeam && winner) {
        room.roundState = 'RTM_OFFER';
        room.rtmContext = {
          rtmTeamId: rtmTeam.id,
          winnerTeamId: winner.id,
          price: room.currentBid,
        };
        room.timerEndsAt = Date.now() + 10000;
        this.#addLog(
          room,
          'SYSTEM',
          `🔥 RTM Available! ${rtmTeam.franchise.short} can match ₹${room.currentBid.toFixed(2)} Cr for ${player.name}!`
        );
        this.#startTickLoop(room);
        this.#broadcastState(room);

        if (rtmTeam.isBot) {
          const val = room.aiValuations.get(rtmTeam.id) || 0;
          room.aiTimeout = setTimeout(() => {
            if (room.roundState !== 'RTM_OFFER') return;
            this.#applyRtmDecision(room, rtmTeam, val >= room.currentBid);
          }, 1200);
          unrefTimer(room.aiTimeout);
        }
        return;
      }

      this.#awardPlayerToWinner(room, winner, room.currentBid, false);
      return;
    }

    room.roundState = 'HAMMER';
    room.timerEndsAt = null;
    room.unsoldPool.push(player);
    const result = { sold: false, player, price: 0 };
    room.lastHammerResult = result;
    room.soldLog.unshift(result);
    this.#addLog(room, 'UNSOLD', `${player.name} went UNSOLD`);
    this.#broadcastState(room);

    room.hammerTimeout = setTimeout(() => {
      if (room.phase === 'AUCTION') this.#advanceToNextPlayer(room);
    }, 3000);
    unrefTimer(room.hammerTimeout);
  }

  #awardPlayerToWinner(room, team, price, viaRtm) {
    this.#clearTimers(room);
    const player = room.currentPlayer;
    if (!player || !team) return;

    room.roundState = 'HAMMER';
    room.timerEndsAt = null;
    room.rtmContext = null;

    team.purseRemaining = roundCr(team.purseRemaining - price);
    if (player.overseas) team.overseasCount += 1;
    if (viaRtm && team.rtmRemaining > 0) team.rtmRemaining -= 1;
    team.squad.push({ player, price, viaRtm });

    const result = {
      sold: true,
      viaRtm,
      player,
      price,
      teamId: team.id,
      franchise: team.franchise,
      ownerName: team.ownerName,
    };
    room.lastHammerResult = result;
    room.soldLog.unshift(result);
    this.#addLog(
      room,
      'SOLD',
      `${player.name} ${viaRtm ? 'MATCHED via RTM by' : 'SOLD to'} ${team.franchise.short} for ₹${price.toFixed(2)} Cr!`
    );
    this.#broadcastState(room);

    room.hammerTimeout = setTimeout(() => {
      if (room.phase === 'AUCTION') {
        this.#advanceToNextPlayer(room);
      }
    }, 3000);
    unrefTimer(room.hammerTimeout);
  }

  #finishAuction(room) {
    this.#clearTimers(room);
    room.phase = 'COMPLETED';
    room.roundState = 'IDLE';
    room.timerEndsAt = null;
    room.currentPlayer = null;
    room.rtmContext = null;
    this.#addLog(room, 'SYSTEM', 'Auction Complete! Viewing final squads & standings.');
    this.#broadcastState(room);
  }

  #clearTimers(room) {
    if (room.tickInterval) {
      clearInterval(room.tickInterval);
      room.tickInterval = null;
    }
    if (room.aiTimeout) {
      clearTimeout(room.aiTimeout);
      room.aiTimeout = null;
    }
    if (room.hammerTimeout) {
      clearTimeout(room.hammerTimeout);
      room.hammerTimeout = null;
    }
  }

  #addLog(room, kind, text, team = null) {
    room.lastActivityAt = Date.now();
    room.chat.push({
      id: safeUuid(),
      kind,
      text,
      sender: team ? team.ownerName : 'Auctioneer',
      franchiseShort: team ? team.franchise.short : 'IPL',
      accent: team ? team.franchise.accent : '#ff4d5a',
      at: Date.now(),
    });
    if (room.chat.length > 80) room.chat.shift();
  }

  #broadcastState(room, exceptWs = null) {
    for (const [ws, meta] of this.socketMeta.entries()) {
      if (meta.roomCode === room.code && ws !== exceptWs) {
        this.sendStateToSocket(ws, room, meta.clientId);
      }
    }
  }

  pruneStaleRooms(maxIdleMs = 6 * 60 * 60 * 1000) {
    const cutoff = Date.now() - maxIdleMs;
    for (const [code, room] of this.rooms.entries()) {
      let hasConnectedSocket = false;
      for (const meta of this.socketMeta.values()) {
        if (meta.roomCode === code) {
          hasConnectedSocket = true;
          break;
        }
      }
      if (!hasConnectedSocket && (room.lastActivityAt || room.createdAt) < cutoff) {
        this.#clearTimers(room);
        this.rooms.delete(code);
      }
    }
  }

  shutdown() {
    for (const room of this.rooms.values()) {
      this.#clearTimers(room);
    }
    this.rooms.clear();
  }
}
