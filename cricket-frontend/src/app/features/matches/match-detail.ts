import { Component, inject, signal } from '@angular/core';
import { DatePipe, Location } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { catchError, of } from 'rxjs';
import { MatchService } from '../../core/services/match.service';
import { Team } from '../../core/models';
import { ScorecardBattingRow, ScorecardInnings } from '../../core/models/match-scorecard.model';

@Component({
  selector: 'app-match-detail',
  imports: [RouterLink, DatePipe],
  templateUrl: './match-detail.html',
  styleUrl: './match-detail.scss',
})
export class MatchDetail {
  private location = inject(Location);
  private router = inject(Router);
  private matchService = inject(MatchService);
  private route = inject(ActivatedRoute);

  private matchId = this.route.snapshot.paramMap.get('id')!;

  goBack(): void {
    if (window.history.length > 1) {
      this.location.back();
    } else {
      this.router.navigate(['/matches/live']);
    }
  }

  result = toSignal(this.matchService.getScorecard(this.matchId).pipe(catchError(() => of(null))), {
    initialValue: null,
  });

  scorecard = () => this.result();
  match = () => this.scorecard()?.match ?? null;
  innings = () => this.scorecard()?.innings ?? [];

  teamName(team: Team | string | null | undefined): string {
    if (!team) return 'Unknown Team';
    return typeof team === 'string' ? team : team.name || team.shortName || 'Unknown Team';
  }

  /** "R/B (4s, 6s)" style dismissal line, e.g. "b Bulaa" / "c Bapu b Bulaa" / "run out (Bapu)" / "not out". */
  dismissalLine(row: ScorecardBattingRow): string {
    if (!row.isOut) return 'not out';
    const bowlerName = row.bowlerOut?.name ?? '';
    const fielderName = row.fielderOut?.name ?? '';
    switch (row.dismissalType) {
      case 'bowled':
        return `b ${bowlerName}`;
      case 'lbw':
        return `lbw b ${bowlerName}`;
      case 'caught':
        return fielderName ? `c ${fielderName} b ${bowlerName}` : `c & b ${bowlerName}`;
      case 'stumped':
        return `st ${fielderName} b ${bowlerName}`;
      case 'run-out':
        return fielderName ? `run out (${fielderName})` : 'run out';
      case 'hit-wicket':
        return `hit wicket b ${bowlerName}`;
      case 'retired-out':
        return 'retired out';
      case 'obstructing-field':
        return 'obstructing the field';
      case 'timed-out':
        return 'timed out';
      case 'handled-ball':
        return 'handled the ball';
      default:
        return 'out';
    }
  }

  statusBadgeClass(status: string): string {
    switch (status) {
      case 'live':
        return 'match-detail__badge--crimson';
      case 'completed':
        return 'match-detail__badge--purple';
      case 'scheduled':
      case 'toss':
        return 'match-detail__badge--amber';
      default:
        return 'match-detail__badge--emerald';
    }
  }

  didNotBat(inn: ScorecardInnings): boolean {
    return inn.battingStats.length === 0;
  }

  downloadingPdf = signal(false);

  resultText(): string {
    const m = this.match();
    if (!m || m.status !== 'completed') return '';
    if (m.result?.isTie) return 'Match tied';
    if (m.result?.isNoResult) return 'No result';
    const winnerId = m.result?.winner;
    if (winnerId) {
      const a = m.teamA;
      const b = m.teamB;
      const winnerName =
        a && typeof a !== 'string' && a._id === winnerId
          ? a.name
          : b && typeof b !== 'string' && b._id === winnerId
          ? b.name
          : '';
      return winnerName ? `${winnerName} ${m.result?.winMargin || ''}`.trim() : m.result?.winMargin || 'Completed';
    }
    return m.result?.winMargin || 'Completed';
  }

