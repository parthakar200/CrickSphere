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
  villagePlayers = input<TeamRosterPlayer[]>([]);
  /** Players who can't be picked: already out this innings, or already batting at the other end. */
  excludedPlayerIds = input<string[]>([]);
  submitting = input<boolean>(false);

  confirmed = output<{ id?: string; manualName?: string }>();

  selectedBatsman = signal('');
  dropdownOpen = signal(false);

  eligibleRoster = computed(() => {
    const roster = this.battingRoster();
    const seen = new Set(roster.map((p) => p._id));
    const merged = [...roster, ...this.villagePlayers().filter((p) => !seen.has(p._id))];
    return merged.filter((p) => !this.excludedPlayerIds().includes(p._id));
  });

  suggestions = computed(() => {
    const q = this.selectedBatsman().trim().toLowerCase();
    const excluded = new Set(this.excludedPlayerIds());
    const matchRoster = this.battingRoster().filter((p) => !excluded.has(p._id));
    if (!q) return matchRoster;
    const matchHits = matchRoster.filter((p) => p.name.toLowerCase().includes(q));
    if (q.length < 2) return matchHits.slice(0, 8);
    const seen = new Set(this.battingRoster().map((p) => p._id));
    const villageHits = this.villagePlayers().filter(
      (p) => !excluded.has(p._id) && !seen.has(p._id) && p.name.toLowerCase().includes(q)
    );
    return [...matchHits, ...villageHits].slice(0, 8);
  });

  pickBatsman(player: TeamRosterPlayer): void {
    this.selectedBatsman.set(player.name);
    this.dropdownOpen.set(false);
  }

  confirm(): void {
    const clean = this.selectedBatsman().trim();
    if (!clean || this.submitting()) return;
    const match = this.eligibleRoster().find((p) => p.name.trim().toLowerCase() === clean.toLowerCase());
    this.confirmed.emit(match ? { id: match._id } : { manualName: clean });
  }
}