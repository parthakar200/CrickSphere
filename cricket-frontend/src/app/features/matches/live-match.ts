

import { Component, ElementRef, OnDestroy, computed, effect, inject, signal, viewChild } from '@angular/core';
import { DatePipe, Location } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { catchError, finalize, firstValueFrom, map, of, switchMap } from 'rxjs';
import { MatchService } from '../../core/services/match.service';
import { PlayerService } from '../../core/services/player.service';
import { SocketService } from '../../core/services/socket.service';
import { AuthService } from '../../core/services/auth.service';
import { NotificationService } from '../../core/services/notification.service';
import { Team, TeamRosterPlayer, Innings  } from '../../core/models';
import { Ball, LiveScorecardData, RecordBallPayload } from '../../core/models/live-match.model';
import { TossForm } from './live-match/toss-form';
import { OpeningPlayersForm, PlayerSelection } from './live-match/opening-players-form';
import { NextBowlerForm } from './live-match/next-bowler-form';
import { BallControls, BallSubmitPayload } from './live-match/ball-controls';
import { ScorecardDisplay } from './live-match/scorecard-display';
import { NextBatterForm } from './live-match/next-batsman-form';
import { PlayingXIForm } from './live-match/playing-xi-form';

@Component({
  selector: 'app-live-match',
  imports: [RouterLink, DatePipe, TossForm, OpeningPlayersForm, NextBowlerForm, BallControls, ScorecardDisplay, NextBatterForm, PlayingXIForm],
  templateUrl: './live-match.html',
  styleUrl: './live-match.scss',
})
export class LiveMatch implements OnDestroy {
  private location = inject(Location);
  private router = inject(Router);
  private matchService = inject(MatchService);
  private playerService = inject(PlayerService);
  private socket = inject(SocketService);
  private auth = inject(AuthService);
  private notifications = inject(NotificationService);
  private route = inject(ActivatedRoute);

  private matchId = this.route.snapshot.paramMap.get('id')!;

  goBack(): void {
    if (window.history.length > 1) {
      this.location.back();
    } else {
      this.router.navigate(['/matches/live']);
    }
  }

  canScore = this.auth.isScorer;

  private refreshTrigger = signal(0);
  private socketScorecard = signal<LiveScorecardData | null>(null);
  private liveData = toSignal(
    toObservable(this.refreshTrigger).pipe(
      switchMap(() => this.matchService.getLiveScorecard(this.matchId)),
      catchError(() => of(null))
    ),
    { initialValue: null }
  );
  data = computed<LiveScorecardData | null>(() => this.socketScorecard() ?? this.liveData());

  match = computed(() => this.data()?.match ?? null);
  innings = computed(() => this.data()?.currentInnings ?? null);

  teamA = computed<Team | null>(() => {
    const t = this.match()?.teamA;
    return t && typeof t !== 'string' ? t : null;
  });
  teamB = computed<Team | null>(() => {
    const t = this.match()?.teamB;
    return t && typeof t !== 'string' ? t : null;
  });

  tossSubmitting = signal(false);
  openingSubmitting = signal(false);
  ballSubmitting = signal(false);
  swapSubmitting = signal(false);
  endingInnings = signal(false);
  startingNextInnings = signal(false);

  // Retired hurt (batsman / bowler) inline replacement state
  retireMode = signal<'none' | 'batsman' | 'bowler'>('none');
  retireSlot = signal<'striker' | 'nonStriker'>('striker');
  retireInputName = signal('');
  retireDropdownOpen = signal(false);
  retireSubmitting = signal(false);

  villagePlayers = toSignal(
    this.playerService.list({ limit: 200 }).pipe(
      map((res) => (res.data ?? []) as unknown as TeamRosterPlayer[]),
      catchError(() => of([] as TeamRosterPlayer[]))
    ),
    { initialValue: [] as TeamRosterPlayer[] }
  );

  private filterMatchAndVillagePlayers(
    roster: TeamRosterPlayer[],
    isExcluded: (p: TeamRosterPlayer) => boolean
  ): TeamRosterPlayer[] {
    const q = this.retireInputName().trim().toLowerCase();
    const matchPlayers = roster.filter(
      (p) => !isExcluded(p) && (!q || p.name.toLowerCase().includes(q))
    );
    if (q.length < 2) {
      return matchPlayers;
    }
    const seen = new Set(matchPlayers.map((p) => p._id));
    const villageMatches = this.villagePlayers()
      .filter((p) => !isExcluded(p) && !seen.has(p._id) && p.name.toLowerCase().includes(q))
      .slice(0, 8);
    return [...matchPlayers, ...villageMatches];
  }

  availableRetireBatsmen = computed(() => {
    const excluded = new Set(this.excludedBatsmanIds());
    if (this.currentStriker()?._id) excluded.add(this.currentStriker()!._id);
    if (this.currentNonStriker()?._id) excluded.add(this.currentNonStriker()!._id);
    return this.filterMatchAndVillagePlayers(this.battingTeamRoster(), (p) => excluded.has(p._id));
  });

  availableRetireBowlers = computed(() => {
    const currentId = this.currentBowler()?._id;
    return this.filterMatchAndVillagePlayers(this.bowlingTeamRoster(), (p) => p._id === currentId);
  });

