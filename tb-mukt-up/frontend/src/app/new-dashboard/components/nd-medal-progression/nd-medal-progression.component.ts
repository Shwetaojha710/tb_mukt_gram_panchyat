import { Component, Input, OnChanges, SimpleChanges } from '@angular/core';
import { CommonModule } from '@angular/common';
import { NewDashboardService } from '../../new-dashboard.service';
import { NdColumn, NdFilters } from '../../new-dashboard.models';
import { NdDataTableComponent } from '../nd-data-table/nd-data-table.component';

/**
 * When a district is selected: show previous-year qualified GPs and
 * consecutive-year medal progression (1→Bronze, 2→Silver, 3→Gold).
 */
@Component({
  selector: 'app-nd-medal-progression',
  standalone: true,
  imports: [CommonModule, NdDataTableComponent],
  template: `
    <div class="panel" *ngIf="districtId">
      <div class="panel-title-row">
        <div>
          <h2>Previous-year qualified GPs → {{ year }} medals</h2>
          <p class="subhint">
            {{ districtName || 'District' }}
            <ng-container *ngIf="prevYear"> · {{ prevYear }} qualified GPs</ng-container>
            <ng-container *ngIf="year"> · {{ year }} Bronze / Silver / Gold</ng-container>
          </p>
        </div>
        <div class="year-chips" role="tablist" aria-label="Medal year">
          <button
            *ngFor="let y of years"
            type="button"
            class="year-chip"
            [class.active]="y === year"
            (click)="selectYear(y)"
          >
            {{ y }}
          </button>
        </div>
      </div>

      <ul class="rule-list">
        <li><strong>1 year</strong> qualified (e.g. only {{ prevYear }}) → <span class="medal bronze">Bronze</span> in {{ year }}</li>
        <li><strong>2 consecutive years</strong> → <span class="medal silver">Silver</span></li>
        <li><strong>3 consecutive years</strong> (2023 + 2024 + 2025) → <span class="medal gold">Gold</span></li>
      </ul>

      <div class="stat-row" *ngIf="summary as s">
        <span class="stat">{{ prevYear }} qualified: <strong>{{ s.previousYearQualified }}</strong></span>
        <span class="stat">{{ year }} qualified: <strong>{{ s.currentYearQualified }}</strong></span>
        <span class="stat bronze">Bronze {{ s.bronze }}</span>
        <span class="stat silver">Silver {{ s.silver }}</span>
        <span class="stat gold">Gold {{ s.gold }}</span>
      </div>

      <div class="tabs">
        <button type="button" [class.active]="tab === 'prev'" (click)="tab = 'prev'">
          {{ prevYear }} qualified GPs
        </button>
        <button type="button" [class.active]="tab === 'curr'" (click)="tab = 'curr'">
          {{ year }} medal list
        </button>
      </div>

      <app-nd-data-table
        [columns]="tab === 'prev' ? prevColumns : currColumns"
        [rows]="tab === 'prev' ? prevRows : currRows"
        [loading]="loading"
        [error]="error"
        [pageSize]="15"
        sortBy="gpName"
        [resetKey]="year + '|' + districtId + '|' + tab"
        searchPlaceholder="Search GP / block…"
        [searchKeys]="['gpName', 'blockName', 'yearsQualifiedLabel']"
        [exportName]="'tb-mukt-medal-' + (tab === 'prev' ? prevYear : year) + '-' + (districtName || districtId)"
        [emptyText]="
          tab === 'prev'
            ? 'No GP was qualified in ' + prevYear + ' for this district.'
            : 'No GP is qualified in ' + year + ' for this district.'
        "
        (retry)="load()"
      ></app-nd-data-table>
      <p class="note">
        Source: <code>tb_mukt_qualification_history</code> (GP IDs). 2023 GP-level rows may be limited if not
        imported; Year-wise TBMP Excel above remains the official district summary.
      </p>
    </div>
  `,
  styles: [
    `
      :host {
        display: block;
      }
      .panel {
        background: var(--tb-surface, #fff);
        border: 1px solid var(--tb-line, #dfe7ee);
        border-radius: 14px;
        padding: 0.85rem 0.95rem 0.95rem;
        box-shadow: 0 6px 18px rgba(7, 54, 82, 0.04);
      }
      .panel-title-row {
        display: flex;
        flex-wrap: wrap;
        align-items: flex-start;
        justify-content: space-between;
        gap: 0.65rem;
        margin-bottom: 0.55rem;
      }
      h2 {
        margin: 0;
        font-size: 0.95rem;
        color: var(--tb-blue-deep, #16384f);
      }
      .subhint {
        margin: 0.2rem 0 0;
        color: var(--tb-muted, #5a6b7a);
        font-size: 0.82rem;
      }
      .year-chips {
        display: inline-flex;
        gap: 0.25rem;
        padding: 2px;
        border-radius: 9px;
        background: #e4edf4;
      }
      .year-chip {
        min-width: 3.4rem;
        min-height: 28px;
        border: 0;
        border-radius: 7px;
        background: transparent;
        font-weight: 700;
        font-size: 0.82rem;
        color: #3a5568;
        cursor: pointer;
      }
      .year-chip.active {
        background: #16384f;
        color: #fff;
      }
      .rule-list {
        margin: 0 0 0.65rem;
        padding-left: 1.1rem;
        font-size: 0.82rem;
        color: #345;
        line-height: 1.45;
      }
      .medal {
        font-weight: 700;
        padding: 0.05rem 0.35rem;
        border-radius: 4px;
      }
      .medal.bronze,
      .stat.bronze {
        color: #a85a24;
        background: #f8ebe0;
      }
      .medal.silver,
      .stat.silver {
        color: #5a6570;
        background: #e8ecef;
      }
      .medal.gold,
      .stat.gold {
        color: #8a6a00;
        background: #f7efc8;
      }
      .stat-row {
        display: flex;
        flex-wrap: wrap;
        gap: 0.45rem;
        margin-bottom: 0.65rem;
      }
      .stat {
        font-size: 0.78rem;
        font-weight: 600;
        padding: 0.25rem 0.55rem;
        border-radius: 999px;
        background: #eef4f8;
        color: #345;
      }
      .tabs {
        display: flex;
        gap: 0.35rem;
        margin-bottom: 0.55rem;
      }
      .tabs button {
        border: 1px solid #c5dced;
        background: #fff;
        border-radius: 8px;
        padding: 0.3rem 0.7rem;
        font-size: 0.8rem;
        font-weight: 600;
        color: #3a5568;
        cursor: pointer;
      }
      .tabs button.active {
        background: #16384f;
        border-color: #16384f;
        color: #fff;
      }
      .note {
        margin: 0.5rem 0 0;
        font-size: 0.75rem;
        color: var(--tb-muted, #5a6b7a);
      }
    `,
  ],
})
export class NdMedalProgressionComponent implements OnChanges {
  @Input() filters!: NdFilters;
  @Input() districtId: number | null = null;
  @Input() districtName: string | null = null;
  /** Year to open with (e.g. the TBMP year tab the user clicked from). */
  @Input() initialYear: number | null = null;