  async downloadScorecardPdf(): Promise<void> {
    const m = this.match();
    if (!m || m.status !== 'completed') return;

    this.downloadingPdf.set(true);
    try {
      const [{ jsPDF }, { default: autoTable }] = await Promise.all([
        import('jspdf'),
        import('jspdf-autotable'),
      ]);

      const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
      const pageWidth = doc.internal.pageSize.getWidth();

      // Title banner
      doc.setFillColor(15, 23, 42);
      doc.rect(0, 0, pageWidth, 34, 'F');
      doc.setTextColor(255, 255, 255);
      doc.setFontSize(16);
      doc.setFont('helvetica', 'bold');
      doc.text(m.name || 'Match Scorecard', 14, 14);

      doc.setFontSize(9.5);
      doc.setFont('helvetica', 'normal');
      const dateStr = m.scheduledAt || m.createdAt ? new Date(m.scheduledAt || m.createdAt!).toLocaleString() : '';
      const metaParts = [
        `${this.teamName(m.teamA)} vs ${this.teamName(m.teamB)}`,
        `${m.matchType} (${m.overs} overs)`,
        m.venue || '',
        dateStr,
      ].filter(Boolean);
      doc.text(metaParts.join('  •  '), 14, 21);

      const res = this.resultText();
      if (res) {
        doc.setTextColor(52, 211, 153);
        doc.setFont('helvetica', 'bold');
        doc.text(`Result: ${res}`, 14, 28);
      }

      let cursorY = 42;

      for (const inn of this.innings()) {
        if (cursorY > 250) {
          doc.addPage();
          cursorY = 18;
        }

        // Innings header bar
        doc.setFillColor(241, 245, 249);
        doc.rect(14, cursorY, pageWidth - 28, 9, 'F');
        doc.setTextColor(15, 23, 42);
        doc.setFontSize(11);
        doc.setFont('helvetica', 'bold');
        doc.text(this.teamName(inn.battingTeam).toUpperCase(), 17, cursorY + 6.2);
        doc.text(
          `${inn.totalRuns}/${inn.totalWickets} (${inn.totalOvers.toFixed(1)} ov)`,
          pageWidth - 17,
          cursorY + 6.2,
          { align: 'right' }
        );
        cursorY += 12;

        if (this.didNotBat(inn)) {
          doc.setFontSize(9.5);
          doc.setFont('helvetica', 'italic');
          doc.setTextColor(100, 116, 139);
          doc.text('No balls recorded for this innings.', 14, cursorY + 4);
          cursorY += 12;
          continue;
        }

        // Batting table
        autoTable(doc, {
          startY: cursorY,
          margin: { left: 14, right: 14 },
          head: [['Batting', 'Dismissal', 'R', 'B', '4s', '6s', 'SR']],
          body: inn.battingStats.map((row) => [
            row.player?.name || 'Unknown',
            this.dismissalLine(row),
            String(row.runs),
            String(row.ballsFaced),
            String(row.fours),
            String(row.sixes),
            String(row.strikeRate),
          ]),
          styles: { fontSize: 8.5, cellPadding: 2.5 },
          headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold' },
          columnStyles: {
            2: { halign: 'right' },
            3: { halign: 'right' },
            4: { halign: 'right' },
            5: { halign: 'right' },
            6: { halign: 'right' },
          },
        });

        cursorY = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 5;

        const totalExtras =
          inn.extras.wides + inn.extras.noBalls + inn.extras.byes + inn.extras.legByes + inn.extras.penalty;
        doc.setFontSize(8.5);
        doc.setFont('helvetica', 'normal');
        doc.setTextColor(71, 85, 105);
        doc.text(
          `Extras: ${totalExtras} (wd ${inn.extras.wides}, nb ${inn.extras.noBalls}, b ${inn.extras.byes}, lb ${inn.extras.legByes})`,
          14,
          cursorY
        );
        cursorY += 5;

        if (inn.bowlingStats.length > 0) {
          autoTable(doc, {
            startY: cursorY,
            margin: { left: 14, right: 14 },
            head: [['Bowling', 'O', 'M', 'R', 'W', 'Econ']],
            body: inn.bowlingStats.map((row) => [
              row.player?.name || 'Unknown',
              String(row.oversBowled),
              String(row.maidens),
              String(row.runsConceded),
              String(row.wickets),
              String(row.economy),
            ]),
            styles: { fontSize: 8.5, cellPadding: 2.5 },
            headStyles: { fillColor: [51, 65, 85], textColor: 255, fontStyle: 'bold' },
            columnStyles: {
              1: { halign: 'right' },
              2: { halign: 'right' },
              3: { halign: 'right' },
              4: { halign: 'right' },
              5: { halign: 'right' },
            },
          });
          cursorY = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 10;
        } else {
          cursorY += 6;
        }
      }

      const safeTitle = (m.name || 'match').replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '').toLowerCase();
      doc.save(`${safeTitle}_scorecard.pdf`);
    } finally {
      this.downloadingPdf.set(false);
    }
  }
}