  pickRetirePlayer(player: TeamRosterPlayer): void {
    this.retireInputName.set(player.name);
    this.retireDropdownOpen.set(false);
  }

  needsOpeningPlayers = computed(() => {
    const inn = this.innings();
    const hasBackendOpeners = !!inn?.currentStrikerBatsman && !!inn?.currentNonStrikerBatsman;
    return !!inn && !hasBackendOpeners && !this.manualOpeners();
  });


  /**
   * True until both sides' Playing XI have been set — blocks the toss the
   * same way the backend's setToss() now does (see matchController.js).
   * Only relevant pre-toss; once the match has moved past 'scheduled'/
   * 'toss', the backend guarantees both arrays are already non-empty, so
   * this can't flip back to true later.
   */
  needsPlayingXI = computed(() => {
    const m = this.match();
    if (!m || m.mode === 'single') return false;
    if (m.status !== 'scheduled' && m.status !== 'toss') return false;
    if (m.playingXIConfirmed) return false;
    return (m.teamAPlayingXI?.length ?? 0) === 0 || (m.teamBPlayingXI?.length ?? 0) === 0;
  });

  playingXISubmitting = signal(false);

  confirmPlayingXI(payload: { teamAPlayingXI: string[]; teamBPlayingXI: string[] }): void {
    this.playingXISubmitting.set(true);
    this.matchService
      .setPlayingXI(this.matchId, payload.teamAPlayingXI, payload.teamBPlayingXI)
      .pipe(finalize(() => this.playingXISubmitting.set(false)))
      .subscribe({
        next: () => {
          this.notifications.success('Playing XI set — ready for the toss');
          this.refresh();
        },
        error: () => undefined,
      });
  }

  private manualOpeners = signal<{ striker: string; nonStriker: string; bowler: string } | null>(null);

  currentOverNumber = computed(() => {
    const inn = this.innings();
    const match = this.match();
    if (!inn || !match) return 1;
    return Math.floor(inn.totalBalls / match.ballsPerOver) + 1;
  });

  previousOverBowlerId = computed(() => {
    const inn = this.innings();
    if (!inn) return null;
    const overs = inn.overs;
    if (!Array.isArray(overs) || overs.length === 0) return null;
    const lastOver = overs[overs.length - 1];
    if (typeof lastOver === 'string') return null;
    return typeof lastOver.bowler === 'string' ? lastOver.bowler : null;
  });

  private manualNextBowler = signal<{ bowlerId: string; forOverNumber: number } | null>(null);

  needsNextBowler = computed(() => {
    const inn = this.innings();
    const match = this.match();
    if (!inn || !match || inn.totalBalls === 0) return false;
    const overJustCompleted = inn.totalBalls % match.ballsPerOver === 0;
    if (!overJustCompleted) return false;
    if (inn.bowlerSetForOverNumber === this.currentOverNumber()) return false;

    const manual = this.manualNextBowler();
    if (manual && manual.forOverNumber === this.currentOverNumber()) return false;
    return true;
  });

  guestPlayerSubmitting = signal(false);
  private guestPlayersMap = signal<Record<string, TeamRosterPlayer>>({});

  private async resolveOrCreatePlayer(
    selection: PlayerSelection,
    teamId: string,
    role: 'batsman' | 'bowler'
  ): Promise<string> {
    if (selection.id) return selection.id;
    const name = selection.manualName?.trim();
    if (!name) throw new Error('Player name is required');
    const res = await firstValueFrom(this.matchService.addGuestPlayer(this.matchId, { name, teamId, role }));
    const player = res.data;
    this.guestPlayersMap.update((map) => ({ ...map, [player._id]: player }));
    return player._id;
  }

  async confirmNextBowler(selection: PlayerSelection): Promise<void> {
    const inn = this.innings();
    if (!inn) return;
    const bowlingTeamId = typeof inn.bowlingTeam === 'string' ? inn.bowlingTeam : (inn.bowlingTeam as Team)._id;
    const overNum = this.currentOverNumber();
    this.guestPlayerSubmitting.set(true);
    try {
      const bowlerId = await this.resolveOrCreatePlayer(selection, bowlingTeamId, 'bowler');
      this.manualNextBowler.set({ bowlerId, forOverNumber: overNum });
      this.persistPendingSelections();
      void this.emitScoringEvent('innings:setPlayers', {
        matchId: this.matchId,
        inningsId: inn._id,
        bowler: bowlerId,
        bowlerSetForOverNumber: overNum,
      });
    } catch {
      this.notifications.error('Failed to add guest bowler');
    } finally {
      this.guestPlayerSubmitting.set(false);
    }
  }

  /**
   * Most recently recorded ball. matchController.js#getLiveScorecard slices
   * `recentBalls` oldest-first, so the LAST element is the latest ball.
   */
  private lastBall = computed<Ball | null>(() => {
    const balls = this.data()?.recentBalls ?? [];
    return balls.length ? balls[balls.length - 1] : null;
  });

