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
  submitting = input<boolean>(false);

  confirmed = output<{ striker: PlayerSelection; nonStriker: PlayerSelection; bowler: PlayerSelection }>();

  striker = signal('');
  nonStriker = signal('');
  bowler = signal('');

  strikerQuery = signal('');
  nonStrikerQuery = signal('');
  bowlerQuery = signal('');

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
    const match = this.battingRoster().find((p) => p.name.trim().toLowerCase() === clean);
    this.striker.set(match ? match._id : '');
  }

  onNonStrikerInput(value: string): void {
    this.nonStrikerQuery.set(value);
    const clean = value.trim().toLowerCase();
    const match = this.battingRoster().find((p) => p.name.trim().toLowerCase() === clean);
    this.nonStriker.set(match ? match._id : '');
  }

  onBowlerInput(value: string): void {
    this.bowlerQuery.set(value);
    const clean = value.trim().toLowerCase();
    const match = this.bowlingRoster().find((p) => p.name.trim().toLowerCase() === clean);
    this.bowler.set(match ? match._id : '');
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
