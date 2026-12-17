import { IPL_PLAYERS } from './data/iplPlayers.js';
import { IPL_FRANCHISES, SET_ORDER } from './data/franchises.js';

export const MIN_BASE_RESERVE = 0.25;

export function roundCr(val) {
  return Math.round(val * 100) / 100;
}

/**
 * Clean IPL slabs aligned to 25 Lakhs, 50 Lakhs, 75 Lakhs, and 1 Crore steps:
 * - < 5.00 Cr: +0.25 Cr (25 Lakhs)
 * - 5.00 to < 12.00 Cr: +0.50 Cr (50 Lakhs)
 * - >= 12.00 Cr: +1.00 Cr (1 Crore)
 */
export function getNextBidIncrement(currentBid) {
  if (currentBid < 5.0) return 0.25;
  if (currentBid < 12.0) return 0.5;
  return 1.0;
}

export function getNextMinimumBid(currentBid, basePrice) {
  if (currentBid === null || currentBid === undefined) {
    return roundCr(basePrice);
  }
  return roundCr(currentBid + getNextBidIncrement(currentBid));
}

export function getMaxAllowedBid(team, settings) {
  const remainingSlotsAfterThis = Math.max(
    0,
    settings.minSquad - (team.squad.length + 1)
  );
  const reserve = roundCr(remainingSlotsAfterThis * MIN_BASE_RESERVE);
  return Math.max(0, roundCr(team.purseRemaining - reserve));
}

export const ALLOWED_BID_STEPS = [0.25, 0.5, 0.75, 1.0];

export function canTeamBid(team, player, bidAmount, roomState) {
  const { settings, currentBid, currentBidderId, roundState } = roomState;
  if (!team || !player) return { ok: false, reason: 'Invalid team or player' };
  if (roundState !== 'BIDDING') {
    return { ok: false, reason: 'Bidding is not active right now' };
  }
  if (currentBidderId === team.id) {
    return { ok: false, reason: 'You already hold the highest bid' };
  }
  if (team.squad.length >= settings.maxSquad) {
    return { ok: false, reason: `Squad is full (${settings.maxSquad} players)` };
  }
  if (player.overseas && team.overseasCount >= settings.maxOverseas) {
    return {
      ok: false,
      reason: `Overseas limit reached (${settings.maxOverseas})`,
    };
  }

  const minNext = getNextMinimumBid(currentBid, player.basePrice);
  const targetBid = roundCr(bidAmount ?? minNext);

  if (targetBid < minNext) {
    return { ok: false, reason: `Minimum bid is ₹${minNext.toFixed(2)} Cr` };
  }

  // Validate against official 25L / 50L / 75L / 1Cr step options
  const baseRef = currentBid === null || currentBid === undefined ? player.basePrice : currentBid;
  const delta = roundCr(targetBid - baseRef);
  const isValidOpening =
    (currentBid === null || currentBid === undefined) &&
    (delta === 0 || ALLOWED_BID_STEPS.includes(delta));
  const isValidRaise =
    currentBid !== null &&
    currentBid !== undefined &&
    ALLOWED_BID_STEPS.includes(delta);

  if (!isValidOpening && !isValidRaise && targetBid !== minNext) {
    return {
      ok: false,
      reason: 'Bid must use +25 Lakhs, +50 Lakhs, +75 Lakhs, or +1 Cr steps',
    };
  }

  const maxAllowed = getMaxAllowedBid(team, settings);
  if (targetBid > maxAllowed) {
    return {
      ok: false,
      reason: `Exceeds max safe bid (₹${maxAllowed.toFixed(2)} Cr)`,
    };
  }

  return { ok: true, bidAmount: targetBid };
}

/**
 * Build auction queue in the exact set order chosen by the Auction Conductor (host),
 * optionally scaled proportionally to the number of participating teams.
 */
export function buildAuctionQueue(
  orderedSets,
  { teamCount = 10, scaleToTeams = false, maxSquad = 22 } = {},
  shuffleFn = shuffleArray
) {
  const validSetIds = new Set(SET_ORDER.map((s) => s.id));
  const chosenSets =
    orderedSets && orderedSets.length > 0
      ? orderedSets.filter((id) => validSetIds.has(id))
      : SET_ORDER.map((s) => s.id);

  // Target pool size when scaled to number of teams: ~1.4x total squad capacity (min 24, max full pool)
  const targetTotal = scaleToTeams
    ? Math.min(
        IPL_PLAYERS.length,
        Math.max(chosenSets.length * 2, Math.round(teamCount * maxSquad * 1.35))
      )
    : IPL_PLAYERS.length;

  const grouped = chosenSets.map((setId) => ({
    setId,
    players: IPL_PLAYERS.filter((pl) => pl.set === setId).map((pl) => ({ ...pl })),
  }));

  const totalAvailable = grouped.reduce((acc, g) => acc + g.players.length, 0);
  const ratio =
    scaleToTeams && totalAvailable > targetTotal ? targetTotal / totalAvailable : 1;

  const queue = [];
  for (const group of grouped) {
    if (group.players.length === 0) continue;
    let selected = group.players;
    if (ratio < 1) {
      const keepCount = Math.max(
        2,
        Math.min(group.players.length, Math.round(group.players.length * ratio))
      );
      // Sort highest-rated stars first so small friend lobbies still get marquee stars, then shuffle within set
      selected = [...group.players]
        .sort((a, b) => b.rating - a.rating)
        .slice(0, keepCount);
    }
    queue.push(...shuffleFn(selected));
  }
  return queue;
}

