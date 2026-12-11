const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const { query } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');

const DATA_DIR = path.join(__dirname, '..', '..', 'data', 'tu-directory');
const YEAR_DATA_FILE = path.join(__dirname, '..', '..', 'data', 'tbmp-year-data.json');
const ALLOWED_YEARS = [2024, 2025, 2026];
const TBMP_YEARS = [2025, 2024, 2023];

const cache = new Map();
let yearBooksCache = null;

/** Canonical district key for matching dbo.District names to Excel sheet names (without changing stored names). */
const DISTRICT_ALIASES = {
  ambedkarngar: 'ambedkarnagar',
  ambedkarnagar: 'ambedkarnagar',
  amroha: 'amroha',
  jpnagar: 'amroha',
  jyotibaphulenagar: 'amroha',
  badaun: 'budaun',
  budaun: 'budaun',
  bagpat: 'baghpat',
  baghpat: 'baghpat',
  bhadohi: 'bhadohi',
  santravidasnagar: 'bhadohi',
  bulandsahar: 'bulandshahr',
  bulandshahar: 'bulandshahr',
  bulandshahr: 'bulandshahr',
  farukhabad: 'farrukhabad',
  farrukhabad: 'farrukhabad',
  gbnagar: 'gautambuddhanagar',
  gautambudhnagar: 'gautambuddhanagar',
  gautambuddhanagar: 'gautambuddhanagar',
  harpur: 'hapur',
  hapur: 'hapur',
  kasganj: 'kasganj',
  kanshiramnagar: 'kasganj',
  kheri: 'lakhimpurkheri',
  lakhimpurkheri: 'lakhimpurkheri',
  raibareily: 'raebareli',
  raebareli: 'raebareli',
  santkabirnagar: 'santkabirnagar',
  shrawasti: 'shravasti',
  shravasti: 'shravasti',
};

