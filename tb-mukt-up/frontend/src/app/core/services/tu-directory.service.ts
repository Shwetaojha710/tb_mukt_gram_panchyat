import { Injectable } from '@angular/core';
import { ApiService } from './api.service';

export interface TuDirectoryMeta {
  years: number[];
  availableYears: number[];
  defaultYear: number;
  scopedDistrict: string | null;
}

export interface TuDistrictSummary {
  name: string;
  tuCount: number;
  annualTarget: number;
}

export interface TuDirectorySummary {
  year: number;
  available: boolean;
  source?: string | null;
  totalDistricts: number;
  totalTus: number;
  totalAnnualTarget: number;
  districts: TuDistrictSummary[];
  message?: string;
}

export interface TuDirectoryDetail {
  year: number;
  district: string;
  tuCount: number;
  annualTarget: number;
  tus: { name: string; annualTarget: number }[];
}

export type TbmpCell = string | number | null;

export interface TbmpYearSheet {
  name: string;
  title: string | null;
  headers: string[];
  rows: TbmpCell[][];
  /** dbo.District ID for each row (null for total / unmatched rows). */
  districtIds?: (number | null)[];
}

export interface TbmpYearSheetMeta {
  index: number;
  name: string;
  title: string | null;
}

export interface TbmpYearDataResponse {
  year: number;
  label: string;
  availableYears: number[];
  scopedDistrict: string | null;
  sheets: TbmpYearSheetMeta[];
  sheetIndex: number;
  sheet: TbmpYearSheet | null;
}

@Injectable({ providedIn: 'root' })
export class TuDirectoryService {
  constructor(private api: ApiService) {}

  meta() {
    return this.api.get<{ success: boolean; data: TuDirectoryMeta }>('/tu-directory/meta');
  }

  summary(year: number, q?: string) {
    const qs = new URLSearchParams({ year: String(year) });
    if (q?.trim()) qs.set('q', q.trim());
    return this.api.get<{ success: boolean; data: TuDirectorySummary }>(
      `/tu-directory/summary?${qs.toString()}`
    );
  }

  district(year: number, district: string) {
    const qs = new URLSearchParams({ year: String(year), district });
    return this.api.get<{ success: boolean; data: TuDirectoryDetail }>(
      `/tu-directory/district?${qs.toString()}`
    );
  }

  yearData(year: number, sheet?: number, q?: string, district?: string | null) {
    const qs = new URLSearchParams({ year: String(year) });
    if (sheet != null) qs.set('sheet', String(sheet));
    if (q?.trim()) qs.set('q', q.trim());
    if (district?.trim()) qs.set('district', district.trim());
    return this.api.get<{ success: boolean; data: TbmpYearDataResponse }>(
      `/tu-directory/year-data?${qs.toString()}`
    );
  }

  exportYearData(year: number, sheet?: number, q?: string) {
    const qs = new URLSearchParams({ year: String(year) });
    if (sheet != null) qs.set('sheet', String(sheet));
    if (q?.trim()) qs.set('q', q.trim());
    return this.api.get<Blob>(`/tu-directory/year-data/export?${qs.toString()}`, {
      responseType: 'blob' as 'json',
    });
  }
}