export function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Compute AI bot valuation (in Cr) for a player given the bot team's needs.
 */
export function computeAiValuation(team, player, settings) {
  const maxBid = getMaxAllowedBid(team, settings);
  if (maxBid < player.basePrice) return 0;

  const r = player.rating;
  let fairValue;
  if (r >= 96) fairValue = 16 + (r - 96) * 2.5;
  else if (r >= 92) fairValue = 10 + (r - 92) * 1.5;
  else if (r >= 88) fairValue = 5.5 + (r - 88) * 1.1;
  else if (r >= 84) fairValue = 2.2 + (r - 84) * 0.8;
  else fairValue = Math.max(player.basePrice, 0.5 + (r - 78) * 0.35);

  const purseScale = settings.purseCr / 100;
  fairValue *= purseScale;

  const counts = countRoles(team.squad);
  let needBoost = 1.0;
  if (player.role === 'WK' && counts.WK === 0) needBoost = 1.3;
  else if (player.role === 'WK' && counts.WK >= 3) needBoost = 0.55;
  else if (player.role === 'BOWL' && counts.BOWL < 4) needBoost = 1.22;
  else if (player.role === 'AR' && counts.AR < 3) needBoost = 1.18;
  else if (player.role === 'BAT' && counts.BAT < 4) needBoost = 1.15;

  const remainingSlots = Math.max(1, settings.minSquad - team.squad.length);
  const avgPerSlot = team.purseRemaining / remainingSlots;
  const pacingCap = Math.max(player.basePrice, avgPerSlot * 2.8);

  const jitter = 0.82 + Math.random() * 0.36;
  const target = Math.min(maxBid, pacingCap, fairValue * needBoost * jitter);
  return roundCr(target);
}

export function countRoles(squad) {
  const counts = { BAT: 0, BOWL: 0, AR: 0, WK: 0 };
  for (const item of squad) {
    const role = item.player?.role || item.role;
    if (counts[role] !== undefined) counts[role]++;
  }
  return counts;
}

export function evaluateTeam(team, settings) {
  const squad = team.squad || [];
  const roles = countRoles(squad);

  const sorted = [...squad].sort((a, b) => b.player.rating - a.player.rating);
  const bestXI = [];
  let xiOverseas = 0;

  for (const entry of sorted) {
    if (bestXI.length >= 11) break;
    if (entry.player.overseas && xiOverseas >= 4) continue;
    if (entry.player.overseas) xiOverseas++;
    bestXI.push(entry);
  }

  const xiAvgRating =
    bestXI.length > 0
      ? bestXI.reduce((acc, e) => acc + e.player.rating, 0) / bestXI.length
      : 0;

  const xiCompleteness = (bestXI.length / 11) * 35;
  const qualityScore = ((Math.max(70, xiAvgRating) - 70) / 30) * 40;

  const xiRoles = countRoles(bestXI);
  let balanceScore = 0;
  if (xiRoles.WK >= 1) balanceScore += 6;
  if (xiRoles.BAT >= 3) balanceScore += 6;
  if (xiRoles.AR >= 2) balanceScore += 6;
  if (xiRoles.BOWL >= 3) balanceScore += 7;

  const totalScore = Math.round(
    Math.min(100, xiCompleteness + qualityScore + balanceScore)
  );

  const totalSpent = roundCr(settings.purseCr - team.purseRemaining);

  return {
    teamId: team.id,
    teamName: team.name,
    franchise: team.franchise,
    ownerName: team.ownerName,
    isBot: team.isBot,
    captainId: team.captainId,
    viceCaptainId: team.viceCaptainId,
    squadCount: squad.length,
    overseasCount: team.overseasCount,
    purseRemaining: team.purseRemaining,
    totalSpent,
    roles,
    bestXI,
    xiAvgRating: Math.round(xiAvgRating * 10) / 10,
    score: totalScore,
  };
}

export function getAvailableFranchise(takenIds) {
  const taken = new Set(takenIds);
  return (
    IPL_FRANCHISES.find((f) => !taken.has(f.id)) || {
      id: `XI-${taken.size + 1}`,
      name: `Franchise ${taken.size + 1}`,
      short: `F${taken.size + 1}`,
      city: 'India',
      titles: 0,
      accent: '#ff4d5a',
      tagline: 'Play Bold',
    }
  );
}