  /**
   * scoringService.js#recordBall unconditionally does
   * `innings.currentStrikerBatsman = striker` / `currentNonStrikerBatsman = nonStriker`
   * on EVERY ball, wicket or not — so right after a dismissal those fields
   * still point at the batsman who just got out; they never go null. The
   * only place a wicket is visible is on the ball itself
   * (isWicket + wicket.playerOut). So: check the last ball — if it was a
   * wicket, whichever current batsman id matches wicket.playerOut is the
   * end that's actually vacant.
   */
  private vacantBattingPosition = computed<'striker' | 'nonStriker' | null>(() => {
    const inn = this.innings();
    const ball = this.lastBall();
    if (!inn || this.needsOpeningPlayers() || !ball?.isWicket) return null;

    const playerOut = ball.wicket.playerOut;
    if (!playerOut) return null;

    const strikerId =
      inn.currentStrikerBatsman && typeof inn.currentStrikerBatsman !== 'string'
        ? inn.currentStrikerBatsman._id
        : (inn.currentStrikerBatsman as string | null);
    const nonStrikerId =
      inn.currentNonStrikerBatsman && typeof inn.currentNonStrikerBatsman !== 'string'
        ? inn.currentNonStrikerBatsman._id
        : (inn.currentNonStrikerBatsman as string | null);

    if (playerOut === strikerId) return 'striker';
    if (playerOut === nonStrikerId) return 'nonStriker';
    return null;
  });

  /**
   * Unlike manualNextBowler, this doesn't need a "for which dismissal" tag:
   * once recordBall() actually succeeds and we refetch, the last ball is no
   * longer a wicket ball, so vacantBattingPosition goes back to null on its
   * own and this gate closes naturally.
   */
  private manualNextBatsman = signal<string | null>(null);

  needsNextBatsman = computed(() => !!this.vacantBattingPosition() && !this.manualNextBatsman());

  /**
   * Players the incoming-batsman picker must exclude: everyone already
   * given out this innings, plus whichever batsman is still not-out at the
   * other end (already batting there, can't also be the replacement).
   */
  excludedBatsmanIds = computed<string[]>(() => {
    const inn = this.innings();
    if (!inn) return [];
    const ids = new Set<string>();
    for (const fow of inn.fallOfWickets) {
      if (fow.playerOut) ids.add(fow.playerOut);
    }
    const vacant = this.vacantBattingPosition();
    if (vacant === 'striker' && inn.currentNonStrikerBatsman) {
      ids.add(
        typeof inn.currentNonStrikerBatsman === 'string' ? inn.currentNonStrikerBatsman : inn.currentNonStrikerBatsman._id
      );
    }
    if (vacant === 'nonStriker' && inn.currentStrikerBatsman) {
      ids.add(typeof inn.currentStrikerBatsman === 'string' ? inn.currentStrikerBatsman : inn.currentStrikerBatsman._id);
    }
    return [...ids];
  });

  async confirmNextBatsman(selection: PlayerSelection): Promise<void> {
    const inn = this.innings();
    if (!inn) return;
    const battingTeamId = typeof inn.battingTeam === 'string' ? inn.battingTeam : (inn.battingTeam as Team)._id;
    const vacant = this.vacantBattingPosition();
    this.guestPlayerSubmitting.set(true);
    try {
      const batsmanId = await this.resolveOrCreatePlayer(selection, battingTeamId, 'batsman');
      this.manualNextBatsman.set(batsmanId);
      this.persistPendingSelections();
      const playerPatch =
        vacant === 'striker'
          ? { striker: batsmanId }
          : { nonStriker: batsmanId };
      void this.emitScoringEvent('innings:setPlayers', {
        matchId: this.matchId,
        inningsId: inn._id,
        ...playerPatch,
      });
    } catch {
      this.notifications.error('Failed to add guest batsman');
    } finally {
      this.guestPlayerSubmitting.set(false);
    }
  }

  currentStriker = computed(() => {
    const vacant = this.vacantBattingPosition();
    if (vacant === 'striker') {
      // Vacant end — either show the just-picked replacement, or nothing
      // (NOT the backend's stale currentStrikerBatsman, which still holds
      // the dismissed player until a replacement ball is recorded).
      return this.manualNextBatsman() ? this.resolvePlayerName(this.manualNextBatsman()!) : null;
    }
    const inn = this.innings();
    if (inn?.currentStrikerBatsman && typeof inn.currentStrikerBatsman !== 'string') {
      return { _id: inn.currentStrikerBatsman._id, name: inn.currentStrikerBatsman.name };
    }
    const manual = this.manualOpeners();
    return manual ? this.resolvePlayerName(manual.striker) : null;
  });
  currentNonStriker = computed(() => {
    const vacant = this.vacantBattingPosition();
    if (vacant === 'nonStriker') {
      return this.manualNextBatsman() ? this.resolvePlayerName(this.manualNextBatsman()!) : null;
    }
    const inn = this.innings();
    if (inn?.currentNonStrikerBatsman && typeof inn.currentNonStrikerBatsman !== 'string') {
      return { _id: inn.currentNonStrikerBatsman._id, name: inn.currentNonStrikerBatsman.name };
    }
    const manual = this.manualOpeners();
    return manual ? this.resolvePlayerName(manual.nonStriker) : null;
  });
  currentBowler = computed(() => {
    const manualNext = this.manualNextBowler();
    if (manualNext && manualNext.forOverNumber === this.currentOverNumber()) {
      return this.resolvePlayerName(manualNext.bowlerId);
    }

    const inn = this.innings();
    if (inn?.currentBowler && typeof inn.currentBowler !== 'string') {
      return { _id: inn.currentBowler._id, name: inn.currentBowler.name };
    }
    const manual = this.manualOpeners();
    return manual ? this.resolvePlayerName(manual.bowler) : null;
  });

