

const {
  Player,
  CareerStats,
  TournamentSquad,
  Ball,
  Over,
  Innings,
  Match,
  BattingStats,
  BowlingStats,
  FieldingStats,
} = require('../models');
const { recomputeCareerStatsForPlayer, recomputeCareerStatsForPlayers } = require('../services/statsEngine');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { parseQueryOptions, buildPaginatedResponse } = require('../utils/queryHelpers');

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function ensureUniquePlayerName(name, localityId, excludePlayerId = null) {
  const clean = name.trim();
  if (!clean) return;
  const filter = {
    name: { $regex: new RegExp(`^${escapeRegex(clean)}$`, 'i') },
    isGuest: { $ne: true },
  };
  if (localityId) filter.locality = localityId;
  if (excludePlayerId) filter._id = { $ne: excludePlayerId };

  const conflict = await Player.findOne(filter).select('name').lean();
  if (conflict) {
    throw ApiError.conflict(`A player named "${conflict.name}" already exists in this village.`);
  }
}

// POST /api/players
const createPlayer = asyncHandler(async (req, res) => {
  const { name, photo, jerseyNumber, dateOfBirth, nationality, role, battingStyle, bowlingStyle } = req.body;
  const localityId = req.body.locality || req.user?.locality || req.localityId;

  await ensureUniquePlayerName(name, localityId);

  const player = await Player.create({
    name: name.trim(),
    photo,
    jerseyNumber,
    dateOfBirth,
    nationality,
    role,
    battingStyle,
    bowlingStyle,
    locality: localityId,
    createdBy: req.user._id,
  });

  await CareerStats.create({ player: player._id });

  res.status(201).json({ success: true, data: player });
});

// GET /api/players
const getPlayers = asyncHandler(async (req, res) => {
  const { skip, limit, sort, page } = parseQueryOptions(req.query, { defaultSort: 'name' });

  const filter = { isGuest: { $ne: true } };
  if (req.query.role) filter.role = req.query.role;
  if (req.query.search) filter.$text = { $search: req.query.search };
  if (req.query.isActive !== undefined) filter.isActive = req.query.isActive === 'true';
  if (req.localityId) filter.locality = req.localityId;

  const [players, total] = await Promise.all([
    Player.find(filter)
      .select('name photo role battingStyle bowlingStyle jerseyNumber isActive locality')
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean(),
    Player.countDocuments(filter),
  ]);

  res.json(buildPaginatedResponse(players, total, page, limit));
});

// GET /api/players/:id  -> full profile including career stats
const getPlayerById = asyncHandler(async (req, res) => {
  const player = await Player.findById(req.params.id).lean();
  if (!player) throw ApiError.notFound('Player not found');

  const careerStats = await recomputeCareerStatsForPlayer(req.params.id);
  res.json({ success: true, data: { player, careerStats: careerStats || null } });
});

// PATCH /api/players/:id
const updatePlayer = asyncHandler(async (req, res) => {
  const allowedFields = [
    'name',
    'photo',
    'jerseyNumber',
    'dateOfBirth',
    'nationality',
    'role',
    'battingStyle',
    'bowlingStyle',
    'isActive',
  ];
  const updates = {};
  allowedFields.forEach((f) => {
    if (req.body[f] !== undefined) updates[f] = req.body[f];
  });

  const existing = await Player.findById(req.params.id);
  if (!existing) throw ApiError.notFound('Player not found');

  if (updates.name !== undefined) {
    updates.name = updates.name.trim();
    await ensureUniquePlayerName(updates.name, existing.locality, existing._id);
  }

  if (!existing.createdBy) {
    existing.createdBy = req.user._id;
  }

  Object.assign(existing, updates);
  await existing.save();

  res.json({ success: true, data: existing });
});

// // DELETE /api/players/:id
// const deletePlayer = asyncHandler(async (req, res) => {
//   const player = await Player.findById(req.params.id);
//   if (!player) throw ApiError.notFound('Player not found');

//   await player.deleteOne();
//   await CareerStats.deleteOne({ player: player._id });

//   res.json({ success: true, message: 'Player deleted successfully' });
// });

// DELETE /api/players/:id
const deletePlayer = asyncHandler(async (req, res) => {
  const player = await Player.findById(req.params.id);
  if (!player) throw ApiError.notFound('Player not found');

  await player.deleteOne();
  await CareerStats.deleteOne({ player: player._id });
  await TournamentSquad.deleteMany({ player: player._id });

  res.json({ success: true, message: 'Player deleted successfully' });
});

const { syncPlayers } = require('../services/playerSyncService');
const { promoteAndMergeGuestPlayers } = require('../utils/repairGuestPlayers');

const syncPlayersController = asyncHandler(async (req, res) => {
  const result = await syncPlayers(req.user._id, { force: true });
  res.json({ success: true, message: 'Players synchronized successfully', data: result });
});

const mergeDuplicatePlayersController = asyncHandler(async (req, res) => {
  const result = await promoteAndMergeGuestPlayers();
  res.json({ success: true, message: 'Duplicate players merged successfully', data: result });
});

