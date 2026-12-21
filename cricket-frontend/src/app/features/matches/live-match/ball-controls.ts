import { Component, computed, input, output, signal } from '@angular/core';
import { DismissalType, ExtraType, RecordBallPayload } from '../../../core/models/live-match.model';
import { TeamRosterPlayer } from '../../../core/models';

const DISMISSAL_TYPES: DismissalType[] = [
  'bowled',
  'caught',
  'lbw',
  'run-out',
  'stumped',
  'hit-wicket',
  'retired-out',
  'obstructing-field',
  'timed-out',
  'handled-ball',
];

// Dismissals never credited to the bowler.
const NON_BOWLER_DISMISSALS: DismissalType[] = [
  'run-out',
  'retired-out',
  'obstructing-field',
  'timed-out',
  'handled-ball',
];
// Dismissals where recording a fielder is relevant.
const FIELDER_DISMISSALS: DismissalType[] = ['caught', 'run-out', 'stumped'];

/**
 * Run/extra semantics (matches services/scoringService.js + statsEngine.js
 * on the backend exactly — see the comment trail there):
 *
 *  - extraType 'none':            runsScored = bat runs (0-6), extraRuns = 0
 *  - extraType 'bye'/'leg-bye':   runsScored = 0, extraRuns = byes run (batsman never credited)
 *  - extraType 'wide':            runsScored = 0, extraRuns = wide runs (batsman never credited)
 *  - extraType 'no-ball':         runsScored = bat runs (0-6, CAN be a four/six),
 *                                  extraRuns = the no-ball penalty (defaults to 1, the
 *                                  near-universal case, but is editable for an
 *                                  unusual multi-run penalty rule)
 *
 * No-ball is the one case needing TWO separate numbers, since the backend's
 * runsConceded calc (`runsScored + extra.runs` for wide/no-ball) only works
 * out correctly if the actual bat-runs and the penalty are kept distinct.
 */
export type BallSubmitPayload = RecordBallPayload & { fielderName?: string };

@Component({
  selector: 'app-ball-controls',
  imports: [],
  templateUrl: './ball-controls.html',
  styleUrl: './ball-controls.scss',
})
export class BallControls {
  striker = input.required<{ _id: string; name: string }>();
  nonStriker = input.required<{ _id: string; name: string }>();
  bowler = input.required<{ _id: string; name: string }>();
  battingRoster = input.required<TeamRosterPlayer[]>();
  bowlingRoster = input.required<TeamRosterPlayer[]>();
  villagePlayers = input<TeamRosterPlayer[]>([]);
  submitting = input(false);
  swapping = input(false);

  ballSubmit = output<BallSubmitPayload>();
  swapStrike = output<void>();

  selectedExtra = signal<ExtraType>('none');
  batRuns = signal<number | null>(null); // used for 'none' and 'no-ball'
  extraRunsValue = signal(1); // used for 'bye' / 'leg-bye' / 'wide' (total) and 'no-ball' (penalty only)
  isWicket = signal(false);
  dismissalType = signal<DismissalType>('bowled');
  playerOutIsNonStriker = signal(false); // for run-out style dismissals at the non-striker's end
  fielderId = signal<string>('');
  fielderQuery = signal<string>('');
  fielderDropdownOpen = signal(false);

  private fielderPool = computed(() => {
    const roster = this.bowlingRoster();
    const seen = new Set(roster.map((p) => p._id));
    return [...roster, ...this.villagePlayers().filter((p) => !seen.has(p._id))];
  });

  fielderSuggestions = computed(() => {
    const q = this.fielderQuery().trim().toLowerCase();
    const matchRoster = this.bowlingRoster();
    if (!q) {
      // Only show players playing in this match by default
      return matchRoster;
    }
    const matchHits = matchRoster.filter((p) => p.name.toLowerCase().includes(q));
    if (q.length < 2) return matchHits.slice(0, 8);
    const seen = new Set(matchRoster.map((p) => p._id));
    const villageHits = this.villagePlayers().filter((p) => !seen.has(p._id) && p.name.toLowerCase().includes(q));
    return [...matchHits, ...villageHits].slice(0, 8);
  });

