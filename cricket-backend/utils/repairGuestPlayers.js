const {
  Player,
  CareerStats,
  Match,
  Innings,
  Ball,
  BattingStats,
  BowlingStats,
  FieldingStats,
  Team,
  TournamentSquad,
  Locality,
} = require('../models');
const { recomputeCareerStatsForPlayer } = require('../services/statsEngine');
const logger = require('../utils/logger');

/**
 * Safely merges BattingStats rows for `dupId` into `primaryId`, handling
 * the `{ player, match, innings }` unique index if both rows exist.
 */
async function mergeBattingStats(dupId, primaryId) {
  const dupRows = await BattingStats.find({ player: dupId });
  for (const row of dupRows) {
    const existing = await BattingStats.findOne({
      player: primaryId,
      match: row.match,
      innings: row.innings,
    });
    if (existing) {
      existing.runs += row.runs;
      existing.ballsFaced += row.ballsFaced;
      existing.fours += row.fours;
      existing.sixes += row.sixes;
      if (row.isOut && !existing.isOut) {
        existing.isOut = true;
        existing.dismissalType = row.dismissalType;
        existing.bowlerOut = row.bowlerOut;
        existing.fielderOut = row.fielderOut;
      }
      await existing.save();
      await BattingStats.deleteOne({ _id: row._id });
    } else {
      await BattingStats.updateOne({ _id: row._id }, { $set: { player: primaryId } });
    }
  }
}

async function mergeBowlingStats(dupId, primaryId) {
  const dupRows = await BowlingStats.find({ player: dupId });
  for (const row of dupRows) {
    const existing = await BowlingStats.findOne({
      player: primaryId,
      match: row.match,
      innings: row.innings,
    });
    if (existing) {
      existing.ballsBowled += row.ballsBowled;
      existing.runsConceded += row.runsConceded;
      existing.wickets += row.wickets;
      existing.maidens += row.maidens;
      existing.dotBalls += row.dotBalls;
      existing.wides += row.wides;
      existing.noBalls += row.noBalls;
      await existing.save();
      await BowlingStats.deleteOne({ _id: row._id });
    } else {
      await BowlingStats.updateOne({ _id: row._id }, { $set: { player: primaryId } });
    }
  }
}

async function mergeFieldingStats(dupId, primaryId) {
  const dupRows = await FieldingStats.find({ player: dupId });
  for (const row of dupRows) {
    const existing = await FieldingStats.findOne({
      player: primaryId,
      match: row.match,
    });
    if (existing) {
      existing.catches += row.catches;
      existing.runOuts += row.runOuts;
      existing.stumpings += row.stumpings;
      await existing.save();
      await FieldingStats.deleteOne({ _id: row._id });
    } else {
      await FieldingStats.updateOne({ _id: row._id }, { $set: { player: primaryId } });
    }
  }
}

async function mergeTournamentSquads(dupId, primaryId) {
  const dupRows = await TournamentSquad.find({ player: dupId });
  for (const row of dupRows) {
    const existing = await TournamentSquad.findOne({
      tournament: row.tournament,
      player: primaryId,
    });
    if (existing) {
      await TournamentSquad.deleteOne({ _id: row._id });
    } else {
      await TournamentSquad.updateOne({ _id: row._id }, { $set: { player: primaryId } });
    }
  }
}

/**
 * Non-destructive migration for existing real match data:
 * 1. Promotes any `isGuest: true` / `locality: null` players into the locality
 *    of the match they played in (or default Kudei locality) so they appear in Players.
 * 2. Merges duplicate players that share the exact same name (case-insensitive)
 *    within the same locality so multi-match stats combine into a single row.
 * Preserves all matches, balls, and innings intact.
 */