  battingTeamShort = computed(() => {
    const inn = this.innings();
    if (!inn || typeof inn.battingTeam === 'string') return '';
    return inn.battingTeam.shortName || inn.battingTeam.name;
  });

  batsmanStat(playerId: string | undefined | null) {
    if (!playerId) return null;
    return this.data()?.battingStats?.find((s) => s.player === playerId) ?? null;
  }

  scorecardAnchor = viewChild<ElementRef<HTMLElement>>('scorecardAnchor');
  showFloatingScore = signal(false);
  floatingTopPx = signal(64);

  // battingTeamRoster = computed<TeamRosterPlayer[]>(() => {
  //   const inn = this.innings();
  //   const match = this.match();
  //   if (!inn || !match) return [];
  //   const battingTeamId = typeof inn.battingTeam === 'string' ? inn.battingTeam : (inn.battingTeam as Team)._id;
  //   return this.rosterForTeam(battingTeamId);
  // });
  // bowlingTeamRoster = computed<TeamRosterPlayer[]>(() => {
  //   const inn = this.innings();
  //   if (!inn) return [];
  //   const bowlingTeamId = typeof inn.bowlingTeam === 'string' ? inn.bowlingTeam : (inn.bowlingTeam as Team)._id;
  //   return this.rosterForTeam(bowlingTeamId);
  // });



  battingTeamRoster = computed<TeamRosterPlayer[]>(() => {
    const inn = this.innings();
    if (!inn) return [];
    const battingTeamId = typeof inn.battingTeam === 'string' ? inn.battingTeam : (inn.battingTeam as Team)._id;
    return this.playingXIForTeam(battingTeamId);
  });
  bowlingTeamRoster = computed<TeamRosterPlayer[]>(() => {
    const inn = this.innings();
    if (!inn) return [];
    const bowlingTeamId = typeof inn.bowlingTeam === 'string' ? inn.bowlingTeam : (inn.bowlingTeam as Team)._id;
    return this.playingXIForTeam(bowlingTeamId);
  });

  private playingXIForTeam(teamId: string): TeamRosterPlayer[] {
    const m = this.match();
    if (!m) return [];
    const teamAId = typeof m.teamA === 'string' ? m.teamA : m.teamA._id;
    return this.xiPlayers(teamId === teamAId ? m.teamAPlayingXI : m.teamBPlayingXI);
  }




  // private rosterCache = new Map<string, TeamRosterPlayer[]>();
  // private rosterSignal = signal<Record<string, TeamRosterPlayer[]>>({});

  // playerNameMap = computed<Record<string, string>>(() => {
  //   const map: Record<string, string> = {};
  //   for (const roster of Object.values(this.rosterSignal())) {
  //     for (const p of roster) map[p._id] = p.name;
  //   }
  //   return map;
  // });




  /**
   * Player names sourced directly from the match's Playing XI (populated
   * by getLiveScorecard) — no separate per-team roster fetch needed
   * anymore. A player's name is available here the instant the match doc
   * loads, since Playing XI is fixed before the toss even happens.
   */
  playerNameMap = computed<Record<string, string>>(() => {
    const m = this.match();
    const inn = this.innings();
    const map: Record<string, string> = {};
    for (const p of this.villagePlayers()) {
      map[p._id] = p.name;
    }
    if (m) {
      for (const p of [...this.xiPlayers(m.teamAPlayingXI), ...this.xiPlayers(m.teamBPlayingXI)]) {
        map[p._id] = p.name;
      }
    }
    if (inn) {
      for (const ref of [inn.currentStrikerBatsman, inn.currentNonStrikerBatsman, inn.currentBowler]) {
        if (ref && typeof ref !== 'string') map[ref._id] = ref.name;
      }
      for (const ov of inn.overs ?? []) {
        if (ov && typeof ov !== 'string' && ov.bowler && typeof ov.bowler !== 'string') {
          map[ov.bowler._id] = ov.bowler.name;
        }
      }
    }
    for (const [id, p] of Object.entries(this.guestPlayersMap())) {
      map[id] = p.name;
    }
    return map;
  });

  private xiPlayers(xi: TeamRosterPlayer[] | string[]): TeamRosterPlayer[] {
    return (xi ?? []).filter((p): p is TeamRosterPlayer => typeof p !== 'string');
  }





  /** Test matches can run to 4 innings (with declarations); everything else is a straight 2-innings chase. */
  private totalInningsForFormat = computed(() => (this.match()?.matchType === 'Test' ? 4 : 2));

  /**
   * True once the current innings has finished (all out / overs used / target
   * reached — see scoringService.js) AND it was the last innings this format
   * allows. Distinct from `innings()?.isCompleted`: that flips true after
   * EVERY innings, including ones that should be followed by another innings
   * (e.g. after innings 1 of a normal chase) — this only fires once there's
   * genuinely nothing left to play.
   */
  isMatchOver = computed(() => {
    const inn = this.innings();
    const m = this.match();
    if (!inn || !m || !inn.isCompleted) return false;
    return (m.innings?.length ?? 0) >= this.totalInningsForFormat();
  });

