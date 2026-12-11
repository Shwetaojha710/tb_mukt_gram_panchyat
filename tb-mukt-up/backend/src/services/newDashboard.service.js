const ExcelJS = require('exceljs');
const { query } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');

/**
 * New dashboard (Dashboard_TBMP_V.2.xlsx) — read-only aggregates.
 * Independent of dashboard.service.js; only SELECTs against existing tables.
 *
 * Per-GP figures are cumulative over the selected reporting period:
 *   Eligible  = TB cases <= 1 per 1,000 population
 *   Qualified = Eligible AND presumptive tests >= 30 per 1,000 population
 *   Tests pending = tests still needed to reach 30 per 1,000 population
 */

const LEVEL_ROLES = {
  state: ['STATE', 'DIVISION'],
  district: ['STATE', 'DIVISION', 'DISTRICT'],
  block: ['STATE', 'DIVISION', 'DISTRICT', 'TEHSIL', 'BLOCK'],
};

const BUCKETS = ['None', '1-10', '11-20', '21-30', '31-50', 'Above 50'];
const AWARDS = ['BRONZE', 'SILVER', 'GOLD', 'NOT_QUALIFIED'];

const ACTION_TYPES = {
  qualified: { where: 'm.qualified = 1', defaultSort: 'gpName' },
  'pending-tests': { where: 'm.pending_gp = 1 AND m.tests_pending > 0', defaultSort: 'testsPending' },
  'zero-case-pending': { where: 'm.eligible = 1 AND m.cases = 0 AND m.tests_pending > 0', defaultSort: 'testsPending' },
  'poshan-pending': { where: 'm.poshan_pending > 0', defaultSort: 'poshanPending' },
};

const ACTION_SORT = {
  gpName: 'm.gp_name',
  blockName: 'm.block_name',
  districtName: 'm.district_name',
  population: 'm.population',
  tests: 'm.tests',
  cases: 'm.cases',
  testsPending: 'm.tests_pending',
  consented: 'm.consented',
  poshanPending: 'm.poshan_pending',
};

function toId(raw, name) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new AppError(`Invalid ${name}`, 400);
  return n;
}