async function promoteAndMergeGuestPlayers() {
  try {
    const defaultLoc = await Locality.findOne({ isDefault: true }).select('_id').lean();

    // Step 1: Promote guest / unassigned players to their match's locality
    const guestPlayers = await Player.find({
      $or: [{ isGuest: true }, { locality: null }],
    }).lean();

    for (const gp of guestPlayers) {
      let targetLocality = gp.locality;
      if (!targetLocality) {
        const match =
          (await Match.findOne({ $or: [{ teamAPlayingXI: gp._id }, { teamBPlayingXI: gp._id }] })
            .select('locality')
            .lean()) ||
          (await Ball.findOne({ $or: [{ striker: gp._id }, { nonStriker: gp._id }, { bowler: gp._id }] })
            .populate('match', 'locality')
            .lean()
            .then((b) => b?.match));

        targetLocality = match?.locality || defaultLoc?._id || null;
      }

      const update = { isGuest: false };
      if (targetLocality) update.locality = targetLocality;
      await Player.updateOne({ _id: gp._id }, { $set: update });
    }

    // Step 2: Merge duplicate active players with identical normalized name in the same locality
    const allPlayers = await Player.find({ isActive: true }).sort({ createdAt: 1 }).lean();
    const groups = new Map();

    for (const p of allPlayers) {
      const locKey = p.locality ? String(p.locality) : 'global';
      const nameKey = p.name.trim().toLowerCase();
      const key = `${locKey}::${nameKey}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(p);
    }

    let mergedCount = 0;
    const errors = [];

    for (const list of groups.values()) {
      if (list.length <= 1) continue;

      // Prefer a player linked to kpl-auction, otherwise the oldest created record
      const primary = list.find((p) => !!p.auctionPlayerId) || list[0];
      const duplicates = list.filter((p) => String(p._id) !== String(primary._id));

      for (const dup of duplicates) {
        try {
          const dupId = dup._id;
          const primaryId = primary._id;
          const dupStr = String(dupId);

          await Promise.all([
            Ball.updateMany({ striker: dupId }, { $set: { striker: primaryId } }),
            Ball.updateMany({ nonStriker: dupId }, { $set: { nonStriker: primaryId } }),
            Ball.updateMany({ bowler: dupId }, { $set: { bowler: primaryId } }),
            Ball.updateMany({ 'wicket.playerOut': dupId }, { $set: { 'wicket.playerOut': primaryId } }),
            Ball.updateMany({ 'wicket.fielder': dupId }, { $set: { 'wicket.fielder': primaryId } }),
            BattingStats.updateMany({ bowlerOut: dupId }, { $set: { bowlerOut: primaryId } }),
            BattingStats.updateMany({ fielderOut: dupId }, { $set: { fielderOut: primaryId } }),
            Innings.updateMany({ currentStrikerBatsman: dupId }, { $set: { currentStrikerBatsman: primaryId } }),
            Innings.updateMany({ currentNonStrikerBatsman: dupId }, { $set: { currentNonStrikerBatsman: primaryId } }),
            Innings.updateMany({ currentBowler: dupId }, { $set: { currentBowler: primaryId } }),
            Match.updateMany({ 'result.playerOfTheMatch': dupId }, { $set: { 'result.playerOfTheMatch': primaryId } }),
          ]);

          // Safely update array subdocuments / ObjectId arrays in JS without arrayFilters quirks
          const affectedInnings = await Innings.find({
            $or: [
              { 'fallOfWickets.playerOut': dupId },
              { 'partnerships.batsman1': dupId },
              { 'partnerships.batsman2': dupId },
            ],
          });
          for (const inn of affectedInnings) {
            for (const fow of inn.fallOfWickets || []) {
              if (String(fow.playerOut) === dupStr) fow.playerOut = primaryId;
            }
            for (const p of inn.partnerships || []) {
              if (String(p.batsman1) === dupStr) p.batsman1 = primaryId;
              if (String(p.batsman2) === dupStr) p.batsman2 = primaryId;
            }
            await inn.save();
          }

          const affectedMatches = await Match.find({
            $or: [{ teamAPlayingXI: dupId }, { teamBPlayingXI: dupId }],
          });
          for (const m of affectedMatches) {
            m.teamAPlayingXI = [...new Set((m.teamAPlayingXI || []).map((id) => (String(id) === dupStr ? String(primaryId) : String(id))))];
            m.teamBPlayingXI = [...new Set((m.teamBPlayingXI || []).map((id) => (String(id) === dupStr ? String(primaryId) : String(id))))];
            await m.save();
          }

          const affectedTeams = await Team.find({ players: dupId });
          for (const t of affectedTeams) {
            t.players = [...new Set((t.players || []).map((id) => (String(id) === dupStr ? String(primaryId) : String(id))))];
            await t.save();
          }

          await mergeBattingStats(dupId, primaryId);
          await mergeBowlingStats(dupId, primaryId);
          await mergeFieldingStats(dupId, primaryId);
          await mergeTournamentSquads(dupId, primaryId);

          await Promise.all([CareerStats.deleteMany({ player: dupId }), Player.deleteOne({ _id: dupId })]);
          mergedCount += 1;
        } catch (dupErr) {
          logger.error(`Failed merging duplicate player ${dup.name} (${dup._id}): ${dupErr.message}`);
          errors.push({ name: dup.name, id: String(dup._id), error: dupErr.message });
        }
      }

      await recomputeCareerStatsForPlayer(primary._id);
    }

    if (guestPlayers.length > 0 || mergedCount > 0) {
      logger.info(
        `Player cleanup: promoted ${guestPlayers.length} guest player(s) and merged ${mergedCount} duplicate player(s).`
      );
    }
    return { promoted: guestPlayers.length, merged: mergedCount, errors };
  } catch (err) {
    logger.error(`promoteAndMergeGuestPlayers failed: ${err.message}`);
    return { promoted: 0, merged: 0, error: err.message };
  }
}

module.exports = { promoteAndMergeGuestPlayers };
