import { Component, Input, OnChanges, SimpleChanges } from '@angular/core';
import { CommonModule } from '@angular/common';
import { TbmpCell, TbmpYearSheet, TuDirectoryService } from '../../../core/services/tu-directory.service';
import { NdColumn, NdFilters } from '../../new-dashboard.models';
import { NdDataTableComponent } from '../nd-data-table/nd-data-table.component';
import { NdMedalProgressionComponent } from '../nd-medal-progression/nd-medal-progression.component';

type TbmpField = 'name' | 'totalGps' | 'claims' | 'qualifiedGps' | 'bronze' | 'silver' | 'gold';

/** Map an Excel header to a fixed field (same rules as the Year wise TBMP Data page). */
function fieldFor(header: string): TbmpField | null {
  const h = String(header || '').trim().toLowerCase();
  if (!h || h === '%' || h.startsWith('%') || h.startsWith('s. no') || h.startsWith('s no')) return null;
  if (h.includes('bronze')) return 'bronze';
  if (h.includes('silver')) return 'silver';
  if (h.includes('gold')) return 'gold';
  if (h.includes('claim')) return 'claims';
  if (h.includes('after verification') || (h.includes('qualified') && h.includes('panchayat'))) return 'qualifiedGps';
  if ((h.includes('total') && h.includes('panchayat')) || (h.includes('no of') && h.includes('gram panchayat'))) {
    return 'totalGps';
  }
  if (h.includes('district')) return 'name';
  return null;
}

const COLUMN_LABELS: Record<TbmpField, string> = {
  name: 'District',
  totalGps: 'Total GPs',
  claims: 'Claims submitted',
  qualifiedGps: 'Qualified GPs',
  bronze: 'Bronze',
  silver: 'Silver',
  gold: 'Gold',
};

const COLUMN_ORDER: TbmpField[] = ['name', 'totalGps', 'claims', 'qualifiedGps', 'bronze', 'silver', 'gold'];

const isTotalRow = (row: TbmpCell[]) =>
  row.some((c) => {
    const t = String(c ?? '').trim().toLowerCase();
    return t === 'uttar pradesh' || t.startsWith('total');
  });

/**
 * Year-wise TBMP (2025 / 2024 / 2023) district figures shown on the dashboard drilldown.
 * Role scope is enforced by the backend (District / Block / Tehsil logins only see their district);
 * `district` narrows a State / Division user to the district they drilled into.
 */
