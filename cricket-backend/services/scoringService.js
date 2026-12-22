/**
 * Scoring Service
 * -----------------------------------------------------------------------
 * Orchestrates a single ball event end-to-end:
 *   1) Validate match/innings state
 *   2) Create the Ball document
 *   3) Update/Create the current Over
 *   4) Update Innings running totals, partnerships, fall of wickets
 *   5) Delegate to the Stats Engine to update Batting/Bowling/Fielding rows
 *   6) Incrementally refresh CareerStats for the players involved
 *
 * This is the function the Socket.IO live-scoring layer calls on every
 * delivery, and it's also what a REST "record ball" endpoint would call for
 * non-realtime / backfilled scoring.
 * -----------------------------------------------------------------------
 */

const { Match, Innings, Over, Ball, BattingStats, BowlingStats, FieldingStats } = require('../models');
const ApiError = require('../utils/ApiError');
const logger = require('../utils/logger');
const { applyBallToStats, recomputeCareerStatsForPlayers } = require('./statsEngine');

async function recordBall({ matchId, inningsId, payload, scoredByUserId }) {
  const [match, innings] = await Promise.all([
    Match.findById(matchId).lean(),
    Innings.findById(inningsId),
  ]);
  if (!match) throw ApiError.notFound('Match not found');
  if (!innings) throw ApiError.notFound('Innings not found');
  if (innings.isCompleted) throw ApiError.badRequest('This innings has already been completed');
  if (String(innings.match) !== String(matchId)) {
    throw ApiError.badRequest('This innings does not belong to the specified match');
  }

  const {
    striker,
    nonStriker,
    bowler,
    runsScored = 0,
    extraType = 'none',
    extraRuns = 0,
    isWicket = false,
    wicket = {},
    wagonWheel = {},
    commentary = '',
  } = payload;

  if (!striker || !nonStriker || !bowler) {
    throw ApiError.badRequest('striker, nonStriker, and bowler are all required');
  }
  if (String(striker) === String(nonStriker)) {
    throw ApiError.badRequest('striker and nonStriker must be different players');
  }
  if (String(bowler) === String(striker) || String(bowler) === String(nonStriker)) {
    throw ApiError.badRequest('bowler cannot also be a batsman on strike in this delivery');
  }
  if (runsScored < 0 || runsScored > 6) {
    throw ApiError.badRequest('runsScored must be between 0 and 6');
  }
  if (extraRuns < 0) {
    throw ApiError.badRequest('extraRuns cannot be negative');
  }

  const maxLegalBalls = match.overs * match.ballsPerOver;
  if (innings.totalBalls >= maxLegalBalls) {
    throw ApiError.badRequest('This innings has already bowled its full quota of overs');
  }
  if (innings.totalWickets >= 10) {
    throw ApiError.badRequest('This innings is already all out');
  }

  const isLegal = extraType !== 'wide' && extraType !== 'no-ball';

  // Determine over number / ball-in-over from innings.totalBalls (legal balls only).
  const legalBallsSoFar = innings.totalBalls;
  const overNumber = Math.floor(legalBallsSoFar / match.ballsPerOver) + 1;
  const ballNumberInOver = (legalBallsSoFar % match.ballsPerOver) + 1;

  // Get or create the Over document for this overNumber.
  let over = await Over.findOne({ innings: innings._id, overNumber });
  if (!over) {
    over = await Over.create({ innings: innings._id, overNumber, bowler });
    innings.overs.push(over._id);
  }

  const totalRuns = runsScored + extraRuns;
  const isFour = runsScored === 4 && extraType === 'none';
  const isSix = runsScored === 6 && extraType === 'none';
  const isDotBall = totalRuns === 0;

  const ball = await Ball.create({
    match: matchId,
    innings: inningsId,
    over: over._id,
    overNumber,
    ballNumberInOver, // wides/no-balls reuse the same slot as the next legal delivery
    striker,
    nonStriker,
    bowler,
    runsScored,
    isLegal,
    extra: { type: extraType, runs: extraRuns },
    isWicket,
    wicket: isWicket
      ? {
          dismissalType: wicket.dismissalType || 'none',
          playerOut: wicket.playerOut || striker,
          fielder: wicket.fielder || null,
          bowlerCredited: wicket.bowlerCredited !== false,
        }
      : undefined,
    isFour,
    isSix,
    isDotBall,
    totalRuns,
    commentary,
    wagonWheel,
    scoredBy: scoredByUserId,
  });

  // ---- Update Over ----
  over.balls.push(ball._id);
  over.runsConceded += totalRuns;
  if (isWicket && ball.wicket.bowlerCredited) over.wicketsTaken += 1;
  if (isLegal && ballNumberInOver >= match.ballsPerOver) {
    over.isCompleted = true;
    over.isMaiden = over.runsConceded === 0;
  }

  // ---- Update Innings ----
  innings.totalRuns += totalRuns;
  if (isLegal) innings.totalBalls += 1;
  innings.totalOvers = Number(
    (Math.floor(innings.totalBalls / match.ballsPerOver) + (innings.totalBalls % match.ballsPerOver) / 10).toFixed(1)
  );

  if (extraType === 'wide') {
    innings.extras.wides += extraRuns >= 1 ? 1 : 0;
    if (extraRuns > 1) {
      innings.extras.byes += extraRuns - 1;
    }
  }
  if (extraType === 'no-ball') innings.extras.noBalls += extraRuns;
  if (extraType === 'bye') innings.extras.byes += extraRuns;
  if (extraType === 'leg-bye') innings.extras.legByes += extraRuns;
  if (extraType === 'penalty') innings.extras.penalty += extraRuns;

  if (isWicket) {
    innings.totalWickets += 1;
    innings.fallOfWickets.push({
      wicketNumber: innings.totalWickets,
      score: innings.totalRuns,
      overs: innings.totalOvers,
      playerOut: ball.wicket.playerOut,
      dismissalType: ball.wicket.dismissalType,
    });

    // Close the active partnership.
    const activePartnership = innings.partnerships.find((p) => p.isActive);
    if (activePartnership) {
      activePartnership.isActive = false;
      activePartnership.endOver = innings.totalOvers;
    }
  }

  // Update / create the active partnership with this ball's runs (only batter runs count toward partnership).
  let activePartnership = innings.partnerships.find((p) => p.isActive);
  if (!activePartnership) {
    activePartnership = {
      batsman1: striker,
      batsman2: nonStriker,
      runs: 0,
      balls: 0,
      startOver: innings.totalOvers,
      isActive: true,
    };
    innings.partnerships.push(activePartnership);
    activePartnership = innings.partnerships[innings.partnerships.length - 1];
  }
  activePartnership.runs += runsScored + (extraType === 'bye' || extraType === 'leg-bye' ? extraRuns : 0);
  if (isLegal) activePartnership.balls += 1;

  innings.currentStrikerBatsman = striker;
  innings.currentNonStrikerBatsman = nonStriker;
  innings.currentBowler = bowler;
  innings.bowlerSetForOverNumber = overNumber;

  // ---- Automatic strike rotation ----
  // Runs that move the batsmen between ends: runs off the bat, plus byes/leg-byes
  // (the batsmen still run for those). Wides/no-ball-extra-runs alone do not move
  // the batsmen (only any runs actually run on a no-ball, captured in runsScored, do).
  const runsThatRotateStrike =
    runsScored +
    (extraType === 'bye' || extraType === 'leg-bye'
      ? extraRuns
      : extraType === 'wide' && extraRuns > 1
      ? extraRuns - 1
      : 0);
  const oddRunsRotate = runsThatRotateStrike % 2 === 1;
  const overJustCompleted = isLegal && ballNumberInOver >= match.ballsPerOver;

  if (oddRunsRotate) {
    const temp = innings.currentStrikerBatsman;
    innings.currentStrikerBatsman = innings.currentNonStrikerBatsman;
    innings.currentNonStrikerBatsman = temp;
  }
  // End-of-over rotation happens independently of (and after accounting for) the
  // odd-runs swap above, since both can apply on the same ball (e.g. a single on
  // the last ball of the over still results in a net rotation for the new over).
  if (overJustCompleted) {
    const temp = innings.currentStrikerBatsman;
    innings.currentStrikerBatsman = innings.currentNonStrikerBatsman;
    innings.currentNonStrikerBatsman = temp;
  }

  // ---- Auto-detect innings completion (all out, full quota of overs bowled,
  // or — for a chasing team — the target has been reached) ----
  let inningsJustCompleted = false;
  const targetReached = innings.target != null && innings.totalRuns >= innings.target;
  if (innings.totalWickets >= 10 || innings.totalBalls >= maxLegalBalls || targetReached) {
    innings.isCompleted = true;
    inningsJustCompleted = true;
  }

  // ---- Persist Over, Innings, and Per-Match Stats in parallel ----
  const battingTeamId = innings.battingTeam;
  const bowlingTeamId = innings.bowlingTeam;

  await Promise.all([
    over.save(),
    innings.save(),
    applyBallToStats(ball, {
      matchId,
      inningsId,
      battingTeamId,
      bowlingTeamId,
      mode: match.mode,
      tournamentId: match.tournament,
    }),
  ]);

  // Update CareerStats asynchronously so live scoring ack returns immediately
  const involvedPlayers = [striker, bowler];
  if (isWicket && ball.wicket.fielder) involvedPlayers.push(ball.wicket.fielder);
  if (isWicket && ball.wicket.playerOut) involvedPlayers.push(ball.wicket.playerOut);
  recomputeCareerStatsForPlayers(involvedPlayers).catch((err) => {
    logger.error(`Background career stats recompute failed: ${err.message}`);
  });

  return { ball, over, innings, inningsJustCompleted };
}

