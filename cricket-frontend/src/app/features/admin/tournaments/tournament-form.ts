import { Component, computed, inject, signal } from '@angular/core';
import { FormBuilder, FormsModule, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { catchError, finalize, of } from 'rxjs';
import { TournamentService } from '../../../core/services/tournament.service';
import { TeamService } from '../../../core/services/team.service';
import { NotificationService } from '../../../core/services/notification.service';
import { MatchType, Team, TournamentFormat } from '../../../core/models';

const FORMATS: TournamentFormat[] = ['round-robin', 'knockout', 'round-robin-knockout', 'league'];
const MATCH_TYPES: MatchType[] = ['T20', 'ODI', 'Test', 'Custom'];

@Component({
  selector: 'app-tournament-form',
  imports: [ReactiveFormsModule, FormsModule, RouterLink],
  templateUrl: './tournament-form.html',
  styleUrl: '../admin-shared.scss',
})
export class TournamentForm {
  private fb = inject(FormBuilder);
  private tournamentService = inject(TournamentService);
  private teamService = inject(TeamService);
  private notifications = inject(NotificationService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);

  private tournamentId = this.route.snapshot.paramMap.get('id');
  isEditMode = computed(() => !!this.tournamentId && this.tournamentId !== 'new');

  loading = signal(false);
  loadingExisting = signal(false);

  formats = FORMATS;
  matchTypes = MATCH_TYPES;

  allTeams = signal<Team[]>([]);
  selectedTeamIds = signal<Set<string>>(new Set());
  addingTeams = signal(false);

  // Inline team creation inside edit tournament
  showNewTeam = signal(false);
  newTeamName = signal('');
  newTeamShortName = signal('');
  newTeamGround = signal('');
  creatingTeam = signal(false);
  newTeamError = signal('');

  currentTeams = signal<Team[]>([]);

  form = this.fb.nonNullable.group({
    name: ['', [Validators.required, Validators.maxLength(150)]],
    startDate: ['', [Validators.required]],
    endDate: ['', [Validators.required]],
    venue: [''],
    organizer: [''],
    format: ['round-robin' as TournamentFormat],
    matchType: ['T20' as MatchType],
    oversPerMatch: [20],
  });

  constructor() {
    if (this.isEditMode() && this.tournamentId) {
      this.teamService.list({ limit: 200 }).pipe(catchError(() => of(null))).subscribe((res) => {
        this.allTeams.set(res?.data ?? []);
      });
      this.loadingExisting.set(true);
      this.tournamentService.getById(this.tournamentId).subscribe({
        next: (res) => {
          const t = res.data;
          this.form.patchValue({
            name: t.name,
            startDate: t.startDate?.slice(0, 10),
            endDate: t.endDate?.slice(0, 10),
            venue: t.venue ?? '',
            organizer: t.organizer ?? '',
            format: t.format,
            matchType: t.matchType,
            oversPerMatch: t.oversPerMatch,
          });
          this.currentTeams.set((t.teams as Team[]) ?? []);
          this.loadingExisting.set(false);
        },
        error: () => this.loadingExisting.set(false),
      });
    }
  }

  toggleTeamSelection(teamId: string): void {
    this.selectedTeamIds.update((set) => {
      const next = new Set(set);
      if (next.has(teamId)) next.delete(teamId);
      else next.add(teamId);
      return next;
    });
  }

  isTeamAlreadyAdded(teamId: string): boolean {
    return this.currentTeams().some((t) => t._id === teamId);
  }

  addSelectedTeams(): void {
    if (!this.tournamentId || this.selectedTeamIds().size === 0) return;

    this.addingTeams.set(true);
    this.tournamentService
      .addTeams(this.tournamentId, [...this.selectedTeamIds()])
      .pipe(finalize(() => this.addingTeams.set(false)))
      .subscribe({
        next: () => {
          this.notifications.success('Teams added to tournament');
          const added = this.allTeams().filter((t) => this.selectedTeamIds().has(t._id));
          this.currentTeams.update((list) => [...list, ...added]);
          this.selectedTeamIds.set(new Set());
        },
        error: () => undefined,
      });
  }

  toggleNewTeam(): void {
    this.showNewTeam.update((v) => !v);
    if (!this.showNewTeam()) {
      this.newTeamName.set('');
      this.newTeamShortName.set('');
      this.newTeamGround.set('');
      this.newTeamError.set('');
    }
  }

  createNewTeam(): void {
    const name = this.newTeamName().trim();
    const shortName = this.newTeamShortName().trim().toUpperCase();
    if (!name || !shortName) {
      this.newTeamError.set('Team name and short name are required.');
      return;
    }
    if (shortName.length > 6) {
      this.newTeamError.set('Short name must be 6 characters or fewer.');
      return;
    }
    if (!this.tournamentId) return;

    this.creatingTeam.set(true);
    this.newTeamError.set('');
    this.teamService
      .create({
        name,
        shortName,
        homeGround: this.newTeamGround().trim() || undefined,
        tournament: this.tournamentId,
      })
      .pipe(finalize(() => this.creatingTeam.set(false)))
      .subscribe({
        next: (res) => {
          const team = res.data;
          this.allTeams.update((list) => [...list, team]);
          this.currentTeams.update((list) => [...list, team]);
          this.notifications.success(`Team "${team.name}" created and added to tournament`);
          this.showNewTeam.set(false);
          this.newTeamName.set('');
          this.newTeamShortName.set('');
          this.newTeamGround.set('');
        },
        error: (err) => {
          this.newTeamError.set(err?.error?.message ?? 'Failed to create team.');
        },
      });
  }

  submit(): void {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    const payload = this.form.getRawValue();
    this.loading.set(true);

    const request = this.isEditMode()
      ? this.tournamentService.update(this.tournamentId!, payload)
      : this.tournamentService.create(payload);

    request.pipe(finalize(() => this.loading.set(false))).subscribe({
      next: (res) => {
        this.notifications.success(this.isEditMode() ? 'Tournament updated' : 'Tournament created');
        if (!this.isEditMode() && 'data' in res) {
          // Right after creating, jump into edit mode so the admin can
          // immediately add teams to the new tournament.
          this.router.navigate(['/admin/tournaments', (res.data as { _id: string })._id, 'edit']);
        } else {
          this.router.navigateByUrl('/admin/tournaments');
        }
      },
      error: () => undefined,
    });
  }
}
