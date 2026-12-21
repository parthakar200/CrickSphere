
const { body, param } = require('express-validator');
const { MATCH_TYPES, MATCH_MODES } = require('../models/Match');

const createMatchValidator = [
  body('name').trim().notEmpty().withMessage('Match name is required').isLength({ max: 150 }),
  body('mode').isIn(MATCH_MODES).withMessage(`mode must be one of: ${MATCH_MODES.join(', ')}`),
  body('teamA').isMongoId().withMessage('teamA must be a valid team ID'),
  body('teamB').isMongoId().withMessage('teamB must be a valid team ID'),
  body('overs').isInt({ min: 1 }).withMessage('overs must be a positive integer'),
  body('matchType').optional().isIn(MATCH_TYPES),
  body('tournament')
    .if(body('mode').equals('tournament'))
    .isMongoId()
    .withMessage('tournament is required when mode is "tournament"'),
  body('venue').optional().isString(),
  body('scheduledAt').optional().isISO8601(),
];

const tossValidator = [
  param('id').isMongoId(),
  body('winner').isMongoId().withMessage('winner must be a valid team ID'),
  body('decision').isIn(['bat', 'bowl']).withMessage('decision must be "bat" or "bowl"'),
];

const playingXIValidator = [
  param('id').isMongoId(),
  body('teamAPlayingXI').isArray().withMessage('teamAPlayingXI must be an array'),
  body('teamAPlayingXI.*').isMongoId().withMessage('teamAPlayingXI must contain valid player IDs'),
  body('teamBPlayingXI').isArray().withMessage('teamBPlayingXI must be an array'),
  body('teamBPlayingXI.*').isMongoId().withMessage('teamBPlayingXI must contain valid player IDs'),
];

const addGuestPlayerValidator = [
  param('id').isMongoId(),
  body('name').trim().notEmpty().withMessage('Player name is required').isLength({ max: 100 }),
  body('teamId').isMongoId().withMessage('teamId must be a valid team ID'),
  body('role').optional().isIn(['batsman', 'bowler', 'all-rounder', 'wicket-keeper']),
];

const idParamValidator = [param('id').isMongoId().withMessage('Invalid ID')];

const updateOversValidator = [
  ...idParamValidator,
  body('overs').isInt({ min: 1 }).withMessage('overs must be a positive integer'),
];

module.exports = {
  createMatchValidator,
  tossValidator,
  playingXIValidator,
  addGuestPlayerValidator,
  updateOversValidator,
  idParamValidator,
};