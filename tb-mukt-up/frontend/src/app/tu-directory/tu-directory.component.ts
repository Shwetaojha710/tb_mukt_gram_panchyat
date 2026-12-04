import { Component, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  TbmpCell,
  TbmpYearDataResponse,
  TbmpYearSheet,
  TbmpYearSheetMeta,
  TuDirectoryService,
} from '../core/services/tu-directory.service';
import { NotifyService } from '../core/services/notify.service';

@Component({
  selector: 'app-tu-directory',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './tu-directory.component.html',
  styleUrl: './tu-directory.component.scss',
})
export class TuDirectoryComponent implements OnInit {
  readonly years = [2025, 2024, 2023];
  readonly pageSize = 20;

  year = 2025;
  sheetIndex: number | undefined = undefined;
  query = '';
  page = 1;
  loading = false;
  exporting = false;
  error = '';

  label = '';
  scopedDistrict: string | null = null;
  sheets: TbmpYearSheetMeta[] = [];
  sheet: TbmpYearSheet | null = null;

  constructor(
    private tuService: TuDirectoryService,
    private notify: NotifyService
  ) {}

  ngOnInit() {
    this.loadData();
  }

  loadData() {
    this.loading = true;
    this.error = '';
    this.tuService.yearData(this.year, this.sheetIndex).subscribe({
      next: (res) => {
        const d: TbmpYearDataResponse = res.data;
        this.label = d.label;
        this.scopedDistrict = d.scopedDistrict;
        this.sheets = d.sheets || [];
        this.sheetIndex = d.sheetIndex;
        this.sheet = d.sheet;
        this.page = 1;
        this.loading = false;
      },
      error: (err) => {
        this.loading = false;
        this.sheet = null;
        this.error = err?.error?.message || 'Failed to load year-wise TBMP data.';
        this.notify.fromHttpError(err, this.error);
      },
    });
  }

  /** Skip unnamed Excel helper columns so the table stays readable. */
  get columns(): number[] {
    const headers = this.sheet?.headers ?? [];
    const named = headers.map((h, i) => (h.trim() ? i : -1)).filter((i) => i >= 0);
    return named.length ? named : headers.map((_, i) => i);
  }

  get filteredRows(): TbmpCell[][] {
    const list = this.sheet?.rows ?? [];
    const q = this.query.trim().toLowerCase();
    if (!q) return list;
    return list.filter((row) => row.some((cell) => String(cell ?? '').toLowerCase().includes(q)));
  }

  get totalRows(): number {
    return this.filteredRows.length;
  }

  get totalPages(): number {
    return Math.max(1, Math.ceil(this.totalRows / this.pageSize));
  }

  get pageRows(): TbmpCell[][] {
    const start = (this.page - 1) * this.pageSize;
    return this.filteredRows.slice(start, start + this.pageSize);
  }

  /** Compact page buttons around current page (max 5). */
  get pageNumbers(): number[] {
    const total = this.totalPages;
    if (total <= 5) return Array.from({ length: total }, (_, i) => i + 1);
    let start = Math.max(1, this.page - 2);
    let end = Math.min(total, start + 4);
    start = Math.max(1, end - 4);
    return Array.from({ length: end - start + 1 }, (_, i) => start + i);
  }

  selectYear(year: number) {
    if (this.year === year) return;
    this.year = year;
    this.sheetIndex = undefined;
    this.query = '';
    this.page = 1;
    this.loadData();
  }

  selectSheet(index: number) {
    this.sheetIndex = Number(index) || 0;
    this.query = '';
    this.page = 1;
    this.loadData();
  }

  onSearch(value: string) {
    this.query = value;
    this.page = 1;
  }

  goToPage(p: number) {
    if (p < 1 || p > this.totalPages || p === this.page) return;
    this.page = p;
  }

  prevPage() {
    this.goToPage(this.page - 1);
  }

  nextPage() {
    this.goToPage(this.page + 1);
  }

  exportExcel() {
    if (this.exporting) return;
    this.exporting = true;
    this.tuService.exportYearData(this.year, this.sheetIndex, this.query).subscribe({
      next: (blob: Blob) => {
        this.exporting = false;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `tbmp-year-data-${this.year}.xlsx`;
        a.click();
        URL.revokeObjectURL(url);
        this.notify.success(`Exported ${this.year} TBMP data to Excel`);
      },
      error: (err: any) => {
        this.exporting = false;
        this.notify.fromHttpError(err, 'Could not export Excel');
      },
    });
  }

  sheetLabel(name: string): string {
    const labels: Record<string, string> = {
      'Final Sheet of Qualified GP': 'Qualified GPs',
      '% wise TBMP Data': 'Percent of GPs',
      'In Increasing order': 'Percent wise (Alt 1)',
      'Decreased order': 'Percent wise (Alt 2)',
      'Qualified GPs': 'Qualified GPs',
      Sheet1: 'District list',
    };
    return labels[name] || name;
  }

  headerLabel(header: string): string {
    const h = header.trim().toLowerCase();
    if (!h) return '';
    if (h === '%' || h.startsWith('%')) return '% Qualified';
    if (h.startsWith('s. no') || h.startsWith('s no') || h === 's.no') return '#';
    if (h.includes('bronze')) return 'Bronze';
    if (h.includes('silver')) return 'Silver';
    if (h.includes('gold')) return 'Gold';
    if (h.includes('claim')) return 'Claims submitted';
    if (h.includes('after verification') || (h.includes('qualified') && h.includes('panchayat'))) {
      return 'Qualified GPs';
    }
    if (
      (h.includes('total') && h.includes('panchayat')) ||
      (h.includes('no of') && h.includes('gram panchayat')) ||
      (h.includes('number of') &&
        h.includes('panchayat') &&
        h.includes('district') &&
        !h.includes('claim') &&
        !h.includes('qualified') &&
        !h.includes('mukt'))
    ) {
      return 'Total GPs';
    }
    if (h.includes('district') || h.includes('name of the district') || h.includes('district name')) {
      return 'District';
    }
    return header;
  }

  isTotal(row: TbmpCell[]): boolean {
    return row.some((cell) => {
      const text = String(cell ?? '').trim().toLowerCase();
      return text === 'uttar pradesh' || text.startsWith('total');
    });
  }

  isPercent(header: string): boolean {
    const h = header.trim();
    return h === '%' || h.toLowerCase().startsWith('%');
  }

  cellText(value: TbmpCell, header: string): string {
    if (value == null || value === '') return '—';
    if (typeof value === 'number') {
      if (this.isPercent(header)) {
        return `${value.toLocaleString('en-IN', { maximumFractionDigits: 2, minimumFractionDigits: 2 })}%`;
      }
      if (Number.isInteger(value)) return value.toLocaleString('en-IN');
      return value.toLocaleString('en-IN', { maximumFractionDigits: 2 });
    }
    return value;
  }
}