  /**
   * Client-side "who won" purely for display + to prefill completeMatch().
   * The backend doesn't compute this itself — matchController.js#completeMatch
   * just stores whatever result it's given. Only covers the standard
   * chase-the-target 2-innings case; isMatchOver() never fires for Test
   * matches, so declarations/draws never hit this.
   */
  matchResult = computed<{ winnerTeamId: string | null; winMargin: string; isTie: boolean } | null>(() => {
    if (!this.isMatchOver()) return null;
    const m = this.match();
    if (!m) return null;
    const allInnings = m.innings as Innings[];
    const first = allInnings[0];
    const second = allInnings[1];
    if (!first || !second) return null;

    const firstTeamId = typeof first.battingTeam === 'string' ? first.battingTeam : first.battingTeam._id;
    const secondTeamId = typeof second.battingTeam === 'string' ? second.battingTeam : second.battingTeam._id;

    if (second.totalRuns === first.totalRuns) {
      return { winnerTeamId: null, winMargin: 'Match tied', isTie: true };
    }
    if (second.totalRuns > first.totalRuns) {
      const wicketsInHand = 10 - second.totalWickets;
      return {
        winnerTeamId: secondTeamId,
        winMargin: `Won by ${wicketsInHand} wicket${wicketsInHand === 1 ? '' : 's'}`,
        isTie: false,
      };
    }
    const runMargin = first.totalRuns - second.totalRuns;
    return {
      winnerTeamId: firstTeamId,
      winMargin: `Won by ${runMargin} run${runMargin === 1 ? '' : 's'}`,
      isTie: false,
    };
  });

  finishingMatch = signal(false);

  finishMatch(): void {
    const result = this.matchResult();
    if (!result) return;
    this.finishingMatch.set(true);
    this.matchService
      .completeMatch(this.matchId, {
        winner: result.winnerTeamId ?? undefined,
        winMargin: result.winMargin,
        isTie: result.isTie,
      })
      .pipe(finalize(() => this.finishingMatch.set(false)))
      .subscribe({
        next: () => {
          this.notifications.success(result.isTie ? "It's a tie!" : result.winMargin);
          this.refresh();
        },
        error: () => undefined,
      });
  }


  reopeningMatch = signal(false);

  reopenMatch(): void {
    if (!confirm('Reopen this match for correction? The result will be cleared until you finish it again.')) return;
    this.reopeningMatch.set(true);
    this.matchService
      .reopenMatch(this.matchId)
      .pipe(finalize(() => this.reopeningMatch.set(false)))
      .subscribe({
        next: () => {
          this.notifications.success('Match reopened — you can now undo and correct the last ball(s)');
          this.refresh();
        },
        error: () => undefined,
      });
  }  

  teamNameById(id: string | { _id: string; name: string } | null | undefined): string {
    if (!id) return '';
    if (typeof id !== 'string') return id.name; // already populated
    if (this.teamA()?._id === id) return this.teamA()!.name;
    if (this.teamB()?._id === id) return this.teamB()!.name;
    return '';
  }

   resultText = computed<string | null>(() => {
    const m = this.match();
    if (!m) return null;

    if (m.status === 'completed') {
      if (m.result.isTie) return 'Match tied!';
      const name = this.teamNameById(m.result.winner);
      return name ? `${name} ${m.result.winMargin}` : m.result.winMargin;
    }

    if (this.isMatchOver()) {
      const preview = this.matchResult();
      if (!preview) return null;
      if (preview.isTie) return 'Match tied!';
      const name = this.teamNameById(preview.winnerTeamId);
      return `${name} ${preview.winMargin}`;
    }

    return null;
  });

  private restoredForInningsKey = '';

  private pendingStorageKey(): string {
    return `cricsphere_pending_${this.matchId}`;
  }

  private persistPendingSelections(): void {
    const inn = this.innings();
    if (!inn) return;
    try {
      sessionStorage.setItem(
        this.pendingStorageKey(),
        JSON.stringify({
          inningsId: inn._id,
          totalBalls: inn.totalBalls,
          totalWickets: inn.totalWickets,
          manualOpeners: this.manualOpeners(),
          manualNextBowler: this.manualNextBowler(),
          manualNextBatsman: this.manualNextBatsman(),
        })
      );
    } catch {
      // Ignore storage quota/private mode errors
    }
  }

  private clearPendingSelections(): void {
    try {
      sessionStorage.removeItem(this.pendingStorageKey());
    } catch {
      // Ignore
    }
  }