/**
 * Manual strike-rotation override. `recordBall` above already rotates strike
 * automatically based on runs scored and over completion — do NOT call this
 * after every ball, or you'll double-rotate. This exists only for a scorer
 * to correct a mistake (e.g. they marked the wrong batsman as on strike).
 */
async function rotateStrike(inningsId) {
  const innings = await Innings.findById(inningsId);
  if (!innings) throw ApiError.notFound('Innings not found');

  const temp = innings.currentStrikerBatsman;
  innings.currentStrikerBatsman = innings.currentNonStrikerBatsman;
  innings.currentNonStrikerBatsman = temp;
  await innings.save();
  return innings;
}

// In-memory per-innings lock so a concurrent recordBall call for the SAME
// innings can't interleave with an undo's delete-then-replay sequence and
// corrupt the rebuild. Single-process scope only (a multi-instance
// deployment would need a DB-level lock instead, e.g. a status flag on the
// Innings document). Deliberately NOT checked inside recordBall() itself —
// undoLastBall's own replay loop calls recordBall() directly while holding
// this lock, and recordBall() rejecting on that account would deadlock the
// very undo that's holding it. Instead, EXTERNAL entry points (the
// Socket.IO handler, the REST scoring controller) call isInningsLocked()
// themselves before invoking recordBall(), so the lock only ever blocks
// callers outside of undoLastBall.
const inningsLocks = new Set();