// POST /api/players/merge  { sourceId, targetId } — merge source player's stats/balls/matches into target player and remove source
const mergePlayers = asyncHandler(async (req, res) => {
  const { sourceId, targetId } = req.body;
  if (!sourceId || !targetId) throw ApiError.badRequest('sourceId and targetId are required');
  if (String(sourceId) === String(targetId)) throw ApiError.badRequest('Cannot merge a player into themselves');

  const [source, target] = await Promise.all([Player.findById(sourceId), Player.findById(targetId)]);
  if (!source || !target) throw ApiError.notFound('Source or target player not found');

  await Promise.all([
    Ball.updateMany({ striker: source._id }, { $set: { striker: target._id } }),
    Ball.updateMany({ nonStriker: source._id }, { $set: { nonStriker: target._id } }),
    Ball.updateMany({ bowler: source._id }, { $set: { bowler: target._id } }),
    Ball.updateMany({ 'wicket.playerOut': source._id }, { $set: { 'wicket.playerOut': target._id } }),
    Ball.updateMany({ 'wicket.fielder': source._id }, { $set: { 'wicket.fielder': target._id } }),
    Over.updateMany({ bowler: source._id }, { $set: { bowler: target._id } }),
    Innings.updateMany({ currentStrikerBatsman: source._id }, { $set: { currentStrikerBatsman: target._id } }),
    Innings.updateMany({ currentNonStrikerBatsman: source._id }, { $set: { currentNonStrikerBatsman: target._id } }),
    Innings.updateMany({ currentBowler: source._id }, { $set: { currentBowler: target._id } }),
    Innings.updateMany(
      { 'fallOfWickets.playerOut': source._id },
      { $set: { 'fallOfWickets.$[f].playerOut': target._id } },
      { arrayFilters: [{ 'f.playerOut': source._id }] }
    ),
    Innings.updateMany(
      { 'partnerships.batsman1': source._id },
      { $set: { 'partnerships.$[p].batsman1': target._id } },
      { arrayFilters: [{ 'p.batsman1': source._id }] }
    ),
    Innings.updateMany(
      { 'partnerships.batsman2': source._id },
      { $set: { 'partnerships.$[p].batsman2': target._id } },
      { arrayFilters: [{ 'p.batsman2': source._id }] }
    ),
    Match.updateMany({ manOfTheMatch: source._id }, { $set: { manOfTheMatch: target._id } }),
    BattingStats.updateMany({ bowlerOut: source._id }, { $set: { bowlerOut: target._id } }),
    BattingStats.updateMany({ fielderOut: source._id }, { $set: { fielderOut: target._id } }),
  ]);

  // Dedupe array references in Match Playing XIs and TournamentSquads
  const matchesWithSource = await Match.find({
    $or: [{ teamAPlayingXI: source._id }, { teamBPlayingXI: source._id }],
  });
  for (const m of matchesWithSource) {
    const replaceArr = (arr) => {
      const hasSource = arr.some((id) => String(id) === String(source._id));
      if (!hasSource) return arr;
      const filtered = arr.filter((id) => String(id) !== String(source._id));
      if (!filtered.some((id) => String(id) === String(target._id))) filtered.push(target._id);
      return filtered;
    };
    m.teamAPlayingXI = replaceArr(m.teamAPlayingXI || []);
    m.teamBPlayingXI = replaceArr(m.teamBPlayingXI || []);
    await m.save();
  }

  const squadsWithSource = await TournamentSquad.find({ player: source._id });
  for (const sq of squadsWithSource) {
    const targetExists = await TournamentSquad.findOne({
      tournament: sq.tournament,
      team: sq.team,
      player: target._id,
    });
    if (targetExists) {
      await sq.deleteOne();
    } else {
      sq.player = target._id;
      await sq.save();
    }
  }

  // Merge per-innings BattingStats / BowlingStats / FieldingStats without violating unique indexes
  for (const srcRow of await BattingStats.find({ player: source._id })) {
    const tgtRow = await BattingStats.findOne({ player: target._id, match: srcRow.match, innings: srcRow.innings });
    if (tgtRow) {
      tgtRow.runs += srcRow.runs;
      tgtRow.ballsFaced += srcRow.ballsFaced;
      tgtRow.fours += srcRow.fours;
      tgtRow.sixes += srcRow.sixes;
      if (srcRow.isOut) {
        tgtRow.isOut = true;
        tgtRow.dismissalType = srcRow.dismissalType;
        tgtRow.bowlerOut = srcRow.bowlerOut || tgtRow.bowlerOut;
        tgtRow.fielderOut = srcRow.fielderOut || tgtRow.fielderOut;
      }
      await tgtRow.save();
      await srcRow.deleteOne();
    } else {
      srcRow.player = target._id;
      await srcRow.save();
    }
  }

  for (const srcRow of await BowlingStats.find({ player: source._id })) {
    const tgtRow = await BowlingStats.findOne({ player: target._id, match: srcRow.match, innings: srcRow.innings });
    if (tgtRow) {
      tgtRow.ballsBowled += srcRow.ballsBowled;
      tgtRow.dotBalls += srcRow.dotBalls;
      tgtRow.wides += srcRow.wides;
      tgtRow.noBalls += srcRow.noBalls;
      tgtRow.runsConceded += srcRow.runsConceded;
      tgtRow.wickets += srcRow.wickets;
      await tgtRow.save();
      await srcRow.deleteOne();
    } else {
      srcRow.player = target._id;
      await srcRow.save();
    }
  }

  for (const srcRow of await FieldingStats.find({ player: source._id })) {
    const tgtRow = await FieldingStats.findOne({ player: target._id, match: srcRow.match });
    if (tgtRow) {
      tgtRow.catches += srcRow.catches;
      tgtRow.runOuts += srcRow.runOuts;
      tgtRow.stumpings += srcRow.stumpings;
      await tgtRow.save();
      await srcRow.deleteOne();
    } else {
      srcRow.player = target._id;
      await srcRow.save();
    }
  }

  await CareerStats.deleteOne({ player: source._id });
  await source.deleteOne();
  await recomputeCareerStatsForPlayers([target._id]);

  res.json({ success: true, message: `Merged "${source.name}" into "${target.name}"`, data: target });
});

module.exports = {
  createPlayer,
  getPlayers,
  getPlayerById,
  updatePlayer,
  deletePlayer,
  syncPlayersController,
  mergeDuplicatePlayersController,
  mergePlayers,
};