  constructor() {
    this.socket.joinMatch(this.matchId);

    effect((onCleanup) => {
      const anchor = this.scorecardAnchor()?.nativeElement;
      if (!anchor || typeof IntersectionObserver === 'undefined') {
        this.showFloatingScore.set(false);
        return;
      }
      const scrollRoot = anchor.closest('.shell__content');
      const observer = new IntersectionObserver(
        (entries) => {
          const entry = entries[0];
          const rootTop = entry.rootBounds?.top ?? 0;
          this.floatingTopPx.set(Math.round(rootTop + 6));
          this.showFloatingScore.set(!entry.isIntersecting && entry.boundingClientRect.top < rootTop);
        },
        { root: scrollRoot, threshold: 0.1 }
      );
      observer.observe(anchor);
      onCleanup(() => observer.disconnect());
    });

    // Restore pending opener / next-batsman / next-bowler selections if user navigated away before recording a ball
    effect(() => {
      const inn = this.innings();
      const overNum = this.currentOverNumber();
      if (!inn) return;
      const key = `${inn._id}:${inn.totalBalls}:${inn.totalWickets}`;
      if (this.restoredForInningsKey === key) return;
      this.restoredForInningsKey = key;

      try {
        const raw = sessionStorage.getItem(this.pendingStorageKey());
        if (!raw) return;
        const saved = JSON.parse(raw);
        if (
          saved.inningsId === inn._id &&
          saved.totalBalls === inn.totalBalls &&
          saved.totalWickets === inn.totalWickets
        ) {
          if (saved.manualOpeners) this.manualOpeners.set(saved.manualOpeners);
          if (saved.manualNextBowler && saved.manualNextBowler.forOverNumber === overNum) {
            this.manualNextBowler.set(saved.manualNextBowler);
          }
          if (saved.manualNextBatsman) this.manualNextBatsman.set(saved.manualNextBatsman);
        }
      } catch {
        // Ignore invalid JSON
      }
    });

    this.socket.on<{ matchId: string; liveScorecard?: LiveScorecardData | null }>('ball:scored').subscribe((ev) => {
      if (ev.liveScorecard) this.socketScorecard.set(ev.liveScorecard);
      else this.refresh();
    });
    this.socket.on<{ matchId: string; liveScorecard?: LiveScorecardData | null }>('innings:completed').subscribe((ev) => {
      if (ev.liveScorecard) this.socketScorecard.set(ev.liveScorecard);
      else this.refresh();
    });
    this.socket.on<{ matchId: string; liveScorecard?: LiveScorecardData | null }>('ball:undone').subscribe((ev) => {
      if (ev.liveScorecard) this.socketScorecard.set(ev.liveScorecard);
      else this.refresh();
    });
    this.socket.on<{ inningsId: string; liveScorecard?: LiveScorecardData | null }>('strike:rotated').subscribe((ev) => {
      if (ev.liveScorecard) this.socketScorecard.set(ev.liveScorecard);
      else this.refresh();
    });
    this.socket.on<{ matchId: string; inningsId: string; liveScorecard?: LiveScorecardData | null }>('players:updated').subscribe((ev) => {
      if (ev.liveScorecard) this.socketScorecard.set(ev.liveScorecard);
      else this.refresh();
    });
    this.socket.on<{ matchId: string; overs: number; liveScorecard?: LiveScorecardData | null }>('match:oversUpdated').subscribe((ev) => {
      if (ev.liveScorecard) this.socketScorecard.set(ev.liveScorecard);
      else this.refresh();
    });

    // effect(() => {
    //   const m = this.match();
    //   if (!m) return;
    //   const teamAId = typeof m.teamA === 'string' ? m.teamA : m.teamA._id;
    //   const teamBId = typeof m.teamB === 'string' ? m.teamB : m.teamB._id;
    //   this.loadRoster(teamAId);
    //   this.loadRoster(teamBId);
    // });
  }

  ngOnDestroy(): void {
    this.socket.leaveMatch(this.matchId);
  }

  // private loadRoster(teamId: string): void {
  //   if (this.rosterCache.has(teamId)) return;
  //   this.teamService.getById(teamId).subscribe({
  //     next: (res) => {
  //       const roster = res.data.players.filter(
  //         (p): p is TeamRosterPlayer => typeof p !== 'string'
  //       );
  //       this.rosterCache.set(teamId, roster);
  //       this.rosterSignal.update((map) => ({ ...map, [teamId]: roster }));
  //     },
  //     error: () => undefined,
  //   });
  // }

  // private rosterForTeam(teamId: string): TeamRosterPlayer[] {
  //   return this.rosterSignal()[teamId] ?? [];
  // }








  private resolvePlayerName(id: string): { _id: string; name: string } {
    return { _id: id, name: this.playerNameMap()[id] ?? '...' };
  }

  private refresh(): void {
    this.socketScorecard.set(null);
    this.refreshTrigger.update((n) => n + 1);
  }

  submitToss(payload: { winner: string; decision: 'bat' | 'bowl' }): void {
    this.tossSubmitting.set(true);
    this.matchService
      .setToss(this.matchId, payload.winner, payload.decision)
      .pipe(finalize(() => this.tossSubmitting.set(false)))
      .subscribe({
        next: () => {
          this.notifications.success('Toss recorded — match is live');
          this.refresh();
        },
        error: () => undefined,
      });
  }

  async confirmOpeners(payload: {
    striker: PlayerSelection;
    nonStriker: PlayerSelection;
    bowler: PlayerSelection;
  }): Promise<void> {
    const inn = this.innings();
    if (!inn) return;
    const battingTeamId = typeof inn.battingTeam === 'string' ? inn.battingTeam : (inn.battingTeam as Team)._id;
    const bowlingTeamId = typeof inn.bowlingTeam === 'string' ? inn.bowlingTeam : (inn.bowlingTeam as Team)._id;

    this.openingSubmitting.set(true);
    try {
      const [striker, nonStriker, bowler] = await Promise.all([
        this.resolveOrCreatePlayer(payload.striker, battingTeamId, 'batsman'),
        this.resolveOrCreatePlayer(payload.nonStriker, battingTeamId, 'batsman'),
        this.resolveOrCreatePlayer(payload.bowler, bowlingTeamId, 'bowler'),
      ]);
      this.manualOpeners.set({ striker, nonStriker, bowler });
      this.persistPendingSelections();
      void this.emitScoringEvent('innings:setPlayers', {
        matchId: this.matchId,
        inningsId: inn._id,
        striker,
        nonStriker,
        bowler,
        bowlerSetForOverNumber: 1,
      });
    } catch {
      this.notifications.error('Failed to add guest player(s)');
    } finally {
      this.openingSubmitting.set(false);
    }
  }