@Component({
  selector: 'app-nd-tbmp-year',
  standalone: true,
  imports: [CommonModule, NdDataTableComponent, NdMedalProgressionComponent],
  template: `
    <div class="panel">
      <div class="panel-title-row">
        <div>
          <h2>Year wise TBMP Data — District-wise</h2>
          <p class="subhint">{{ label || 'TB Mukt Panchayat verified status' }}<span *ngIf="scopeText"> · {{ scopeText }}</span></p>
        </div>
        <div class="tbmp-years" role="tablist" aria-label="TBMP year" *ngIf="years.length > 1">
          <button
            *ngFor="let y of years"
            type="button"
            role="tab"
            class="tbmp-year"
            [class.active]="y === year"
            [attr.aria-selected]="y === year"
            (click)="selectYear(y)"
          >
            {{ y }}
          </button>
        </div>
        <span class="tbmp-year-chip" *ngIf="years.length === 1">Year {{ year }}</span>
      </div>
      <p class="tbmp-empty" *ngIf="!year">
        Year wise TBMP data is available only for {{ allYears.join(', ') }}. Select a period in one of these years
        (From / To filter) to see it here.
      </p>
      <app-nd-data-table
        *ngIf="year"
        [columns]="columns"
        [rows]="rows"
        [loading]="loading"
        [error]="error"
        [pageSize]="10"
        sortBy="name"
        [resetKey]="year + '|' + (district || '')"
        searchPlaceholder="Search district…"
        [exportName]="'tbmp-year-data-' + year"
        [emptyText]="'No TBMP data for ' + year + ' in this view.'"
        [clickable]="!!filters"
        [rowClass]="rowClassFn"
        (rowClick)="openDistrict($event)"
        (retry)="load()"
      ></app-nd-data-table>
      <p class="subhint tbmp-click-hint" *ngIf="year && filters && !selected">
        Click a district to see its GP-wise qualified list with Bronze / Silver / Gold (2024, 2025) below.
      </p>
      <p class="tbmp-total" *ngIf="year && total as t">
        Uttar Pradesh total ({{ year }}): {{ t.totalGps | number }} GPs
        <ng-container *ngIf="t.claims != null"> · {{ t.claims | number }} claims</ng-container>
        · {{ t.qualifiedGps | number }} qualified
        <ng-container *ngIf="t.bronze != null"> · Bronze {{ t.bronze | number }}</ng-container>
        <ng-container *ngIf="t.silver != null"> · Silver {{ t.silver | number }}</ng-container>
        <ng-container *ngIf="t.gold != null"> · Gold {{ t.gold | number }}</ng-container>
      </p>
      <p class="subhint tbmp-note" *ngIf="level !== 'state'">
        Source Excel has district-level figures only; block / GP split is not available in the TBMP year files.
      </p>
    </div>

    <div class="tbmp-gp" *ngIf="selected as sel">
      <div class="tbmp-gp-head">
        <div>
          <strong>{{ sel.name }}</strong> — Excel {{ year }}:
          <ng-container *ngIf="sel.totalGps != null">{{ sel.totalGps | number }} GPs</ng-container>
          <ng-container *ngIf="sel.claims != null"> · {{ sel.claims | number }} claims</ng-container>
          <ng-container *ngIf="sel.qualifiedGps != null"> · {{ sel.qualifiedGps | number }} qualified</ng-container>
          <ng-container *ngIf="sel.bronze != null"> · Bronze {{ sel.bronze | number }}</ng-container>
          <ng-container *ngIf="sel.silver != null"> · Silver {{ sel.silver | number }}</ng-container>
          <ng-container *ngIf="sel.gold != null"> · Gold {{ sel.gold | number }}</ng-container>
        </div>
        <button type="button" class="tbmp-gp-close" (click)="selected = null">Close</button>
      </div>
      <p class="tbmp-empty" *ngIf="!sel.districtId">
        "{{ sel.name }}" could not be matched to a district in the database, so the GP list is not available.
      </p>
      <app-nd-medal-progression
        *ngIf="sel.districtId"
        [filters]="gpFilters!"
        [districtId]="sel.districtId"
        [districtName]="sel.name"
        [initialYear]="year"
      ></app-nd-medal-progression>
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
        min-width: 0;
      }
      .panel h2 {
        margin: 0;
        font-size: 0.95rem;
        color: var(--tb-blue-deep, #0b3954);
      }
      .subhint {
        margin: 0.15rem 0 0;
        color: var(--tb-muted, #5b6b78);
      }
      .panel-title-row {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        gap: 0.75rem;
        flex-wrap: wrap;
        margin-bottom: 0.55rem;
      }
      .tbmp-years {
        display: inline-flex;
        gap: 0.25rem;
        background: #eef4f9;
        border-radius: 10px;
        padding: 0.2rem;
      }
      .tbmp-year {
        border: 0;
        background: transparent;
        padding: 0.3rem 0.8rem;
        border-radius: 8px;
        font-weight: 600;
        color: #234;
      }
      .tbmp-year.active {
        background: #0b3954;
        color: #fff;
      }
      .tbmp-year-chip {
        background: #0b3954;
        color: #fff;
        border-radius: 8px;
        padding: 0.3rem 0.8rem;
        font-weight: 600;
        font-size: 0.85rem;
      }
      .tbmp-empty {
        margin: 0.25rem 0 0;
        padding: 0.7rem 0.8rem;
        background: #f3f7fb;
        border: 1px dashed #c9d6e2;
        border-radius: 8px;
        color: #445;
      }
      .tbmp-total {
        margin: 0.55rem 0 0;
        font-size: 0.85rem;
        color: #234;
      }
      .tbmp-note,
      .tbmp-click-hint {
        margin-top: 0.4rem;
      }
      .tbmp-gp {
        margin-top: 0.75rem;
      }
      .tbmp-gp-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 0.75rem;
        flex-wrap: wrap;
        margin-bottom: 0.5rem;
        padding: 0.55rem 0.8rem;
        background: #eef4f9;
        border-radius: 10px;
        font-size: 0.86rem;
        color: #234;
      }
      .tbmp-gp-close {
        border: 1px solid #c5dced;
        background: #fff;
        border-radius: 8px;
        padding: 0.25rem 0.7rem;
        font-weight: 600;
        cursor: pointer;
      }
    `,
  ],
})
export class NdTbmpYearComponent implements OnChanges {
  /** Dashboard level (state / district / block). */
  @Input() level: string | null = null;
  /** District name from the dashboard scope; null = all districts the login can see. */
  @Input() district: string | null = null;

