import { Component, computed, input, output, signal } from '@angular/core';
import { TeamRosterPlayer } from '../../../core/models';

@Component({
  selector: 'app-next-batsman-form',
  imports: [],
  templateUrl: './next-batsman-form.html',
  styleUrl: './next-batsman-form.scss',
})
export class NextBatterForm {
  battingRoster = input.required<TeamRosterPlayer[]>();
  /** Players who can't be picked: already out this innings, or already batting at the other end. */
  excludedPlayerIds = input<string[]>([]);
  submitting = input<boolean>(false);

  confirmed = output<{ id?: string; manualName?: string }>();

  selectedBatsman = signal('');

  eligibleRoster = computed(() =>
    this.battingRoster().filter((p) => !this.excludedPlayerIds().includes(p._id))
  );

  confirm(): void {
    const clean = this.selectedBatsman().trim();
    if (!clean || this.submitting()) return;
    const match = this.eligibleRoster().find((p) => p.name.trim().toLowerCase() === clean.toLowerCase());
    this.confirmed.emit(match ? { id: match._id } : { manualName: clean });
  }
}