  dismissalTypes = DISMISSAL_TYPES;
  extraOptions: ExtraType[] = ['wide', 'no-ball', 'bye', 'leg-bye'];
  needsFielder = computed(() => FIELDER_DISMISSALS.includes(this.dismissalType()));
  isRunOutStyle = computed(() => this.dismissalType() === 'run-out');
  isNoBall = computed(() => this.selectedExtra() === 'no-ball');
  needsByeStyleRuns = computed(() => ['bye', 'leg-bye', 'wide'].includes(this.selectedExtra()));

  canSubmit = computed(() => {
    if (this.isWicket() && this.needsFielder() && !this.fielderId() && !this.fielderQuery().trim()) return false;
    const hasRunsEntered =
      this.selectedExtra() === 'none'
        ? this.batRuns() !== null
        : this.isNoBall()
        ? this.batRuns() !== null
        : true; // bye/leg-bye/wide always have a default extraRunsValue
    return hasRunsEntered || this.isWicket();
  });

  setExtra(extra: ExtraType): void {
    this.selectedExtra.set(extra === this.selectedExtra() ? 'none' : extra);
    if (extra === 'no-ball') this.extraRunsValue.set(1); // reset penalty to the common default
  }

  setBatRuns(runs: number): void {
    this.batRuns.set(runs);
  }

  onFielderInput(value: string): void {
    this.fielderQuery.set(value);
    const clean = value.trim().toLowerCase();
    const match = this.fielderPool().find((p) => p.name.trim().toLowerCase() === clean);
    this.fielderId.set(match ? match._id : '');
  }

  pickFielder(player: TeamRosterPlayer): void {
    this.fielderQuery.set(player.name);
    this.fielderId.set(player._id);
    this.fielderDropdownOpen.set(false);
  }

  toggleWicket(): void {
    this.isWicket.update((v) => !v);
    if (!this.isWicket()) {
      this.playerOutIsNonStriker.set(false);
      this.fielderId.set('');
      this.fielderQuery.set('');
      this.fielderDropdownOpen.set(false);
    }
  }

  submit(): void {
    if (!this.canSubmit()) return;

    const extraType = this.selectedExtra();
    const runsScored = extraType === 'none' || extraType === 'no-ball' ? this.batRuns() ?? 0 : 0;
    const extraRuns = this.needsByeStyleRuns() || this.isNoBall() ? this.extraRunsValue() : 0;

    const payload: BallSubmitPayload = {
      striker: this.striker()._id,
      nonStriker: this.nonStriker()._id,
      bowler: this.bowler()._id,
      runsScored,
      extraType,
      extraRuns,
      isWicket: this.isWicket(),
    };

    if (this.isWicket()) {
      const cleanFielderName = this.fielderQuery().trim();
      payload.wicket = {
        dismissalType: this.dismissalType(),
        playerOut: this.isRunOutStyle() && this.playerOutIsNonStriker() ? this.nonStriker()._id : this.striker()._id,
        fielder: this.needsFielder() ? this.fielderId() || undefined : undefined,
        bowlerCredited: !NON_BOWLER_DISMISSALS.includes(this.dismissalType()),
      };
      if (this.needsFielder() && !this.fielderId() && cleanFielderName) {
        payload.fielderName = cleanFielderName;
      }
    }

    this.ballSubmit.emit(payload);
    this.resetForNextBall();
  }

  private resetForNextBall(): void {
    this.selectedExtra.set('none');
    this.batRuns.set(null);
    this.extraRunsValue.set(1);
    this.isWicket.set(false);
    this.dismissalType.set('bowled');
    this.playerOutIsNonStriker.set(false);
    this.fielderId.set('');
    this.fielderQuery.set('');
    this.fielderDropdownOpen.set(false);
  }
}
