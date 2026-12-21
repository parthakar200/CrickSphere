import { Component, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import { finalize } from 'rxjs';
import { MatchService } from '../../../core/services/match.service';
import { NotificationService } from '../../../core/services/notification.service';
import { Match, Team } from '../../../core/models';
import { refetchableList } from '../../../core/utils/refetchable-list';

@Component({
  selector: 'app-match-list',
  imports: [RouterLink, DatePipe],
  templateUrl: './match-list.html',
  styleUrl: '../admin-shared.scss',
})
export class MatchList {
  private matchService = inject(MatchService);
  private notifications = inject(NotificationService);

  private result = refetchableList(() => this.matchService.list({ limit: 100 }), null);

  matches = () => this.result.data()?.data ?? [];
  deletingId = signal<string | null>(null);

  deleteMatch(match: Match, event: Event): void {
    event.stopPropagation();
    if (!confirm(`Delete "${match.name}"? This cannot be undone.`)) return;
    this.deletingId.set(match._id);
    this.matchService
      .delete(match._id)
      .pipe(finalize(() => this.deletingId.set(null)))
      .subscribe({
        next: () => {
          this.notifications.success(`${match.name} deleted`);
          this.result.refresh();
        },
        error: () => undefined,
      });
  }

  teamLabel(team: Team | string | null | undefined): string {
    if (!team) return 'TBD';
    return typeof team === 'string' ? team : team.shortName || team.name || 'TBD';
  }

  statusBadgeClass(status: Match['status']): string {
    switch (status) {
      case 'live':
        return 'admin-table__badge--crimson';
      case 'completed':
        return 'admin-table__badge--purple';
      case 'scheduled':
        return 'admin-table__badge--amber';
      default:
        return 'admin-table__badge--emerald';
    }
  }
}