function districtKey(name) {
  const clean = String(name || '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  return DISTRICT_ALIASES[clean] || clean;
}

function loadYearBooks() {
  if (yearBooksCache) return yearBooksCache;
  if (!fs.existsSync(YEAR_DATA_FILE)) return [];
  yearBooksCache = JSON.parse(fs.readFileSync(YEAR_DATA_FILE, 'utf8'));
  return yearBooksCache;
}

function isTotalRow(row) {
  return (row || []).some((cell) => {
    const t = String(cell ?? '').trim().toLowerCase();
    return t === 'uttar pradesh' || t.startsWith('total');
  });
}

function findDistrictCol(headers = []) {
  const idx = headers.findIndex((h) => {
    const l = String(h || '').trim().toLowerCase();
    return (
      (l.includes('district') && !l.includes('panchayat') && !l.includes('claim')) ||
      l === 'name of district' ||
      l === 'name of the district' ||
      l === 'district name'
    );
  });
  return idx >= 0 ? idx : 1;
}

function listAvailableYears() {
  if (!fs.existsSync(DATA_DIR)) return [];
  return fs
    .readdirSync(DATA_DIR)
    .map((f) => {
      const m = /^(\d{4})\.json$/i.exec(f);
      return m ? Number(m[1]) : null;
    })
    .filter((y) => y != null && ALLOWED_YEARS.includes(y))
    .sort((a, b) => b - a);
}

function loadYear(year) {
  const y = Number(year);
  if (!ALLOWED_YEARS.includes(y)) {
    throw new AppError(`Year must be one of ${ALLOWED_YEARS.join(', ')}`, 400);
  }
  if (cache.has(y)) return cache.get(y);

  const file = path.join(DATA_DIR, `${y}.json`);
  if (!fs.existsSync(file)) {
    return null;
  }
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  cache.set(y, data);
  return data;
}

async function resolveScopedDistrictName(user) {
  const role = String(user?.role || '').toUpperCase();
  if (!['DISTRICT', 'TEHSIL', 'BLOCK'].includes(role)) return null;
  const districtId = Number(user.districtId);
  if (Number.isFinite(districtId) && districtId > 0) {
    const res = await query(
      `
      SELECT TOP 1 DistrictName AS name
      FROM dbo.District
      WHERE PK_UniqueID = @districtId AND ISNULL(IsDeleted, 0) = 0
      `,
      { districtId }
    );
    if (res.recordset[0]?.name) return res.recordset[0].name;
  }
  if (user.districtName) return String(user.districtName).trim() || null;
  throw new AppError('No district assigned to your account', 403);
}

function filterDistricts(districts, scopedName, districtFilter) {
  let list = districts || [];
  if (scopedName) {
    const needle = scopedName.toLowerCase();
    list = list.filter((d) => String(d.name).toLowerCase() === needle);
  } else if (districtFilter) {
    const needle = String(districtFilter).trim().toLowerCase();
    list = list.filter((d) => String(d.name).toLowerCase().includes(needle));
  }
  return list;
}

/** Years menu + which files exist (2024/2026 may be empty until imported). */
async function getMeta(user) {
  const available = listAvailableYears();
  return {
    years: ALLOWED_YEARS,
    availableYears: available,
    defaultYear: available.includes(2025) ? 2025 : available[0] || 2025,
    scopedDistrict: await resolveScopedDistrictName(user),
  };
}

/**
 * District summary for a year (no TU rows — keeps payload small).
 * Optional q = district name search.
 */
async function getSummary(user, { year, q } = {}) {
  const meta = await getMeta(user);
  const y = Number(year) || meta.defaultYear;
  const data = loadYear(y);
  if (!data) {
    return {
      year: y,
      available: false,
      totalDistricts: 0,
      totalTus: 0,
      totalAnnualTarget: 0,
      districts: [],
      message: `No TU directory data for ${y} yet.`,
    };
  }

  const districts = filterDistricts(data.districts, meta.scopedDistrict, q).map((d) => ({
    name: d.name,
    tuCount: d.tuCount,
    annualTarget: d.annualTarget,
  }));

  return {
    year: y,
    available: true,
    source: data.source || null,
    totalDistricts: districts.length,
    totalTus: districts.reduce((s, d) => s + d.tuCount, 0),
    totalAnnualTarget: districts.reduce((s, d) => s + d.annualTarget, 0),
    districts,
  };
}

/** TU list for one district in a year. */
async function getDistrictDetail(user, { year, district } = {}) {
  const meta = await getMeta(user);
  const y = Number(year) || meta.defaultYear;
  const name = String(district || '').trim();
  if (!name) throw new AppError('district is required', 400);

  const data = loadYear(y);
  if (!data) throw new AppError(`No TU directory data for ${y}`, 404);

  if (meta.scopedDistrict && meta.scopedDistrict.toLowerCase() !== name.toLowerCase()) {
    throw new AppError('Not allowed to view another district', 403);
  }

  const row = (data.districts || []).find(
    (d) => String(d.name).toLowerCase() === name.toLowerCase()
  );
  if (!row) throw new AppError(`District not found: ${name}`, 404);

  return {
    year: y,
    district: row.name,
    tuCount: row.tuCount,
    annualTarget: row.annualTarget,
    tus: row.tus || [],
  };
}

/**
 * Year-wise TBMP Data (2023, 2024, 2025) with strict year separation,
 * alphabetical district sorting, and backend role-based district scoping.
 */
async function getYearData(user, { year, sheet, q, district } = {}) {
  const books = loadYearBooks();
  const availableYears = books.map((b) => b.year).sort((a, b) => b - a);
  const requestedYear = year != null && year !== '' ? Number(year) : availableYears[0] || 2025;
  if (!TBMP_YEARS.includes(requestedYear)) {
    throw new AppError(`Year must be one of ${TBMP_YEARS.join(', ')}`, 400);
  }

  const book = books.find((b) => b.year === requestedYear);
  if (!book) {
    return {
      year: requestedYear,
      label: `TBMP Data ${requestedYear}`,
      availableYears,
      scopedDistrict: await resolveScopedDistrictName(user),
      sheets: [],
      sheetIndex: 0,
      sheet: null,
    };
  }

  const scopedDistrict = await resolveScopedDistrictName(user);
  const sheetsMeta = book.sheets.map((s, idx) => ({ index: idx, name: s.name, title: s.title }));
  const defaultIdx = book.sheets.findIndex((s) => s.name === 'Final Sheet of Qualified GP');
  const rawIdx = sheet != null && sheet !== '' ? Number(sheet) : defaultIdx >= 0 ? defaultIdx : 0;
  const sheetIndex = Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < book.sheets.length ? rawIdx : 0;
  const srcSheet = book.sheets[sheetIndex];
  const dCol = findDistrictCol(srcSheet.headers);

  let rows = srcSheet.rows.map((r) => r.slice());
  if (scopedDistrict) {
    const targetKey = districtKey(scopedDistrict);
    rows = rows.filter((r) => !isTotalRow(r) && districtKey(r[dCol]) === targetKey);
  } else if (district != null && String(district).trim()) {
    // Optional drilldown filter (e.g. dashboard state user opened one district).
    // Role scope above always wins; this only narrows unscoped (STATE/DIVISION) users.
    const targetKey = districtKey(district);
    rows = rows.filter((r) => !isTotalRow(r) && districtKey(r[dCol]) === targetKey);
  }

  const search = String(q || '').trim().toLowerCase();
  if (search) {
    rows = rows.filter((r) => r.some((cell) => String(cell ?? '').toLowerCase().includes(search)));
  }

  // Keep total row(s) at top and ensure remaining district rows are sorted alphabetically
  const totals = rows.filter((r) => isTotalRow(r));
  const districts = rows
    .filter((r) => !isTotalRow(r))
    .sort((a, b) =>
      String(a[dCol] ?? '')
        .trim()
        .localeCompare(String(b[dCol] ?? '').trim(), 'en', { sensitivity: 'base' })
    );
  districts.forEach((r, idx) => {
    r[0] = idx + 1;
  });

  const masterRes = await query(
    `SELECT PK_UniqueID AS id, DistrictName AS name FROM dbo.District WHERE ISNULL(IsDeleted, 0) = 0`
  );
  const idByKey = new Map();
  (masterRes.recordset || []).forEach((d) => idByKey.set(districtKey(d.name), d.id));
  const allRows = [...totals, ...districts];
  const districtIds = allRows.map((r) => (isTotalRow(r) ? null : idByKey.get(districtKey(r[dCol])) ?? null));

  return {
    year: book.year,
    label: book.label,
    availableYears,
    scopedDistrict,
    sheets: sheetsMeta,
    sheetIndex,
    sheet: {
      name: srcSheet.name,
      title: srcSheet.title,
      headers: srcSheet.headers,
      rows: allRows,
      districtIds,
    },
  };
}

async function exportYearDataWorkbook(user, { year, sheet, q } = {}) {
  const data = await getYearData(user, { year, sheet, q });
  const wb = new ExcelJS.Workbook();
  wb.creator = 'TB Mukt UP';
  wb.created = new Date();

  const sheetTitle = `TBMP ${data.year}`.slice(0, 31);
  const ws = wb.addWorksheet(sheetTitle);
  const s = data.sheet;
  if (s) {
    ws.addRow(s.headers);
    ws.getRow(1).font = { bold: true };
    (s.rows || []).forEach((r) => ws.addRow(r));
    ws.views = [{ state: 'frozen', ySplit: 1 }];
  }
  return wb.xlsx.writeBuffer();
}

module.exports = {
  getMeta,
  getSummary,
  getDistrictDetail,
  getYearData,
  exportYearDataWorkbook,
  ALLOWED_YEARS,
};