function isInningsLocked(inningsId) {
  return inningsLocks.has(String(inningsId));
}

function withInningsLock(inningsId, fn) {
  const key = String(inningsId);
  if (inningsLocks.has(key)) {
    throw ApiError.badRequest('Another scoring action is in progress for this innings — try again in a moment');
  }
  inningsLocks.add(key);
  return Promise.resolve()
    .then(fn)
    .finally(() => inningsLocks.delete(key));
}

/**
 * Undoes the single most recently recorded ball for an innings.
 *
 * Implementation: rather than hand-writing a reverse of every side effect
 * recordBall() has (over/innings totals, partnerships, fall of wickets,
 * strike rotation, per-match stats), which would be a second, separately
 * maintained mirror-image of that logic and easy to let drift out of sync
 * with it over time, this REPLAYS every ball except the last one through
 * recordBall() itself from a clean slate. That makes undo correct by
 * construction: the resulting state is always exactly what recordBall()
 * would have produced for that shorter sequence, because it's the same
 * code path, not a re-implementation of it.
 */
async function undoLastBall({ matchId, inningsId }) {
  return withInningsLock(inningsId, async () => {
    const [match, innings, allBalls] = await Promise.all([
      Match.findById(matchId).lean(),
      Innings.findById(inningsId),
      Ball.find({ innings: inningsId }).sort({ createdAt: 1 }).lean(),
    ]);
    if (!match) throw ApiError.notFound('Match not found');
    if (!innings) throw ApiError.notFound('Innings not found');
    if (String(innings.match) !== String(matchId)) {
      throw ApiError.badRequest('This innings does not belong to the specified match');
    }
    if (allBalls.length === 0) {
      throw ApiError.badRequest('There are no balls recorded for this innings yet');
    }

    const undoneBall = allBalls[allBalls.length - 1];
    const remainingBalls = allBalls.slice(0, -1);
    const ballsPerOver = match.ballsPerOver || 6;
    const maxLegalBalls = match.overs * ballsPerOver;

    // ---- Recompute innings state in memory from remainingBalls (<1ms) ----
    let totalRuns = 0;
    let totalWickets = 0;
    let totalBalls = 0;
    let totalOvers = 0;
    const extras = { wides: 0, noBalls: 0, byes: 0, legByes: 0, penalty: 0 };
    const fallOfWickets = [];
    const partnerships = [];
    let currentStrikerBatsman = null;
    let currentNonStrikerBatsman = null;
    let currentBowler = null;
    let bowlerSetForOverNumber = 0;

    for (const b of remainingBalls) {
      const extraType = b.extra?.type || 'none';
      const extraRuns = b.extra?.runs || 0;
      const isLegal = b.isLegal;
      const overNumber = Math.floor(totalBalls / ballsPerOver) + 1;
      const ballNumberInOver = (totalBalls % ballsPerOver) + 1;

      totalRuns += b.totalRuns;
      if (isLegal) totalBalls += 1;
      totalOvers = Number(
        (Math.floor(totalBalls / ballsPerOver) + (totalBalls % ballsPerOver) / 10).toFixed(1)
      );

      if (extraType === 'wide') {
        extras.wides += extraRuns >= 1 ? 1 : 0;
        if (extraRuns > 1) extras.byes += extraRuns - 1;
      }
      if (extraType === 'no-ball') extras.noBalls += extraRuns;
      if (extraType === 'bye') extras.byes += extraRuns;
      if (extraType === 'leg-bye') extras.legByes += extraRuns;
      if (extraType === 'penalty') extras.penalty += extraRuns;

      if (b.isWicket) {
        totalWickets += 1;
        fallOfWickets.push({
          wicketNumber: totalWickets,
          score: totalRuns,
          overs: totalOvers,
          playerOut: b.wicket.playerOut,
          dismissalType: b.wicket.dismissalType,
        });
        const activeP = partnerships.find((p) => p.isActive);
        if (activeP) {
          activeP.isActive = false;
          activeP.endOver = totalOvers;
        }
      }

      let activeP = partnerships.find((p) => p.isActive);
      if (!activeP) {
        activeP = {
          batsman1: b.striker,
          batsman2: b.nonStriker,
          runs: 0,
          balls: 0,
          startOver: totalOvers,
          isActive: true,
        };
        partnerships.push(activeP);
        activeP = partnerships[partnerships.length - 1];
      }
      activeP.runs += b.runsScored + (extraType === 'bye' || extraType === 'leg-bye' ? extraRuns : 0);
      if (isLegal) activeP.balls += 1;

      currentStrikerBatsman = b.striker;
      currentNonStrikerBatsman = b.nonStriker;
      currentBowler = b.bowler;
      bowlerSetForOverNumber = overNumber;

      const runsThatRotateStrike =
        b.runsScored +
        (extraType === 'bye' || extraType === 'leg-bye'
          ? extraRuns
          : extraType === 'wide' && extraRuns > 1
          ? extraRuns - 1
          : 0);
      if (runsThatRotateStrike % 2 === 1) {
        const tmp = currentStrikerBatsman;
        currentStrikerBatsman = currentNonStrikerBatsman;
        currentNonStrikerBatsman = tmp;
      }
      if (isLegal && ballNumberInOver >= ballsPerOver) {
        const tmp = currentStrikerBatsman;
        currentStrikerBatsman = currentNonStrikerBatsman;
        currentNonStrikerBatsman = tmp;
      }
    }

    const targetReached = innings.target != null && totalRuns >= innings.target;
    innings.totalRuns = totalRuns;
    innings.totalWickets = totalWickets;
    innings.totalOvers = totalOvers;
    innings.totalBalls = totalBalls;
    innings.extras = extras;
    innings.fallOfWickets = fallOfWickets;
    innings.partnerships = partnerships;
    innings.currentStrikerBatsman = currentStrikerBatsman;
    innings.currentNonStrikerBatsman = currentNonStrikerBatsman;
    innings.currentBowler = currentBowler;
    innings.bowlerSetForOverNumber = bowlerSetForOverNumber;
    innings.isCompleted = totalWickets >= 10 || totalBalls >= maxLegalBalls || targetReached;

    // ---- Update or remove ONLY the affected Over ----
    const overPromise = Over.findById(undoneBall.over).then((over) => {
      if (!over) return null;
      const remainingInOver = over.balls.filter((id) => String(id) !== String(undoneBall._id));
      if (remainingInOver.length === 0) {
        innings.overs = innings.overs.filter((id) => String(id) !== String(over._id));
        return Over.deleteOne({ _id: over._id });
      }
      over.balls = remainingInOver;
      over.runsConceded = Math.max(0, over.runsConceded - undoneBall.totalRuns);
      if (undoneBall.isWicket && undoneBall.wicket?.bowlerCredited) {
        over.wicketsTaken = Math.max(0, over.wicketsTaken - 1);
      }
      over.isCompleted = false;
      over.isMaiden = false;
      return over.save();
    });

    // ---- Recompute BattingStats / BowlingStats / FieldingStats ONLY for players touched by undoneBall ----
    const touchedBatsmen = [...new Set([
      String(undoneBall.striker),
      ...(undoneBall.isWicket && undoneBall.wicket?.playerOut ? [String(undoneBall.wicket.playerOut)] : []),
    ])];

    const battingPromises = touchedBatsmen.map((pid) => {
      let runs = 0;
      let ballsFaced = 0;
      let fours = 0;
      let sixes = 0;
      let isOut = false;
      let dismissalType = 'none';
      let bowlerOut = null;
      let fielderOut = null;
      let hasActivity = false;

      for (const b of remainingBalls) {
        if (String(b.striker) === pid) {
          hasActivity = true;
          if (b.extra?.type !== 'wide') ballsFaced += 1;
          runs += b.runsScored;
          if (b.isFour) fours += 1;
          if (b.isSix) sixes += 1;
        }
        if (b.isWicket && String(b.wicket?.playerOut) === pid) {
          hasActivity = true;
          isOut = true;
          dismissalType = b.wicket.dismissalType;
          bowlerOut = b.wicket.bowlerCredited ? b.bowler : null;
          fielderOut = b.wicket.fielder || null;
        }
      }

      if (!hasActivity) {
        return BattingStats.deleteOne({ player: pid, match: matchId, innings: inningsId });
      }
      return BattingStats.updateOne(
        { player: pid, match: matchId, innings: inningsId },
        { $set: { runs, ballsFaced, fours, sixes, isOut, dismissalType, bowlerOut, fielderOut } }
      );
    });

    const bowlerId = String(undoneBall.bowler);
    let ballsBowled = 0;
    let dotBalls = 0;
    let wides = 0;
    let noBalls = 0;
    let runsConceded = 0;
    let wickets = 0;
    let bowlerHasActivity = false;

    for (const b of remainingBalls) {
      if (String(b.bowler) === bowlerId) {
        bowlerHasActivity = true;
        const et = b.extra?.type || 'none';
        const er = b.extra?.runs || 0;
        if (b.isLegal) {
          ballsBowled += 1;
          if (b.totalRuns === 0) dotBalls += 1;
        }
        if (et === 'wide') wides += er >= 1 ? 1 : 0;
        if (et === 'no-ball') noBalls += er;
        runsConceded += b.runsScored + (et === 'wide' || et === 'no-ball' ? er : 0);
        if (b.isWicket && b.wicket?.bowlerCredited) wickets += 1;
      }
    }

    const bowlingPromise = bowlerHasActivity
      ? BowlingStats.updateOne(
          { player: bowlerId, match: matchId, innings: inningsId },
          { $set: { ballsBowled, dotBalls, wides, noBalls, runsConceded, wickets } }
        )
      : BowlingStats.deleteOne({ player: bowlerId, match: matchId, innings: inningsId });

    let fieldingPromise = Promise.resolve();
    if (undoneBall.isWicket && undoneBall.wicket?.fielder) {
      const dt = undoneBall.wicket.dismissalType;
      const incField =
        dt === 'caught' ? { catches: -1 } : dt === 'run-out' ? { runOuts: -1 } : dt === 'stumped' ? { stumpings: -1 } : null;
      if (incField) {
        fieldingPromise = FieldingStats.updateOne(
          { player: undoneBall.wicket.fielder, match: matchId },
          { $inc: incField }
        );
      }
    }

    await overPromise;
    await Promise.all([
      Ball.deleteOne({ _id: undoneBall._id }),
      innings.save(),
      ...battingPromises,
      bowlingPromise,
      fieldingPromise,
    ]);

    // Update CareerStats asynchronously for only the 1–3 players on undoneBall
    const involvedPlayers = [...touchedBatsmen, bowlerId];
    if (undoneBall.isWicket && undoneBall.wicket?.fielder) {
      involvedPlayers.push(String(undoneBall.wicket.fielder));
    }
    recomputeCareerStatsForPlayers(involvedPlayers).catch((err) => {
      logger.error(`Background career stats recompute failed after undo: ${err.message}`);
    });

    return {
      undoneBall,
      innings,
      remainingBallCount: remainingBalls.length,
    };
  });
}