  private async emitScoringEvent<TPayload>(
    event: string,
    payload: TPayload
  ): Promise<{ success: boolean; message?: string; liveScorecard?: LiveScorecardData | null }> {
    let ack = await this.socket.emitWithAck<
      TPayload,
      { success: boolean; message?: string; liveScorecard?: LiveScorecardData | null }
    >(event, payload);
    if (!ack.success && ack.message?.toLowerCase().includes('not authorized') && this.auth.isScorer()) {
      try {
        await firstValueFrom(this.auth.refreshAccessToken());
        await this.socket.reconnect();
        ack = await this.socket.emitWithAck<
          TPayload,
          { success: boolean; message?: string; liveScorecard?: LiveScorecardData | null }
        >(event, payload);
      } catch {
        // Refresh failed; authRefreshInterceptor or caller will surface the error
      }
    }
    return ack;
  }

  async recordBall(submitted: BallSubmitPayload): Promise<void> {
    const inn = this.innings();
    if (!inn) return;

    const { fielderName, ...payload } = submitted;
    this.ballSubmitting.set(true);

    try {
      if (fielderName && payload.isWicket && payload.wicket && !payload.wicket.fielder) {
        const bowlingTeamId = typeof inn.bowlingTeam === 'string' ? inn.bowlingTeam : (inn.bowlingTeam as Team)._id;
        payload.wicket.fielder = await this.resolveOrCreatePlayer({ manualName: fielderName }, bowlingTeamId, 'batsman');
      }

      const ack = await this.emitScoringEvent('ball:record', { matchId: this.matchId, inningsId: inn._id, payload });
      if (!ack.success) {
        this.notifications.error(ack.message || 'Failed to record ball');
      } else {
        this.manualOpeners.set(null);
        this.manualNextBatsman.set(null); // innings doc now has the real batsman ref
        this.clearPendingSelections();
        if (ack.liveScorecard) this.socketScorecard.set(ack.liveScorecard);
        else this.refresh();
      }
    } catch {
      this.notifications.error('Failed to add guest fielder');
    } finally {
      this.ballSubmitting.set(false);
    }
  }

  swapBatsmen(): void {
    const manual = this.manualOpeners();
    if (manual) {
      this.manualOpeners.set({ ...manual, striker: manual.nonStriker, nonStriker: manual.striker });
      this.persistPendingSelections();
      return;
    }

    const inningsId = this.innings()?._id;
    if (!inningsId) return;

    this.swapSubmitting.set(true);
    this.emitScoringEvent('strike:rotate', { matchId: this.matchId, inningsId }).then((ack) => {
      this.swapSubmitting.set(false);
      if (!ack.success) {
        this.notifications.error(ack.message || 'Failed to swap batsmen');
      } else if (ack.liveScorecard) {
        this.socketScorecard.set(ack.liveScorecard);
      }
    });
  }

  undoSubmitting = signal(false);

  undoLastBall(): void {
    const inningsId = this.innings()?._id;
    if (!inningsId) return;
    if (!confirm('Undo the last ball? This cannot be reversed.')) return;

    this.undoSubmitting.set(true);
    this.emitScoringEvent('ball:undo', { matchId: this.matchId, inningsId }).then((ack) => {
      this.undoSubmitting.set(false);
      if (!ack.success) {
        this.notifications.error(ack.message || 'Failed to undo the last ball');
      } else {
        this.notifications.success('Last ball undone');
        this.manualOpeners.set(null);
        this.manualNextBowler.set(null);
        this.manualNextBatsman.set(null);
        this.clearPendingSelections();
        if (ack.liveScorecard) this.socketScorecard.set(ack.liveScorecard);
        else this.refresh();
      }
    });
  }

  endInnings(): void {
    if (!confirm('End the current innings now? (e.g. team all out or declared)')) return;
    this.endingInnings.set(true);
    this.matchService
      .endInnings(this.matchId)
      .pipe(finalize(() => this.endingInnings.set(false)))
      .subscribe({
        next: () => {
          this.notifications.success('Innings ended');
          this.manualOpeners.set(null);
          this.manualNextBowler.set(null);
          this.manualNextBatsman.set(null);
          this.clearPendingSelections();
          this.refresh();
        },
        error: () => undefined,
      });
  }

  editingOvers = signal(false);
  newOversInput = signal<number>(1);
  updatingOvers = signal(false);

  minAllowedOvers = computed(() => {
    const inn = this.innings();
    const m = this.match();
    if (!inn || !m || inn.isCompleted || inn.totalBalls === 0) return 1;
    return Math.max(1, Math.ceil(inn.totalBalls / (m.ballsPerOver || 6)));
  });

