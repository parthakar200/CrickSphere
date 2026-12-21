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
} = require('../models');
const { recomputeCareerStatsForPlayer } = require('../services/statsEngine');
const logger = require('../utils/logger');

/**
 * Non-destructive migration for existing real match data:
 * 1. Promotes any `isGuest: true` / `locality: null` players into the locality
 *    of the match they played in so they appear in the Players section.
 * 2. Merges duplicate players that share the exact same name (case-insensitive)
 *    within the same locality so multi-match stats combine into a single row.
 * Preserves all matches, balls, and innings intact.
 */
async function promoteAndMergeGuestPlayers() {
  try {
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

        if (match?.locality) {
          targetLocality = match.locality;
        }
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

    for (const list of groups.values()) {
      if (list.length <= 1) continue;

      // Prefer a player linked to kpl-auction, otherwise the oldest created record
      const primary = list.find((p) => !!p.auctionPlayerId) || list[0];
      const duplicates = list.filter((p) => String(p._id) !== String(primary._id));

      for (const dup of duplicates) {
        const dupId = dup._id;
        const primaryId = primary._id;

        await Promise.all([
          Ball.updateMany({ striker: dupId }, { $set: { striker: primaryId } }),
          Ball.updateMany({ nonStriker: dupId }, { $set: { nonStriker: primaryId } }),
          Ball.updateMany({ bowler: dupId }, { $set: { bowler: primaryId } }),
          Ball.updateMany({ 'wicket.playerOut': dupId }, { $set: { 'wicket.playerOut': primaryId } }),
          Ball.updateMany({ 'wicket.fielder': dupId }, { $set: { 'wicket.fielder': primaryId } }),
          BattingStats.updateMany({ player: dupId }, { $set: { player: primaryId } }),
          BattingStats.updateMany({ bowlerOut: dupId }, { $set: { bowlerOut: primaryId } }),
          BattingStats.updateMany({ fielderOut: dupId }, { $set: { fielderOut: primaryId } }),
          BowlingStats.updateMany({ player: dupId }, { $set: { player: primaryId } }),
          FieldingStats.updateMany({ player: dupId }, { $set: { player: primaryId } }),
          Innings.updateMany({ currentStrikerBatsman: dupId }, { $set: { currentStrikerBatsman: primaryId } }),
          Innings.updateMany({ currentNonStrikerBatsman: dupId }, { $set: { currentNonStrikerBatsman: primaryId } }),
          Innings.updateMany({ currentBowler: dupId }, { $set: { currentBowler: primaryId } }),
          Innings.updateMany({ 'fallOfWickets.playerOut': dupId }, { $set: { 'fallOfWickets.$[el].playerOut': primaryId } }, { arrayFilters: [{ 'el.playerOut': dupId }] }),
          Innings.updateMany({ 'partnerships.batsman1': dupId }, { $set: { 'partnerships.$[el].batsman1': primaryId } }, { arrayFilters: [{ 'el.batsman1': dupId }] }),
          Innings.updateMany({ 'partnerships.batsman2': dupId }, { $set: { 'partnerships.$[el].batsman2': primaryId } }, { arrayFilters: [{ 'el.batsman2': dupId }] }),
          Match.updateMany({ teamAPlayingXI: dupId }, { $set: { 'teamAPlayingXI.$[el]': primaryId } }, { arrayFilters: [{ el: dupId }] }),
          Match.updateMany({ teamBPlayingXI: dupId }, { $set: { 'teamBPlayingXI.$[el]': primaryId } }, { arrayFilters: [{ el: dupId }] }),
          Match.updateMany({ 'result.playerOfTheMatch': dupId }, { $set: { 'result.playerOfTheMatch': primaryId } }),
          Team.updateMany({ players: dupId }, { $set: { 'players.$[el]': primaryId } }, { arrayFilters: [{ el: dupId }] }),
          TournamentSquad.updateMany({ player: dupId }, { $set: { player: primaryId } }),
        ]);

        await Promise.all([CareerStats.deleteMany({ player: dupId }), Player.deleteOne({ _id: dupId })]);
        mergedCount += 1;
      }

      await recomputeCareerStatsForPlayer(primary._id);
    }

    if (guestPlayers.length > 0 || mergedCount > 0) {
      logger.info(
        `Player cleanup: promoted ${guestPlayers.length} guest player(s) and merged ${mergedCount} duplicate player(s).`
      );
    }
  } catch (err) {
    logger.error(`promoteAndMergeGuestPlayers failed: ${err.message}`);
  }
}

module.exports = { promoteAndMergeGuestPlayers };