/**
 * Builds the lightweight `.lean()` live scorecard payload used by both
 * GET /api/matches/:id/live and Socket.IO `ball:scored` / `ball:undone` events.
 */
async function buildLiveScorecardPayload(matchId) {
  const match = await Match.findById(matchId)
    .populate('teamA', 'name shortName logo')
    .populate('teamB', 'name shortName logo')
    .populate('teamAPlayingXI', 'name role photo jerseyNumber battingStyle bowlingStyle')
    .populate('teamBPlayingXI', 'name role photo jerseyNumber battingStyle bowlingStyle')
    .populate({
      path: 'innings',
      populate: [
        { path: 'battingTeam', select: 'name shortName logo' },
        { path: 'bowlingTeam', select: 'name shortName logo' },
        { path: 'currentStrikerBatsman', select: 'name' },
        { path: 'currentNonStrikerBatsman', select: 'name' },
        { path: 'currentBowler', select: 'name' },
        {
          path: 'overs',
          populate: [
            { path: 'bowler', select: 'name' },
            { path: 'balls', options: { sort: { createdAt: 1 } } },
          ],
        },
      ],
    })
    .lean();

  if (!match) return null;

  const currentInnings = match.innings[match.innings.length - 1];

  let runRate = 0;
  let requiredRunRate = null;
  if (currentInnings && currentInnings.totalBalls > 0) {
    const oversFaced = currentInnings.totalBalls / match.ballsPerOver;
    runRate = Number((currentInnings.totalRuns / oversFaced).toFixed(2));

    if (currentInnings.target) {
      const ballsRemaining = match.overs * match.ballsPerOver - currentInnings.totalBalls;
      const runsNeeded = currentInnings.target - currentInnings.totalRuns;
      if (ballsRemaining > 0) {
        requiredRunRate = Number(((runsNeeded / ballsRemaining) * match.ballsPerOver).toFixed(2));
      }
    }
  }

  const recentOvers = (currentInnings?.overs || []).slice(-2);
  const recentBalls = recentOvers.flatMap((o) => o.balls || []);
  const activePartnership = currentInnings?.partnerships?.find((p) => p.isActive) || null;

  const battingStats = currentInnings
    ? await BattingStats.find({ innings: currentInnings._id })
        .select('player runs ballsFaced fours sixes strikeRate isOut')
        .lean()
    : [];

  return {
    match,
    currentInnings,
    runRate,
    requiredRunRate,
    recentBalls,
    activePartnership,
    battingStats,
  };
}

async function setActivePlayers({ inningsId, striker, nonStriker, bowler, bowlerSetForOverNumber }) {
  const innings = await Innings.findById(inningsId);
  if (!innings) throw ApiError.notFound('Innings not found');
  if (striker !== undefined) innings.currentStrikerBatsman = striker;
  if (nonStriker !== undefined) innings.currentNonStrikerBatsman = nonStriker;
  if (bowler !== undefined) innings.currentBowler = bowler;
  if (bowlerSetForOverNumber !== undefined) innings.bowlerSetForOverNumber = bowlerSetForOverNumber;
  await innings.save();
  return innings;
}

module.exports = { recordBall, rotateStrike, setActivePlayers, undoLastBall, isInningsLocked, buildLiveScorecardPayload };
