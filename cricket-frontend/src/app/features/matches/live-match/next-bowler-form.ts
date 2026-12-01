import { Component, computed, input, output, signal } from '@angular/core';
import { TeamRosterPlayer } from '../../../core/models';

@Component({
  selector: 'app-next-bowler-form',
  imports: [],
  templateUrl: './next-bowler-form.html',
  styleUrl: './next-bowler-form.scss',
})
export class NextBowlerForm {
  bowlingRoster = input.required<TeamRosterPlayer[]>();
  /** The bowler who bowled the over that just finished — cricket doesn't allow them to bowl consecutive overs. */
  previousOverBowlerId = input<string | null>(null);
  overNumber = input.required<number>();
  submitting = input<boolean>(false);

  confirmed = output<{ id?: string; manualName?: string }>();

  selectedBowler = signal('');

  eligibleRoster = computed(() =>
    this.bowlingRoster().filter((p) => p._id !== this.previousOverBowlerId())
  );

  confirm(): void {
    const clean = this.selectedBowler().trim();
    if (!clean || this.submitting()) return;
    const match = this.eligibleRoster().find((p) => p.name.trim().toLowerCase() === clean.toLowerCase());
    this.confirmed.emit(match ? { id: match._id } : { manualName: clean });
  }
}
