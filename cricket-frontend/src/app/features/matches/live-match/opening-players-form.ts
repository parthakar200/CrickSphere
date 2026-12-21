import { Component, computed, input, output, signal } from '@angular/core';
import { TeamRosterPlayer } from '../../../core/models';

export interface PlayerSelection {
  id?: string;
  manualName?: string;
}

@Component({
  selector: 'app-opening-players-form',
  imports: [],
  templateUrl: './opening-players-form.html',
  styleUrl: './opening-players-form.scss',
})
export class OpeningPlayersForm {
  battingRoster = input.required<TeamRosterPlayer[]>();
  bowlingRoster = input.required<TeamRosterPlayer[]>();
  villagePlayers = input<TeamRosterPlayer[]>([]);
  submitting = input<boolean>(false);

  confirmed = output<{ striker: PlayerSelection; nonStriker: PlayerSelection; bowler: PlayerSelection }>();

  striker = signal('');
  nonStriker = signal('');
  bowler = signal('');

  strikerQuery = signal('');
  nonStrikerQuery = signal('');
  bowlerQuery = signal('');
  activeField = signal<'striker' | 'nonStriker' | 'bowler' | null>(null);

  private mergePool(roster: TeamRosterPlayer[]): TeamRosterPlayer[] {
    const seen = new Set(roster.map((p) => p._id));
    return [...roster, ...this.villagePlayers().filter((p) => !seen.has(p._id))];
  }

  private battingPool = computed(() => this.mergePool(this.battingRoster()));
  private bowlingPool = computed(() => this.mergePool(this.bowlingRoster()));

  strikerSuggestions = computed(() => {
    const q = this.strikerQuery().trim().toLowerCase();
    return this.battingPool()
      .filter((p) => p._id !== this.nonStriker() && (!q || p.name.toLowerCase().includes(q)))
      .slice(0, 8);
  });

  nonStrikerSuggestions = computed(() => {
    const q = this.nonStrikerQuery().trim().toLowerCase();
    return this.battingPool()
      .filter((p) => p._id !== this.striker() && (!q || p.name.toLowerCase().includes(q)))
      .slice(0, 8);
  });

  bowlerSuggestions = computed(() => {
    const q = this.bowlerQuery().trim().toLowerCase();
    return this.bowlingPool()
      .filter((p) => !q || p.name.toLowerCase().includes(q))
      .slice(0, 8);
  });

  canConfirm = computed(() => {
    const sName = this.strikerQuery().trim();
    const nsName = this.nonStrikerQuery().trim();
    const bName = this.bowlerQuery().trim();
    if (!sName || !nsName || !bName) return false;
    if (this.striker() && this.nonStriker()) return this.striker() !== this.nonStriker();
    return sName.toLowerCase() !== nsName.toLowerCase();
  });

  onStrikerInput(value: string): void {
    this.strikerQuery.set(value);
    const clean = value.trim().toLowerCase();
    const match = this.battingPool().find((p) => p.name.trim().toLowerCase() === clean);
    this.striker.set(match ? match._id : '');
  }

  onNonStrikerInput(value: string): void {
    this.nonStrikerQuery.set(value);
    const clean = value.trim().toLowerCase();
    const match = this.battingPool().find((p) => p.name.trim().toLowerCase() === clean);
    this.nonStriker.set(match ? match._id : '');
  }

  onBowlerInput(value: string): void {
    this.bowlerQuery.set(value);
    const clean = value.trim().toLowerCase();
    const match = this.bowlingPool().find((p) => p.name.trim().toLowerCase() === clean);
    this.bowler.set(match ? match._id : '');
  }

  pickPlayer(field: 'striker' | 'nonStriker' | 'bowler', player: TeamRosterPlayer): void {
    if (field === 'striker') {
      this.strikerQuery.set(player.name);
      this.striker.set(player._id);
    } else if (field === 'nonStriker') {
      this.nonStrikerQuery.set(player.name);
      this.nonStriker.set(player._id);
    } else {
      this.bowlerQuery.set(player.name);
      this.bowler.set(player._id);
    }
    this.activeField.set(null);
  }

  confirm(): void {
    if (!this.canConfirm() || this.submitting()) return;
    this.confirmed.emit({
      striker: this.striker() ? { id: this.striker() } : { manualName: this.strikerQuery().trim() },
      nonStriker: this.nonStriker() ? { id: this.nonStriker() } : { manualName: this.nonStrikerQuery().trim() },
      bowler: this.bowler() ? { id: this.bowler() } : { manualName: this.bowlerQuery().trim() },
    });
  }
}