function userScopeId(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parsePeriod(text, name) {
  if (text == null || text === '') return null;
  const match = String(text).match(/^(\d{4})-(\d{1,2})$/);
  const year = match ? Number(match[1]) : 0;
  const month = match ? Number(match[2]) : 0;
  if (year < 2000 || year > 2100 || month < 1 || month > 12) {
    throw new AppError(`Invalid ${name} (expected YYYY-MM)`, 400);
  }
  return { year, month };
}

/** Validates filters and applies the logged-in user's geography (same rules as the existing dashboard). */
function resolveContext(user, filters = {}, { needLevel = true } = {}) {
  const role = String(user.role || '').toUpperCase();

  let districtId = toId(filters.districtId, 'districtId');
  let blockId = toId(filters.blockId ?? filters.tehsilId, 'blockId');
  let gpId = toId(filters.gpId, 'gpId');
  let divisionId = null;

  if (role === 'DIVISION') {
    divisionId = userScopeId(user.divisionId);
  }
  if (role === 'DISTRICT') {
    const scopedDistrictId = userScopeId(user.districtId);
    if (!scopedDistrictId) {
      throw new AppError('No district assigned to your account', 403);
    }
    // Always enforce assigned district; ignore any client-supplied districtId
    districtId = scopedDistrictId;
  }
  if (role === 'TEHSIL' || role === 'BLOCK') {
    const scopedBlockId = userScopeId(user.blockId) || userScopeId(user.tehsilId);
    if (!scopedBlockId) {
      throw new AppError('No block assigned to your account', 403);
    }
    // Always enforce assigned district & block; ignore client overrides
    districtId = userScopeId(user.districtId) || null;
    blockId = scopedBlockId;
  }

  let level = null;
  if (needLevel) {
    const fallback = LEVEL_ROLES.state.includes(role) ? 'state' : role === 'DISTRICT' ? 'district' : 'block';
    level = String(filters.level || fallback).toLowerCase();
    if (!Object.hasOwn(LEVEL_ROLES, level)) throw new AppError('Invalid level (state | district | block)', 400);
    if (!LEVEL_ROLES[level].includes(role)) {
      throw new AppError(`The ${level} view is not available for your role`, 403);
    }
    if (level === 'district' && !districtId) throw new AppError('districtId is required for the district view', 400);
    if (level === 'block' && !blockId) throw new AppError('blockId is required for the block view', 400);
    // State and district views aggregate everything below them
    if (level !== 'block') {
      if (!['TEHSIL', 'BLOCK'].includes(role)) blockId = null;
      gpId = null;
    }
  }

  const now = new Date();
  const to = parsePeriod(filters.dateTo, 'dateTo') || { year: now.getFullYear(), month: now.getMonth() + 1 };
  const from = parsePeriod(filters.dateFrom, 'dateFrom') || { year: to.year, month: 1 };
  if (from.year > to.year || (from.year === to.year && from.month > to.month)) {
    throw new AppError('From period cannot be after To period', 400);
  }

  return { level, divisionId, districtId, blockId, gpId, from, to };
}

/** WITH gp AS (per-GP totals for the period), m AS (gp + derived metrics) */
function buildGpCte(ctx) {
  const where = [
    `e.status = 'SUBMITTED'`,
    `(e.reporting_year > @fromYear OR (e.reporting_year = @fromYear AND e.reporting_month >= @fromMonth))`,
    `(e.reporting_year < @toYear OR (e.reporting_year = @toYear AND e.reporting_month <= @toMonth))`,
  ];
  const params = {
    fromYear: ctx.from.year,
    fromMonth: ctx.from.month,
    toYear: ctx.to.year,
    toMonth: ctx.to.month,
    // Equivalent previous-year period for testing volume comparison (matched by gp_id)
    prevFromYear: ctx.from.year - 1,
    prevFromMonth: ctx.from.month,
    prevToYear: ctx.to.year - 1,
    prevToMonth: ctx.to.month,
  };

  if (ctx.divisionId) {
    where.push('e.division_id = @divisionId');
    params.divisionId = ctx.divisionId;
  }
  if (ctx.districtId) {
    where.push('e.district_id = @districtId');
    params.districtId = ctx.districtId;
  }
  if (ctx.blockId) {
    where.push('e.block_id = @blockId');
    params.blockId = ctx.blockId;
  }
  if (ctx.gpId) {
    where.push('e.gp_id = @gpId');
    params.gpId = ctx.gpId;
  }

  // Same geography filters for previous-year testing aggregate (alias pe)
  const prevWhere = where.map((clause) => clause.replace(/\be\./g, 'pe.'));

  const cte = `
    WITH gp AS (
      SELECT
        e.gp_id,
        MAX(e.gp_name) AS gp_name,
        MAX(e.district_id) AS district_id,
        MAX(e.district_name) AS district_name,
        MAX(e.block_id) AS block_id,
        MAX(e.block_name) AS block_name,
        ISNULL(MAX(e.gp_population), 0) AS population,
        ISNULL(SUM(e.tested_naat), 0) AS tests,
        ISNULL(SUM(e.tb_diagnosed), 0) AS cases,
        ISNULL(SUM(e.poshan_consented), 0) AS consented,
        ISNULL(SUM(e.poshan_received), 0) AS received
      FROM dbo.tb_mukt_entries e
      WHERE ${where.join(' AND ')}
      GROUP BY e.gp_id
    ),
    prev AS (
      SELECT
        pe.gp_id,
        MAX(pe.district_id) AS district_id,
        MAX(pe.block_id) AS block_id,
        ISNULL(SUM(ISNULL(pe.tested_naat, 0)), 0) AS tests_prev
      FROM dbo.tb_mukt_entries pe
      WHERE ${prevWhere
        .join(' AND ')
        .replace(/@fromYear/g, '@prevFromYear')
        .replace(/@fromMonth/g, '@prevFromMonth')
        .replace(/@toYear/g, '@prevToYear')
        .replace(/@toMonth/g, '@prevToMonth')}
      GROUP BY pe.gp_id
    ),
    prev_medals AS (
      SELECT
        q.gp_id,
        MAX(CASE WHEN q.medal = 'SILVER' THEN 1 ELSE 0 END) AS prev_silver,
        MAX(CASE WHEN q.medal = 'GOLD' THEN 1 ELSE 0 END) AS prev_gold
      FROM dbo.tb_mukt_qualification_history q
      INNER JOIN dbo.GramPanchayat gp_m
        ON gp_m.PK_UniqueId = q.gp_id AND ISNULL(gp_m.IsDeleted, 0) = 0
      WHERE q.year >= 2024
        AND q.year < @toYear
        AND q.district_id = gp_m.FK_DistrictID
      GROUP BY q.gp_id
    ),
    calc AS (
      SELECT
        g.*,
        ISNULL(p.tests_prev, 0) AS tests_prev,
        CASE WHEN g.population > 0 THEN CAST(CEILING(g.population * 30 / 1000.0) AS INT) ELSE 0 END AS target,
        CASE WHEN g.population > 0 AND g.cases * 1000.0 <= g.population THEN 1 ELSE 0 END AS eligible,
        CASE WHEN g.consented > g.received THEN g.consented - g.received ELSE 0 END AS poshan_pending,
        CASE WHEN q.medal IN ('BRONZE', 'SILVER', 'GOLD') THEN q.medal ELSE 'NOT_QUALIFIED' END AS award,
        ISNULL(pm.prev_silver, 0) AS prev_silver,
        ISNULL(pm.prev_gold, 0) AS prev_gold
      FROM gp g
      LEFT JOIN prev p ON p.gp_id = g.gp_id AND p.district_id = g.district_id
      LEFT JOIN prev_medals pm ON pm.gp_id = g.gp_id
      LEFT JOIN dbo.tb_mukt_qualification_history q
        ON q.gp_id = g.gp_id AND q.year = @toYear AND q.district_id = g.district_id
    ),
    m AS (
      SELECT
        c.*,
        CASE WHEN c.eligible = 1 AND c.tests >= c.target THEN 1 ELSE 0 END AS qualified,
        CASE WHEN c.eligible = 1 AND c.tests < c.target THEN 1 ELSE 0 END AS pending_gp,
        CASE
          WHEN c.eligible = 1 AND c.target > c.tests THEN CAST(ROUND(c.target - c.tests, 0) AS INT)
          ELSE 0
        END AS tests_pending
      FROM calc c
    )`;

  return { cte, params };
}

/**
 * Historical Silver & Gold qualification counts from previous applicable years (2024..toYear-1),
 * strictly matched by stable DB IDs (gp_id -> GramPanchayat -> FK_DistrictID / FK_BlockID).
 */
function buildPrevMedalsFilter(ctx) {
  const where = [
    'ISNULL(g.IsDeleted, 0) = 0',
    'q.year >= 2024',
    'q.year < @toYear',
    'q.district_id = g.FK_DistrictID',
  ];
  const params = { toYear: ctx.to.year };
  if (ctx.divisionId) {
    where.push('g.FK_DivisionID = @divisionId');
    params.divisionId = ctx.divisionId;
  }
  if (ctx.districtId) {
    where.push('g.FK_DistrictID = @districtId');
    params.districtId = ctx.districtId;
  }
  if (ctx.blockId) {
    where.push('g.FK_BlockID = @blockId');
    params.blockId = ctx.blockId;
  }
  if (ctx.gpId) {
    where.push('q.gp_id = @gpId');
    params.gpId = ctx.gpId;
  }
  return { whereSql: where.join(' AND '), params };
}

const BUCKET_CASE = `
  CASE
    WHEN m.tests_pending <= 0 THEN 'None'
    WHEN m.tests_pending <= 10 THEN '1-10'
    WHEN m.tests_pending <= 20 THEN '11-20'
    WHEN m.tests_pending <= 30 THEN '21-30'
    WHEN m.tests_pending <= 50 THEN '31-50'
    ELSE 'Above 50'
  END`;

/** Shared aggregate columns for totals and for district/block grouped rows. */
const AGG_COLUMNS = `
  COUNT(*) AS reportingGps,
  ISNULL(SUM(m.eligible), 0) AS eligibleGps,
  ISNULL(SUM(m.qualified), 0) AS qualifiedGps,
  ISNULL(SUM(CASE WHEN m.award = 'BRONZE' THEN 1 ELSE 0 END), 0) AS bronzeGps,
  ISNULL(SUM(m.prev_silver), 0) AS silverGps,
  ISNULL(SUM(m.prev_gold), 0) AS goldGps,
  ISNULL(SUM(CASE WHEN m.pending_gp = 1 AND m.tests_pending BETWEEN 1 AND 50 THEN 1 ELSE 0 END), 0) AS pendingBelow50,
  ISNULL(SUM(CASE WHEN m.pending_gp = 1 AND m.tests_pending > 50 THEN 1 ELSE 0 END), 0) AS pendingAbove50,
  ISNULL(SUM(m.pending_gp), 0) AS pendingGps,
  ISNULL(SUM(m.tests_pending), 0) AS testsPending,
  ISNULL(SUM(CASE WHEN m.cases = 0 THEN 1 ELSE 0 END), 0) AS zeroCaseGps,
  ISNULL(SUM(CASE WHEN m.eligible = 1 AND m.cases = 0 AND m.tests_pending > 0 THEN 1 ELSE 0 END), 0) AS zeroCasePendingGps,
  ISNULL(SUM(CASE WHEN m.poshan_pending > 0 THEN 1 ELSE 0 END), 0) AS poshanPendingGps,
  ISNULL(SUM(m.tests), 0) AS tests,
  ISNULL(SUM(m.tests_prev), 0) AS testsPrevYear,
  ISNULL(SUM(m.cases), 0) AS cases,
  ISNULL(SUM(m.consented), 0) AS consented,
  ISNULL(SUM(m.poshan_pending), 0) AS poshanPending`;

/** Master counts (dbo.District / dbo.Block / dbo.GramPanchayat) for the geography in view. */
async function getMasterTotals(ctx) {
  const params = {};
  const district = ['ISNULL(d.IsDeleted, 0) = 0'];
  const block = ['ISNULL(b.IsDeleted, 0) = 0'];
  const gp = ['ISNULL(g.IsDeleted, 0) = 0'];

  if (ctx.divisionId) {
    params.divisionId = ctx.divisionId;
    district.push('d.FK_DivisionID = @divisionId');
    block.push('b.FK_DivisionID = @divisionId');
    gp.push('g.FK_DivisionID = @divisionId');
  }
  if (ctx.districtId) {
    params.districtId = ctx.districtId;
    district.push('d.PK_UniqueID = @districtId');
    block.push('b.FK_DistrictID = @districtId');
    gp.push('g.FK_DistrictID = @districtId');
  }
  if (ctx.blockId) {
    params.blockId = ctx.blockId;
    block.push('b.PK_UniqueID = @blockId');
    gp.push('g.FK_BlockID = @blockId');
  }
  if (ctx.gpId) {
    params.gpId = ctx.gpId;
    gp.push('g.PK_UniqueId = @gpId');
  }

  const result = await query(
    `
    SELECT
      (SELECT COUNT(*) FROM dbo.District d WHERE ${district.join(' AND ')}) AS totalDistricts,
      (SELECT COUNT(*) FROM dbo.Block b WHERE ${block.join(' AND ')}) AS totalBlocks,
      (SELECT COUNT(*) FROM dbo.GramPanchayat g WHERE ${gp.join(' AND ')}) AS totalGps
    `,
    params
  );
  return result.recordset[0];
}

async function getScopeNames(ctx) {
  const [district, block] = await Promise.all([
    ctx.districtId
      ? query(`SELECT TOP 1 DistrictName AS name FROM dbo.District WHERE PK_UniqueID = @id`, { id: ctx.districtId })
      : null,
    ctx.blockId
      ? query(`SELECT TOP 1 BlockName AS name FROM dbo.Block WHERE PK_UniqueID = @id`, { id: ctx.blockId })
      : null,
  ]);
  return {
    districtName: district?.recordset[0]?.name || null,
    blockName: block?.recordset[0]?.name || null,
  };
}

function describe(ctx, names) {
  return {
    level: ctx.level,
    period: { from: ctx.from, to: ctx.to },
    scope: {
      districtId: ctx.districtId,
      districtName: names.districtName,
      blockId: ctx.blockId,
      blockName: names.blockName,
      gpId: ctx.gpId,
    },
  };
}

/** KPI cards + pendency-bucket and award distributions. */
async function getSummary(user, filters) {
  const ctx = resolveContext(user, filters);
  const { cte, params } = buildGpCte(ctx);
  const histFilter = buildPrevMedalsFilter(ctx);

  const [totals, histMedals, master, names] = await Promise.all([
    query(
      `${cte}
      SELECT
        ${AGG_COLUMNS},
        COUNT(DISTINCT m.district_id) AS reportingDistricts,
        COUNT(DISTINCT m.block_id) AS reportingBlocks,
        COUNT(DISTINCT CASE WHEN m.award = 'BRONZE' THEN m.district_id END) AS districtsWithBronze,
        COUNT(DISTINCT CASE WHEN m.award = 'BRONZE' THEN m.block_id END) AS blocksWithBronze,
        ISNULL(SUM(CASE WHEN m.eligible = 1 AND m.qualified = 1 THEN 1 ELSE 0 END), 0) AS bucketNone,
        ISNULL(SUM(CASE WHEN m.pending_gp = 1 AND m.tests_pending BETWEEN 1 AND 10 THEN 1 ELSE 0 END), 0) AS bucket1to10,
        ISNULL(SUM(CASE WHEN m.pending_gp = 1 AND m.tests_pending BETWEEN 11 AND 20 THEN 1 ELSE 0 END), 0) AS bucket11to20,
        ISNULL(SUM(CASE WHEN m.pending_gp = 1 AND m.tests_pending BETWEEN 21 AND 30 THEN 1 ELSE 0 END), 0) AS bucket21to30,
        ISNULL(SUM(CASE WHEN m.pending_gp = 1 AND m.tests_pending BETWEEN 31 AND 50 THEN 1 ELSE 0 END), 0) AS bucket31to50
      FROM m
      `,
      params
    ),
    query(
      `
      SELECT
        COUNT(DISTINCT CASE WHEN q.medal = 'SILVER' THEN q.gp_id END) AS silverGps,
        COUNT(DISTINCT CASE WHEN q.medal = 'GOLD' THEN q.gp_id END) AS goldGps,
        COUNT(DISTINCT CASE WHEN q.medal = 'SILVER' THEN g.FK_DistrictID END) AS districtsWithSilver,
        COUNT(DISTINCT CASE WHEN q.medal = 'GOLD' THEN g.FK_DistrictID END) AS districtsWithGold,
        COUNT(DISTINCT CASE WHEN q.medal = 'SILVER' THEN g.FK_BlockID END) AS blocksWithSilver,
        COUNT(DISTINCT CASE WHEN q.medal = 'GOLD' THEN g.FK_BlockID END) AS blocksWithGold
      FROM dbo.tb_mukt_qualification_history q
      INNER JOIN dbo.GramPanchayat g
        ON g.PK_UniqueId = q.gp_id
      WHERE ${histFilter.whereSql}
      `,
      histFilter.params
    ),
    getMasterTotals(ctx),
    getScopeNames(ctx),
  ]);

  const t = totals.recordset[0];
  const h = histMedals.recordset[0] || {};
  const {
    bucketNone, bucket1to10, bucket11to20, bucket21to30, bucket31to50,
    ...kpis
  } = t;
  const silverGps = Number(h.silverGps) || 0;
  const goldGps = Number(h.goldGps) || 0;
  const bronzeGps = Number(t.bronzeGps) || 0;
  const notQualifiedAward = Math.max(0, (Number(t.reportingGps) || 0) - bronzeGps);
  const bucketCounts = [bucketNone, bucket1to10, bucket11to20, bucket21to30, bucket31to50, t.pendingAbove50];
  const awardCounts = [bronzeGps, silverGps, goldGps, notQualifiedAward];

  return {
    ...describe(ctx, names),
    kpis: {
      ...master,
      ...kpis,
      silverGps,
      goldGps,
      districtsWithSilver: Number(h.districtsWithSilver) || 0,
      districtsWithGold: Number(h.districtsWithGold) || 0,
      blocksWithSilver: Number(h.blocksWithSilver) || 0,
      blocksWithGold: Number(h.blocksWithGold) || 0,
    },
    buckets: BUCKETS.map((bucket, i) => ({ bucket, count: Number(bucketCounts[i]) || 0 })),
    awards: AWARDS.map((award, i) => ({ award, count: Number(awardCounts[i]) || 0 })),
  };
}

/**
 * Drilldown table one level below the view:
 * state -> district-wise, district -> block-wise, block -> GP-wise.
 */
async function getDrilldown(user, filters) {
  const ctx = resolveContext(user, filters);
  const { cte, params } = buildGpCte(ctx);
  const histFilter = buildPrevMedalsFilter(ctx);
  const names = await getScopeNames(ctx);
  let rows;

  if (ctx.level === 'state') {
    const where = ['ISNULL(d.IsDeleted, 0) = 0'];
    if (ctx.divisionId) where.push('d.FK_DivisionID = @divisionId');
    if (ctx.districtId) where.push('d.PK_UniqueID = @districtId');
    const result = await query(
      `${cte},
      agg AS (
        SELECT m.district_id AS id, COUNT(DISTINCT m.block_id) AS reportingBlocks, ${AGG_COLUMNS}
        FROM m GROUP BY m.district_id
      ),
      hist AS (
        SELECT
          g.FK_DistrictID AS id,
          COUNT(DISTINCT CASE WHEN q.medal = 'SILVER' THEN q.gp_id END) AS histSilverGps,
          COUNT(DISTINCT CASE WHEN q.medal = 'GOLD' THEN q.gp_id END) AS histGoldGps
        FROM dbo.tb_mukt_qualification_history q
        INNER JOIN dbo.GramPanchayat g ON g.PK_UniqueId = q.gp_id
        WHERE ${histFilter.whereSql}
        GROUP BY g.FK_DistrictID
      )
      SELECT
        d.PK_UniqueID AS id,
        d.DistrictName AS name,
        (SELECT COUNT(*) FROM dbo.Block b
          WHERE b.FK_DistrictID = d.PK_UniqueID AND ISNULL(b.IsDeleted, 0) = 0) AS totalBlocks,
        (SELECT COUNT(*) FROM dbo.GramPanchayat g
          WHERE g.FK_DistrictID = d.PK_UniqueID AND ISNULL(g.IsDeleted, 0) = 0) AS totalGps,
        a.*,
        ISNULL(h.histSilverGps, 0) AS histSilverGps,
        ISNULL(h.histGoldGps, 0) AS histGoldGps
      FROM dbo.District d
      LEFT JOIN agg a ON a.id = d.PK_UniqueID
      LEFT JOIN hist h ON h.id = d.PK_UniqueID
      WHERE ${where.join(' AND ')}
      ORDER BY d.DistrictName ASC
      `,
      params
    );
    rows = result.recordset.map(groupRow);
  } else if (ctx.level === 'district') {
    const where = ['ISNULL(b.IsDeleted, 0) = 0', 'b.FK_DistrictID = @districtId'];
    if (ctx.blockId) where.push('b.PK_UniqueID = @blockId');
    const result = await query(
      `${cte},
      agg AS (
        SELECT m.block_id AS id, ${AGG_COLUMNS}
        FROM m GROUP BY m.block_id
      ),
      hist AS (
        SELECT
          g.FK_BlockID AS id,
          COUNT(DISTINCT CASE WHEN q.medal = 'SILVER' THEN q.gp_id END) AS histSilverGps,
          COUNT(DISTINCT CASE WHEN q.medal = 'GOLD' THEN q.gp_id END) AS histGoldGps
        FROM dbo.tb_mukt_qualification_history q
        INNER JOIN dbo.GramPanchayat g ON g.PK_UniqueId = q.gp_id
        WHERE ${histFilter.whereSql}
        GROUP BY g.FK_BlockID
      )
      SELECT
        b.PK_UniqueID AS id,
        b.BlockName AS name,
        (SELECT COUNT(*) FROM dbo.GramPanchayat g
          WHERE g.FK_BlockID = b.PK_UniqueID AND ISNULL(g.IsDeleted, 0) = 0) AS totalGps,
        a.*,
        ISNULL(h.histSilverGps, 0) AS histSilverGps,
        ISNULL(h.histGoldGps, 0) AS histGoldGps
      FROM dbo.Block b
      LEFT JOIN agg a ON a.id = b.PK_UniqueID
      LEFT JOIN hist h ON h.id = b.PK_UniqueID
      WHERE ${where.join(' AND ')}
      ORDER BY b.BlockName ASC
      `,
      params
    );
    rows = result.recordset.map(groupRow);
  } else {
    const result = await query(
      `${cte}
      SELECT
        m.gp_id AS id,
        m.gp_name AS name,
        m.population,
        m.tests,
        m.tests_prev AS testsPrevYear,
        m.cases,
        m.target,
        m.eligible,
        m.qualified,
        m.pending_gp AS pendingGp,
        m.award,
        m.prev_silver AS prevSilver,
        m.prev_gold AS prevGold,
        m.tests_pending AS testsPending,
        ${BUCKET_CASE} AS bucket,
        CASE WHEN m.cases = 0 THEN 1 ELSE 0 END AS zeroCase,
        CASE WHEN m.eligible = 1 AND m.cases = 0 AND m.tests_pending > 0 THEN 1 ELSE 0 END AS zeroCasePending,
        m.consented,
        m.poshan_pending AS poshanPending
      FROM m
      ORDER BY m.gp_name ASC
      `,
      params
    );
    rows = result.recordset.map((r) => ({
      ...r,
      testedPct: r.target > 0 ? Math.min(100, Math.round((r.tests * 1000) / r.target) / 10) : 0,
    }));
  }

  return { ...describe(ctx, names), groupBy: { state: 'district', district: 'block', block: 'gp' }[ctx.level], rows };
}

function groupRow(r) {
  const num = (v) => Number(v) || 0;
  // a.* brings a duplicate "id" (array when both exist) — keep the master id
  const id = Array.isArray(r.id) ? r.id[0] : r.id;
  const totalGps = num(r.totalGps);
  const qualifiedGps = num(r.qualifiedGps);
  return {
    id,
    name: r.name,
    ...(r.totalBlocks !== undefined ? { totalBlocks: num(r.totalBlocks) } : {}),
    totalGps,
    reportingGps: num(r.reportingGps),
    eligibleGps: num(r.eligibleGps),
    qualifiedGps,
    pendingGps: num(r.pendingGps),
    qualifiedPct: totalGps > 0 ? Math.round((qualifiedGps * 1000) / totalGps) / 10 : 0,
    bronzeGps: num(r.bronzeGps),
    silverGps: r.histSilverGps !== undefined ? num(r.histSilverGps) : num(r.silverGps),
    goldGps: r.histGoldGps !== undefined ? num(r.histGoldGps) : num(r.goldGps),
    pendingBelow50: num(r.pendingBelow50),
    pendingAbove50: num(r.pendingAbove50),
    zeroCaseGps: num(r.zeroCaseGps),
    zeroCasePendingGps: num(r.zeroCasePendingGps),
    poshanPendingGps: num(r.poshanPendingGps),
    tests: num(r.tests),
    testsPrevYear: num(r.testsPrevYear),
    cases: num(r.cases),
    consented: num(r.consented),
    poshanPending: num(r.poshanPending),
  };
}

/** Paginated GP action lists (Excel "Action" sheet). */
async function getActions(user, filters) {
  const type = String(filters.type || 'pending-tests');
  const def = Object.hasOwn(ACTION_TYPES, type) ? ACTION_TYPES[type] : null;
  if (!def) throw new AppError(`Invalid type (${Object.keys(ACTION_TYPES).join(' | ')})`, 400);

  const ctx = resolveContext(user, filters, { needLevel: false });
  const { cte, params } = buildGpCte(ctx);

  const page = Math.max(1, parseInt(filters.page, 10) || 1);
  // UI pages stay small; export may request a large pageSize
  const rawSize = parseInt(filters.pageSize, 10) || 10;
  const pageSize = Math.min(rawSize > 100 ? 50000 : 100, Math.max(1, rawSize));
  const sortBy = Object.hasOwn(ACTION_SORT, filters.sortBy) ? filters.sortBy : def.defaultSort;
  const sortDir = String(filters.sortDir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';

  const where = [def.where];
  const search = String(filters.search || '').trim().slice(0, 80);
  if (search) {
    where.push(
      `(m.gp_name LIKE @search ESCAPE '\\' OR m.block_name LIKE @search ESCAPE '\\' OR m.district_name LIKE @search ESCAPE '\\')`
    );
    params.search = `%${search.replace(/[\\%_[]/g, '\\$&')}%`;
  }
  params.offset = (page - 1) * pageSize;
  params.pageSize = pageSize;

  const result = await query(
    `${cte}
    SELECT
      m.gp_id AS gpId,
      m.gp_name AS gpName,
      m.block_name AS blockName,
      m.district_name AS districtName,
      m.population,
      m.tests,
      m.cases,
      m.qualified,
      m.award,
      m.tests_pending AS testsPending,
      ${BUCKET_CASE} AS bucket,
      m.consented,
      m.poshan_pending AS poshanPending,
      COUNT(*) OVER () AS totalRows
    FROM m
    WHERE ${where.join(' AND ')}
    ORDER BY ${ACTION_SORT[sortBy]} ${sortDir}, m.gp_id ASC
    OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY
    `,
    params
  );

  const total = Number(result.recordset[0]?.totalRows) || 0;
  return {
    type,
    period: { from: ctx.from, to: ctx.to },
    page,
    pageSize,
    total,
    sortBy,
    sortDir: sortDir.toLowerCase(),
    rows: result.recordset.map(({ totalRows, ...row }) => row),
  };
}

/** Full action list for Excel export (no tight page cap). */
async function getActionsForExport(user, filters, type) {
  const def = ACTION_TYPES[type];
  return getActions(user, {
    ...filters,
    type,
    page: 1,
    pageSize: 50000,
    sortBy: def?.defaultSort || 'testsPending',
    sortDir: def?.defaultSort === 'gpName' ? 'asc' : 'desc',
    search: '',
  });
}

function addSheet(workbook, name, headers, rows) {
  const ws = workbook.addWorksheet(name.slice(0, 31));
  ws.addRow(headers);
  ws.getRow(1).font = { bold: true };
  rows.forEach((r) => ws.addRow(r));
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  return ws;
}

/**
 * Excel workbook for current filters/level:
 * Summary · Drilldown · Action lists (pending tests, zero-case, poshan).
 */
async function exportWorkbook(user, filters = {}) {
  const level = String(filters.level || '').toLowerCase();
  // Derive level from geography when not passed (same as UI)
  const ctxPreview = resolveContext(user, { ...filters, level: level || undefined }, { needLevel: false });
  const exportFilters = {
    ...filters,
    level:
      level ||
      (ctxPreview.blockId ? 'block' : ctxPreview.districtId ? 'district' : 'state'),
  };

  const [summary, drilldown, qualified, pending, zeroCase, poshan] = await Promise.all([
    getSummary(user, exportFilters),
    getDrilldown(user, exportFilters),
    getActionsForExport(user, exportFilters, 'qualified'),
    getActionsForExport(user, exportFilters, 'pending-tests'),
    getActionsForExport(user, exportFilters, 'zero-case-pending'),
    getActionsForExport(user, exportFilters, 'poshan-pending'),
  ]);

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'TB Mukt UP';
  workbook.created = new Date();

  const k = summary.kpis || {};
  addSheet(
    workbook,
    'Summary',
    ['Metric', 'Value'],
    [
      ['Level', summary.level],
      ['From', `${summary.period?.from?.year}-${summary.period?.from?.month}`],
      ['To', `${summary.period?.to?.year}-${summary.period?.to?.month}`],
      ['District', summary.scope?.districtName || 'All'],
      ['Block', summary.scope?.blockName || 'All'],
      ['Total Districts', k.totalDistricts],
      ['Total Blocks', k.totalBlocks],
      ['Total GPs', k.totalGps],
      ['Reporting GPs', k.reportingGps],
      ['Total Eligible GPs', k.eligibleGps],
      ['GPs Qualified', k.qualifiedGps],
      ['Pending GPs', k.pendingGps],
      ['Bronze GPs', k.bronzeGps],
      ['Silver GPs', k.silverGps],
      ['Gold GPs', k.goldGps],
      ['Tests Pending Below 50', k.pendingBelow50],
      ['Tests Pending Above 50', k.pendingAbove50],
      ['GPs with 0 Cases', k.zeroCaseGps],
      ['GPs with 0 Cases but tests pending', k.zeroCasePendingGps],
      ['Poshan Potli Pending', k.poshanPendingGps],
      ...((summary.buckets || []).map((b) => [`Tests pending · ${b.bucket}`, b.count])),
      ...((summary.awards || []).map((a) => [`Award · ${a.award}`, a.count])),
    ]
  );

  if (drilldown.groupBy === 'gp') {
    addSheet(
      workbook,
      'GP Drilldown',
      [
        'GP Name',
        'Population',
        'Eligible',
        'Qualified',
        'Award',
        'Tests Pending',
        'Bucket',
        '0-Case',
        '0-Case + Pending',
        'Consented',
        'Poshan Pending',
      ],
      (drilldown.rows || []).map((r) => [
        r.name,
        r.population,
        Number(r.eligible) ? 'Yes' : 'No',
        Number(r.qualified) ? 'Yes' : 'No',
        r.award || '',
        Math.round(Number(r.testsPending) || 0),
        r.bucket,
        Number(r.zeroCase) ? 'Yes' : 'No',
        Number(r.zeroCasePending) ? 'Yes' : 'No',
        r.consented,
        r.poshanPending,
      ])
    );
  } else {
    const nameLabel = drilldown.groupBy === 'district' ? 'District' : 'Block';
    addSheet(
      workbook,
      `${nameLabel} Drilldown`,
      [
        nameLabel,
        'Total Blocks',
        'Total GPs',
        'Reporting GPs',
        'Eligible GPs',
        'Qualified GPs',
        '% Qualified',
        'Gold',
        'Silver',
        'Bronze',
        'Pending Above 50',
        '0-Case GPs',
        '0-Case + Pending',
        'Consented',
        'Poshan Pending',
      ],
      (drilldown.rows || []).map((r) => [
        r.name,
        r.totalBlocks ?? '',
        r.totalGps,
        r.reportingGps,
        r.eligibleGps,
        r.qualifiedGps,
        r.qualifiedPct,
        r.goldGps,
        r.silverGps,
        r.bronzeGps,
        r.pendingAbove50,
        r.zeroCaseGps,
        r.zeroCasePendingGps,
        r.consented,
        r.poshanPending,
      ])
    );
  }

  const actionHeaders = [
    'GP Name',
    'Block',
    'District',
    'Population',
    'Tests',
    'Cases',
    'Tests Pending',
    'Bucket',
    'Consented',
    'Poshan Pending',
  ];
  const mapAction = (r) => [
    r.gpName,
    r.blockName,
    r.districtName,
    r.population,
    r.tests,
    r.cases,
    Math.round(Number(r.testsPending) || 0),
    r.bucket,
    r.consented,
    r.poshanPending,
  ];

  addSheet(
    workbook,
    'Qualified GPs',
    ['GP Name', 'Block', 'District', 'Population', 'Tests', 'Cases', 'Award'],
    (qualified.rows || []).map((r) => [
      r.gpName,
      r.blockName,
      r.districtName,
      r.population,
      r.tests,
      r.cases,
      r.award || '',
    ])
  );
  addSheet(workbook, 'Pending Tests', actionHeaders, (pending.rows || []).map(mapAction));
  addSheet(workbook, 'Zero Case Pending', actionHeaders, (zeroCase.rows || []).map(mapAction));
  addSheet(workbook, 'Poshan Pending', actionHeaders, (poshan.rows || []).map(mapAction));

  return workbook.xlsx.writeBuffer();
}

/**
 * Previous-year qualified GPs + consecutive-year medal progression for a district.
 *
 * Medal rule (same as calculations.nextMedal / TB Mukt certification):
 *   1 consecutive year  → Bronze
 *   2 consecutive years → Silver
 *   3+ consecutive years → Gold
 *
 * Example for year=2025:
 *   - GPs qualified in 2024 appear in previousYearRows (their 2024 medal, usually Bronze on first year)
 *   - If also qualified in 2025, currentMedal becomes Silver (2nd year) or Gold (3rd if 2023+2024+2025)
 */
async function getMedalProgression(user, filters = {}) {
  const ctx = resolveContext(user, filters, { needLevel: false });
  if (!ctx.districtId) {
    throw new AppError('districtId is required to list previous-year qualified GPs', 400);
  }

  const year = Number(filters.year) || ctx.to.year || new Date().getFullYear();
  const prevYear = year - 1;
  // History window used for consecutive count (TBMP years + current)
  const historyFrom = Math.min(2023, prevYear);
  const historyTo = year;

  const params = {
    districtId: ctx.districtId,
    year,
    prevYear,
    historyFrom,
    historyTo,
  };
  if (ctx.blockId) {
    params.blockId = ctx.blockId;
  }

  const blockFilter = ctx.blockId ? 'AND g.FK_BlockID = @blockId' : '';

  const result = await query(
    `
    WITH hist AS (
      SELECT
        q.gp_id,
        MAX(q.gp_name) AS gp_name,
        MAX(g.FK_BlockID) AS block_id,
        MAX(b.BlockName) AS block_name,
        MAX(d.DistrictName) AS district_name,
        MAX(CASE WHEN q.year = 2023 AND q.medal IN ('BRONZE','SILVER','GOLD') THEN 1 ELSE 0 END) AS q2023,
        MAX(CASE WHEN q.year = 2024 AND q.medal IN ('BRONZE','SILVER','GOLD') THEN 1 ELSE 0 END) AS q2024,
        MAX(CASE WHEN q.year = 2025 AND q.medal IN ('BRONZE','SILVER','GOLD') THEN 1 ELSE 0 END) AS q2025,
        MAX(CASE WHEN q.year = 2026 AND q.medal IN ('BRONZE','SILVER','GOLD') THEN 1 ELSE 0 END) AS q2026,
        MAX(CASE WHEN q.year = @prevYear THEN q.medal END) AS prevMedal,
        MAX(CASE WHEN q.year = @year THEN q.medal END) AS yearMedal,
        MAX(CASE WHEN q.year = @prevYear AND q.medal IN ('BRONZE','SILVER','GOLD') THEN 1 ELSE 0 END) AS prevQualified,
        MAX(CASE WHEN q.year = @year AND q.medal IN ('BRONZE','SILVER','GOLD') THEN 1 ELSE 0 END) AS yearQualified
      FROM dbo.tb_mukt_qualification_history q
      INNER JOIN dbo.GramPanchayat g
        ON g.PK_UniqueId = q.gp_id AND ISNULL(g.IsDeleted, 0) = 0
      INNER JOIN dbo.District d
        ON d.PK_UniqueID = g.FK_DistrictID AND ISNULL(d.IsDeleted, 0) = 0
      LEFT JOIN dbo.Block b
        ON b.PK_UniqueID = g.FK_BlockID AND ISNULL(b.IsDeleted, 0) = 0
      WHERE g.FK_DistrictID = @districtId
        AND q.district_id = g.FK_DistrictID
        AND q.year BETWEEN @historyFrom AND @historyTo
        ${blockFilter}
      GROUP BY q.gp_id
    )
    SELECT *
    FROM hist
    WHERE prevQualified = 1 OR yearQualified = 1
    ORDER BY block_name, gp_name
    `,
    params
  );

  const names = await getScopeNames(ctx);

  const medalFromStreak = (n) => {
    if (n >= 3) return 'GOLD';
    if (n === 2) return 'SILVER';
    if (n === 1) return 'BRONZE';
    return 'NONE';
  };

  /** Consecutive qualified years ending at endYear (walk back). */
  const streakEndingAt = (flags, endYear) => {
    let n = 0;
    for (let y = endYear; y >= historyFrom; y -= 1) {
      if (!flags[y]) break;
      n += 1;
    }
    return n;
  };

  const rows = (result.recordset || []).map((r) => {
    const flags = {
      2023: Number(r.q2023) === 1,
      2024: Number(r.q2024) === 1,
      2025: Number(r.q2025) === 1,
      2026: Number(r.q2026) === 1,
    };
    const prevQualified = Number(r.prevQualified) === 1;
    const yearQualified = Number(r.yearQualified) === 1;
    const prevStreak = prevQualified ? streakEndingAt(flags, prevYear) : 0;
    const yearStreak = yearQualified ? streakEndingAt(flags, year) : 0;
    // Prefer stored medal; fall back to streak-derived medal
    const previousMedal =
      prevQualified && r.prevMedal && ['BRONZE', 'SILVER', 'GOLD'].includes(String(r.prevMedal).toUpperCase())
        ? String(r.prevMedal).toUpperCase()
        : medalFromStreak(prevStreak);
    const currentMedal =
      yearQualified && r.yearMedal && ['BRONZE', 'SILVER', 'GOLD'].includes(String(r.yearMedal).toUpperCase())
        ? String(r.yearMedal).toUpperCase()
        : medalFromStreak(yearStreak);

    return {
      gpId: r.gp_id,
      gpName: r.gp_name,
      blockId: r.block_id,
      blockName: r.block_name,
      districtName: r.district_name,
      qualified2023: flags[2023] ? 1 : 0,
      qualified2024: flags[2024] ? 1 : 0,
      qualified2025: flags[2025] ? 1 : 0,
      qualified2026: flags[2026] ? 1 : 0,
      prevYear,
      year,
      previousYearQualified: prevQualified ? 1 : 0,
      previousMedal: prevQualified ? previousMedal : 'NONE',
      currentYearQualified: yearQualified ? 1 : 0,
      currentMedal: yearQualified ? currentMedal : 'NONE',
      consecutiveYears: yearQualified ? yearStreak : prevStreak,
      yearsQualifiedLabel: [2023, 2024, 2025, 2026]
        .filter((y) => flags[y] && y >= historyFrom && y <= historyTo)
        .join(', '),
    };
  });

  const previousYearRows = rows.filter((r) => r.previousYearQualified === 1);
  const currentYearRows = rows.filter((r) => r.currentYearQualified === 1);

  return {
    year,
    prevYear,
    districtId: ctx.districtId,
    districtName: names.districtName,
    blockId: ctx.blockId,
    blockName: names.blockName,
    rule: {
      oneYear: 'BRONZE',
      twoYears: 'SILVER',
      threeOrMore: 'GOLD',
      note: '1st consecutive year = Bronze, 2nd = Silver, 3rd+ = Gold. Previous-year qualified GPs feed the next year medal.',
    },
    summary: {
      previousYearQualified: previousYearRows.length,
      currentYearQualified: currentYearRows.length,
      bronze: currentYearRows.filter((r) => r.currentMedal === 'BRONZE').length,
      silver: currentYearRows.filter((r) => r.currentMedal === 'SILVER').length,
      gold: currentYearRows.filter((r) => r.currentMedal === 'GOLD').length,
      prevBronze: previousYearRows.filter((r) => r.previousMedal === 'BRONZE').length,
      prevSilver: previousYearRows.filter((r) => r.previousMedal === 'SILVER').length,
      prevGold: previousYearRows.filter((r) => r.previousMedal === 'GOLD').length,
    },
    /** GPs qualified in previous year — these are the ones that unlock Bronze→Silver→Gold next year */
    previousYearRows,
    /** GPs qualified in the selected year with computed consecutive medal */
    currentYearRows,
    rows,
  };
}

module.exports = {
  getSummary,
  getDrilldown,
  getActions,
  getMedalProgression,
  exportWorkbook,
};