  openOversEditor(): void {
    const opening = !this.editingOvers();
    this.editingOvers.set(opening);
    if (opening) {
      this.newOversInput.set(this.match()?.overs ?? 1);
    }
  }

  stepOvers(delta: number): void {
    const next = (Number(this.newOversInput()) || this.minAllowedOvers()) + delta;
    this.newOversInput.set(Math.max(this.minAllowedOvers(), next));
  }

  saveOvers(): void {
    const overs = Math.floor(Number(this.newOversInput()));
    const min = this.minAllowedOvers();
    if (!Number.isFinite(overs) || overs < min) {
      this.notifications.error(`Overs must be at least ${min}`);
      return;
    }
    this.updatingOvers.set(true);
    this.matchService
      .updateOvers(this.matchId, overs)
      .pipe(finalize(() => this.updatingOvers.set(false)))
      .subscribe({
        next: () => {
          this.notifications.success(`Match overs updated to ${overs}`);
          this.editingOvers.set(false);
          this.refresh();
        },
        error: () => undefined,
      });
  }

  openRetirePanel(mode: 'batsman' | 'bowler'): void {
    this.retireMode.set(this.retireMode() === mode ? 'none' : mode);
    this.retireSlot.set('striker');
    this.retireInputName.set('');
  }

  async confirmRetireReplacement(): Promise<void> {
    const mode = this.retireMode();
    const cleanName = this.retireInputName().trim();
    const inn = this.innings();
    if (mode === 'none' || !cleanName || !inn) return;

    this.retireSubmitting.set(true);
    try {
      if (mode === 'batsman') {
        const battingTeamId = typeof inn.battingTeam === 'string' ? inn.battingTeam : (inn.battingTeam as Team)._id;
        const matchInRoster = this.availableRetireBatsmen().find(
          (p) => p.name.trim().toLowerCase() === cleanName.toLowerCase()
        );
        const selection: PlayerSelection = matchInRoster ? { id: matchInRoster._id } : { manualName: cleanName };
        const newBatsmanId = await this.resolveOrCreatePlayer(selection, battingTeamId, 'batsman');
        const slot = this.retireSlot();

        const manual = this.manualOpeners();
        if (manual) {
          this.manualOpeners.set(
            slot === 'striker' ? { ...manual, striker: newBatsmanId } : { ...manual, nonStriker: newBatsmanId }
          );
          this.persistPendingSelections();
        }

        const patch = slot === 'striker' ? { striker: newBatsmanId } : { nonStriker: newBatsmanId };
        await this.emitScoringEvent('innings:setPlayers', {
          matchId: this.matchId,
          inningsId: inn._id,
          ...patch,
        });
        this.notifications.success('Batsman retired hurt & replaced (can return to bat later)');
      } else {
        const bowlingTeamId = typeof inn.bowlingTeam === 'string' ? inn.bowlingTeam : (inn.bowlingTeam as Team)._id;
        const matchInRoster = this.availableRetireBowlers().find(
          (p) => p.name.trim().toLowerCase() === cleanName.toLowerCase()
        );
        const selection: PlayerSelection = matchInRoster ? { id: matchInRoster._id } : { manualName: cleanName };
        const newBowlerId = await this.resolveOrCreatePlayer(selection, bowlingTeamId, 'bowler');

        const manual = this.manualOpeners();
        if (manual) {
          this.manualOpeners.set({ ...manual, bowler: newBowlerId });
          this.persistPendingSelections();
        }
        this.manualNextBowler.set({ bowlerId: newBowlerId, forOverNumber: this.currentOverNumber() });

        await this.emitScoringEvent('innings:setPlayers', {
          matchId: this.matchId,
          inningsId: inn._id,
          bowler: newBowlerId,
          bowlerSetForOverNumber: this.currentOverNumber(),
        });
        this.notifications.success('Bowler replaced due to injury (can bowl again later)');
      }

      this.retireMode.set('none');
      this.retireInputName.set('');
    } catch {
      this.notifications.error('Failed to replace player');
    } finally {
      this.retireSubmitting.set(false);
    }
  }

  startNextInnings(): void {
    this.startingNextInnings.set(true);
    this.matchService
      .startNextInnings(this.matchId)
      .pipe(finalize(() => this.startingNextInnings.set(false)))
      .subscribe({
        next: () => {
          this.notifications.success('Next innings started');
          this.manualOpeners.set(null);
          this.manualNextBatsman.set(null);
          this.clearPendingSelections();
          this.refresh();
        },
        error: () => undefined,
      });
  }





  private readonly confettiColors = ['#f43f5e', '#a855f7', '#3b82f6', '#22c55e', '#f59e0b'];

  /**
   * Computed with no signal reads inside — Angular computes it once on
   * first access and never invalidates it (nothing it read can change), so
   * the randomized values stay stable across re-renders instead of
   * reshuffling every time resultText() flips.
   */
  confettiPieces = computed(() =>
    Array.from({ length: 60 }, (_, i) => ({
      id: i,
      left: Math.random() * 100,
      delay: Math.random() * 0.6,
      duration: 2.5 + Math.random() * 1.5,
      color: this.confettiColors[i % this.confettiColors.length],
      rotate: Math.floor(Math.random() * 360),
    }))
  );
}