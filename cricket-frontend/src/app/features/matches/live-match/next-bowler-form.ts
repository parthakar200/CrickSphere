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
  villagePlayers = input<TeamRosterPlayer[]>([]);
  /** The bowler who bowled the over that just finished — cricket doesn't allow them to bowl consecutive overs. */
  previousOverBowlerId = input<string | null>(null);
  overNumber = input.required<number>();
  submitting = input<boolean>(false);

  confirmed = output<{ id?: string; manualName?: string }>();

  selectedBowler = signal('');
  dropdownOpen = signal(false);

  eligibleRoster = computed(() => {
    const roster = this.bowlingRoster();
    const seen = new Set(roster.map((p) => p._id));
    const merged = [...roster, ...this.villagePlayers().filter((p) => !seen.has(p._id))];
    return merged.filter((p) => p._id !== this.previousOverBowlerId());
  });

  suggestions = computed(() => {
    const q = this.selectedBowler().trim().toLowerCase();
    return this.eligibleRoster()
      .filter((p) => !q || p.name.toLowerCase().includes(q))
      .slice(0, 8);
  });

  pickBowler(player: TeamRosterPlayer): void {
    this.selectedBowler.set(player.name);
    this.dropdownOpen.set(false);
  }

  confirm(): void {
    const clean = this.selectedBowler().trim();
    if (!clean || this.submitting()) return;
    const match = this.eligibleRoster().find((p) => p.name.trim().toLowerCase() === clean.toLowerCase());
    this.confirmed.emit(match ? { id: match._id } : { manualName: clean });
  }
}
