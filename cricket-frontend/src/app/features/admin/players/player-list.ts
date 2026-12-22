
import { Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { finalize } from 'rxjs';
import { PlayerService } from '../../../core/services/player.service';
import { NotificationService } from '../../../core/services/notification.service';
import { Player } from '../../../core/models';
import { refetchableList } from '../../../core/utils/refetchable-list';

@Component({
  selector: 'app-player-list',
  imports: [RouterLink],
  templateUrl: './player-list.html',
  styleUrl: '../admin-shared.scss',
})
export class PlayerList {
  private playerService = inject(PlayerService);
  private notifications = inject(NotificationService);

  private playersResult = refetchableList(() => this.playerService.list({ limit: 500 }), null);

  players = () => this.playersResult.data()?.data ?? [];
  searchQuery = signal('');
  filteredPlayers = computed(() => {
    const q = this.searchQuery().trim().toLowerCase();
    const list = this.players();
    if (!q) return list;
    return list.filter((p) => p.name.toLowerCase().includes(q) || p.role.toLowerCase().includes(q));
  });
  mergeSource = signal<Player | null>(null);
  mergeTargetId = signal<string>('');
  merging = signal(false);

  mergeTargets = computed(() => {
    const src = this.mergeSource();
    if (!src) return [];
    return this.players().filter((p) => p._id !== src._id);
  });

  openMerge(player: Player): void {
    this.mergeSource.set(player);
    this.mergeTargetId.set('');
  }

  confirmMerge(): void {
    const src = this.mergeSource();
    const targetId = this.mergeTargetId();
    if (!src || !targetId) return;
    const target = this.players().find((p) => p._id === targetId);
    if (!confirm(`Merge all matches and stats from "${src.name}" into "${target?.name ?? 'selected player'}"? "${src.name}" will be removed.`)) {
      return;
    }
    this.merging.set(true);
    this.playerService
      .merge(src._id, targetId)
      .pipe(finalize(() => this.merging.set(false)))
      .subscribe({
        next: (res) => {
          this.notifications.success(res.message || 'Players merged');
          this.mergeSource.set(null);
          this.mergeTargetId.set('');
          this.playersResult.refresh();
        },
        error: () => undefined,
      });
  }

  roleBadgeClass(role: Player['role']): string {
    switch (role) {
      case 'batsman':
        return 'admin-table__badge--emerald';
      case 'bowler':
        return 'admin-table__badge--crimson';
      case 'wicket-keeper':
        return 'admin-table__badge--purple';
      default:
        return 'admin-table__badge--amber';
    }
  }

  deletePlayer(player: Player): void {
    if (!confirm(`Delete "${player.name}"? This cannot be undone.`)) return;

    this.playerService.delete(player._id).subscribe({
      next: () => {
        this.notifications.success(`${player.name} deleted`);
        this.playersResult.refresh();
      },
      error: () => undefined,
    });
  }
}