  /** Dashboard From / To filter years — the card follows these. */
  @Input() fromYear: number | null = null;
  @Input() toYear: number | null = null;
  /** Dashboard filters; when set, district rows are clickable and open the GP-wise medal list. */
  @Input() filters: NdFilters | null = null;

  selected: any = null;
  gpFilters: NdFilters | null = null;
  readonly rowClassFn = (row: any) => (this.selected && row.districtId === this.selected.districtId ? 'row-active' : '');

  /** Years that have TBMP Excel data. */
  readonly allYears = [2025, 2024, 2023];
  /** TBMP years inside the selected From–To range (newest first). */
  years: number[] = [];
  /** Year shown; 0 = selected period has no TBMP year data. */
  year = 0;
  loading = false;
  error = '';
  label = '';
  columns: NdColumn[] = [];
  rows: any[] = [];
  total: {
    totalGps?: number | null;
    claims?: number | null;
    qualifiedGps?: number | null;
    bronze?: number | null;
    silver?: number | null;
    gold?: number | null;
  } | null = null;

  constructor(private tu: TuDirectoryService) {}

  ngOnChanges(changes: SimpleChanges) {
    if (changes['fromYear'] || changes['toYear']) {
      const to = Number(this.toYear) || new Date().getFullYear();
      const from = Math.min(Number(this.fromYear) || to, to);
      this.years = this.allYears.filter((y) => y >= from && y <= to);
      // Default to the To-year (latest in range); keep current pick if still in range.
      if (!this.years.includes(this.year)) this.year = this.years[0] || 0;
    }
    if (changes['district'] || changes['level'] || changes['fromYear'] || changes['toYear']) {
      this.selected = null;
      this.load();
    }
  }

  openDistrict(row: any) {
    if (!this.filters || !row) return;
    this.gpFilters = { ...this.filters, districtId: row.districtId ?? null, blockId: null, gpId: null };
    this.selected = { ...row };
  }

  get scopeText(): string {
    return this.district ? this.district : this.level === 'state' ? 'All districts' : '';
  }

  selectYear(y: number) {
    if (y === this.year) return;
    this.year = y;
    this.selected = null;
    this.load();
  }

  load() {
    if (!this.year) {
      this.loading = false;
      this.error = '';
      this.rows = [];
      this.total = null;
      this.label = '';
      return;
    }
    this.loading = true;
    this.error = '';
    const district = this.level === 'state' ? null : this.district;
    this.tu.yearData(this.year, undefined, undefined, district).subscribe({
      next: (res) => {
        this.loading = false;
        this.label = res.data.label || '';
        this.build(res.data.sheet);
      },
      error: (err) => {
        this.loading = false;
        this.rows = [];
        this.total = null;
        this.error = err?.error?.message || 'Could not load year-wise TBMP data.';
      },
    });
  }

  private build(sheet: TbmpYearSheet | null) {
    if (!sheet) {
      this.columns = [];
      this.rows = [];
      this.total = null;
      return;
    }
    const map = new Map<TbmpField, number>();
    sheet.headers.forEach((h, i) => {
      const f = fieldFor(h);
      if (f && !map.has(f)) map.set(f, i);
    });
    const fields = COLUMN_ORDER.filter((f) => map.has(f));
    const toRow = (r: TbmpCell[], idx: number) => {
      const o: Record<string, any> = { districtId: sheet.districtIds?.[idx] ?? null };
      fields.forEach((f) => {
        const v = r[map.get(f)!];
        o[f] = f === 'name' ? String(v ?? '').trim() : v == null || v === '' ? null : Number(v);
      });
      if (o['totalGps'] && o['qualifiedGps'] != null) {
        o['qualifiedPct'] = Math.round((o['qualifiedGps'] / o['totalGps']) * 1000) / 10;
      }
      return o;
    };

    const cols: NdColumn[] = fields.map((f) =>
      f === 'name' ? { key: f, label: COLUMN_LABELS[f] } : { key: f, label: COLUMN_LABELS[f], type: 'num' }
    );
    if (map.has('totalGps') && map.has('qualifiedGps')) {
      const at = cols.findIndex((c) => c.key === 'qualifiedGps') + 1;
      cols.splice(at, 0, { key: 'qualifiedPct', label: '% Qualified', type: 'pct' });
    }
    this.columns = cols;

    const totalIdx = sheet.rows.findIndex(isTotalRow);
    this.total =
      this.level === 'state' && !this.district && totalIdx >= 0 ? toRow(sheet.rows[totalIdx], totalIdx) : null;
    this.rows = sheet.rows.map((r, i) => (isTotalRow(r) ? null : toRow(r, i))).filter((r) => r != null);
  }
}