  readonly years = [2025, 2024];
  year = 2025;
  prevYear = 2024;
  tab: 'prev' | 'curr' = 'prev';
  loading = false;
  error = '';
  summary: any = null;
  prevRows: any[] = [];
  currRows: any[] = [];

  readonly prevColumns: NdColumn[] = [
    { key: 'gpName', label: 'GP Name' },
    { key: 'blockName', label: 'Block' },
    { key: 'previousMedal', label: 'Prev. year medal' },
    { key: 'yearsQualifiedLabel', label: 'Years qualified' },
    { key: 'currentMedal', label: 'Medal in selected year' },
  ];

  readonly currColumns: NdColumn[] = [
    { key: 'gpName', label: 'GP Name' },
    { key: 'blockName', label: 'Block' },
    { key: 'yearsQualifiedLabel', label: 'Years qualified' },
    { key: 'consecutiveYears', label: 'Consecutive years', type: 'num' },
    { key: 'currentMedal', label: 'Medal' },
    { key: 'previousMedal', label: 'Prev. year medal' },
  ];

  constructor(private api: NewDashboardService) {}

  ngOnChanges(changes: SimpleChanges) {
    if (changes['filters'] || changes['districtId'] || changes['initialYear']) {
      const to = Number(this.filters?.toYear) || new Date().getFullYear();
      const want = Number(this.initialYear) || 0;
      // Prefer the requested year, else TBMP years 2025/2024 inside the selected range
      const pick = want
        ? this.years.find((y) => y <= Math.max(want, 2024)) || 2024
        : this.years.find((y) => y <= to) || 2025;
      if (!this.years.includes(this.year) || changes['filters'] || changes['initialYear']) this.year = pick;
      this.prevYear = this.year - 1;
      this.load();
    }
  }

  selectYear(y: number) {
    if (y === this.year) return;
    this.year = y;
    this.prevYear = y - 1;
    this.load();
  }

  load() {
    if (!this.districtId || !this.filters) {
      this.prevRows = [];
      this.currRows = [];
      this.summary = null;
      return;
    }
    this.loading = true;
    this.error = '';
    this.api.medalProgression(this.filters, this.year).subscribe({
      next: (res) => {
        this.loading = false;
        const d = res.data;
        this.prevYear = d.prevYear;
        this.districtName = d.districtName || this.districtName;
        this.summary = d.summary;
        this.prevRows = (d.previousYearRows || []).map((r: any) => ({
          ...r,
          previousMedal: this.labelMedal(r.previousMedal),
          currentMedal: this.labelMedal(r.currentMedal),
        }));
        this.currRows = (d.currentYearRows || []).map((r: any) => ({
          ...r,
          previousMedal: this.labelMedal(r.previousMedal),
          currentMedal: this.labelMedal(r.currentMedal),
        }));
      },
      error: (err) => {
        this.loading = false;
        this.prevRows = [];
        this.currRows = [];
        this.summary = null;
        this.error = err?.error?.message || 'Could not load previous-year qualified GPs.';
      },
    });
  }

  private labelMedal(m: string): string {
    const v = String(m || '').toUpperCase();
    if (v === 'BRONZE') return 'Bronze';
    if (v === 'SILVER') return 'Silver';
    if (v === 'GOLD') return 'Gold';
    return '—';
  }
}
