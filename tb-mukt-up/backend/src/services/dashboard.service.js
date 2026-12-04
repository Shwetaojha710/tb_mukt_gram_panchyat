const ExcelJS = require('exceljs');
const { query } = require('../config/db');
const { AppError } = require('../middleware/errorHandler');
const { TREATMENT_SUCCESS_MIN_PCT } = require('../utils/calculations');

/** SQL predicate: previous-year Tx success meets central threshold (NULL does not qualify). */
const TX_SUCCESS_MET_SQL = `e.treatment_success_pct IS NOT NULL AND e.treatment_success_pct >= ${Number(TREATMENT_SUCCESS_MIN_PCT)}`;

function parseYearMonth(dateText) {
  if (!dateText) return null;
  const match = String(dateText).match(/^(\d{4})-(\d{1,2})/);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (year >= 2000 && month >= 1 && month <= 12) return { year, month };
  }
  const d = new Date(dateText);
  if (Number.isNaN(d.getTime())) return null;
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

function applyReportingPeriodFilter(where, params, filters = {}) {
  const from = parseYearMonth(filters.dateFrom);
  const to = parseYearMonth(filters.dateTo);

  if (from) {
    where.push(`(e.reporting_year > @fromYear OR (e.reporting_year = @fromYear AND e.reporting_month >= @fromMonth))`);
    params.fromYear = from.year;
    params.fromMonth = from.month;
  }
  if (to) {
    where.push(`(e.reporting_year < @toYear OR (e.reporting_year = @toYear AND e.reporting_month <= @toMonth))`);
    params.toYear = to.year;
    params.toMonth = to.month;
  }
}

function toPositiveId(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function applyScope(user, filters = {}) {
  const role = String(user?.role || '').toUpperCase();
  const where = ['1=1'];
  const params = {};

  if (role === 'DIVISION') {
    const divId = toPositiveId(user.divisionId);
    if (divId) {
      where.push('e.division_id = @scopeDivisionId');
      params.scopeDivisionId = divId;
    }
  }
  if (role === 'DISTRICT') {
    const distId = toPositiveId(user.districtId);
    if (!distId) {
      throw new AppError('No district assigned to your account', 403);
    }
    where.push('e.district_id = @scopeDistrictId');
    params.scopeDistrictId = distId;
  }
  // Tehsil list comes from dbo.Block ? same as Overview / TB Entry List: always scope by block_id
  if (role === 'TEHSIL' || role === 'BLOCK') {
    const blkId = toPositiveId(user.blockId) || toPositiveId(user.tehsilId);
    if (!blkId) {
      throw new AppError('No block assigned to your account', 403);
    }
    where.push('e.block_id = @scopeBlockId');
    params.scopeBlockId = blkId;
    const distId = toPositiveId(user.districtId);
    if (distId) {
      where.push('e.district_id = @scopeDistrictId');
      params.scopeDistrictId = distId;
    }
  }
  if (role === 'GP' || role === 'VILLAGE') {
    const gpId = toPositiveId(user.gpId);
    if (gpId) {
      where.push('e.gp_id = @scopeGpId');
      params.scopeGpId = gpId;
    }
  }

  // Only allow client district/block filters when user's role is above that level
  if (filters.districtId && role !== 'DISTRICT' && role !== 'TEHSIL' && role !== 'BLOCK' && role !== 'GP' && role !== 'VILLAGE') {
    where.push('e.district_id = @districtId');
    params.districtId = Number(filters.districtId);
  }
  if ((filters.blockId || filters.tehsilId) && role !== 'TEHSIL' && role !== 'BLOCK' && role !== 'GP' && role !== 'VILLAGE') {
    where.push('e.block_id = @blockId');
    params.blockId = Number(filters.blockId || filters.tehsilId);
  }
  if (filters.gpId && role !== 'GP' && role !== 'VILLAGE') {
    where.push('e.gp_id = @gpId');
    params.gpId = Number(filters.gpId);
  }
  // When From/To period range is set, skip exact year/month equality (range filter applies instead).
  const hasPeriodRange = !!(filters.dateFrom || filters.dateTo);
  if (filters.year && !hasPeriodRange) {
    where.push('e.reporting_year = @year');
    params.year = Number(filters.year);
  }
  if (filters.reportingMonth && !hasPeriodRange) {
    where.push('e.reporting_month = @reportingMonth');
    params.reportingMonth = Number(filters.reportingMonth);
  }
  if (filters.monthFrom) {
    where.push('e.reporting_month >= @monthFrom');
    params.monthFrom = Number(filters.monthFrom);
  }
  if (filters.monthTo) {
    where.push('e.reporting_month <= @monthTo');
    params.monthTo = Number(filters.monthTo);
  }
  // Date range is applied on reporting period (year/month), not created_at timestamp.
  applyReportingPeriodFilter(where, params, filters);

  where.push(`e.status = 'SUBMITTED'`);
  return { whereSql: where.join(' AND '), params };
}

/** Distinct reporting year/month values that have submitted entries in scope. */
async function getAvailablePeriods(user) {
  const { whereSql, params } = applyScope(user, {});
  const rows = await query(
    `
    SELECT DISTINCT e.reporting_year AS year, e.reporting_month AS month
    FROM dbo.tb_mukt_entries e
    WHERE ${whereSql}
    ORDER BY e.reporting_year DESC, e.reporting_month DESC
    `,
    params
  );

  const periods = (rows || []).map((r) => ({
    year: Number(r.year),
    month: Number(r.month),
  }));
  const years = [...new Set(periods.map((p) => p.year))];
  return { years, periods };
}

async function getSummary(user, filters) {
  const { whereSql, params } = applyScope(user, filters);
  const year = Number(filters.year) || new Date().getFullYear();
  const reportingMonth = Number(filters.reportingMonth) || new Date().getMonth() + 1;
  params.qYear = year;
  params.reportingMonth = reportingMonth;
  params.prevYear = year - 1;

  // Reporting-month only metrics (ignore reportingMonth filter in where for YTD queries).
  // Keep filters.year so current-year KPIs stay scoped; prev-year queries use scopeNoYear below.
  const { whereSql: baseWhere, params: baseParams } = applyScope(user, {
    ...filters,
    reportingMonth: undefined,
    monthFrom: undefined,
    monthTo: undefined,
    dateFrom: undefined,
    dateTo: undefined,
  });
  baseParams.qYear = year;
  baseParams.reportingMonth = reportingMonth;
  baseParams.prevYear = year - 1;

  // Location/status only ? no reporting year/month. Prev-year queries set year explicitly
  // (avoids impossible year=current AND year=prev that zeroed testedNaatPrev*).
  const { whereSql: scopeNoYear, params: scopeNoYearParams } = applyScope(user, {
    ...filters,
    year: undefined,
    reportingMonth: undefined,
    monthFrom: undefined,
    monthTo: undefined,
    dateFrom: undefined,
    dateTo: undefined,
  });
  scopeNoYearParams.qYear = year;
  scopeNoYearParams.reportingMonth = reportingMonth;
  scopeNoYearParams.prevYear = year - 1;

  const monthKpi = await query(
    `
    SELECT
      COUNT(DISTINCT e.gp_id) AS totalGps,
      ISNULL(SUM(e.tested_naat), 0) AS testedNaatMonth,
      ISNULL(SUM(e.tb_diagnosed), 0) AS diagnosedMonth,
      ISNULL(SUM(CASE WHEN ${TX_SUCCESS_MET_SQL} THEN 1 ELSE 0 END), 0) AS treatmentOver90Month,
      ISNULL(SUM(e.poshan_received), 0) AS poshanReceivedMonth,
      ISNULL(SUM(e.poshan_eligible), 0) AS poshanEligibleMonth
    FROM dbo.tb_mukt_entries e
    WHERE ${baseWhere}
      AND e.reporting_year = @qYear
      AND e.reporting_month = @reportingMonth
    `,
    baseParams
  );

  const ytdKpi = await query(
    `
    SELECT
      ISNULL(SUM(e.tested_naat), 0) AS testedNaatYtd,
      ISNULL(SUM(e.tb_diagnosed), 0) AS diagnosedYtd,
      ISNULL(SUM(CASE WHEN ${TX_SUCCESS_MET_SQL} THEN 1 ELSE 0 END), 0) AS treatmentOver90Ytd,
      ISNULL(SUM(e.poshan_received), 0) AS poshanReceivedYtd,
      ISNULL(SUM(e.poshan_eligible), 0) AS poshanEligibleYtd,
      ISNULL(SUM(e.testing_pending), 0) AS testingPendingYtd,
      ISNULL(SUM(e.poshan_pending), 0) AS poshanPendingYtd,
      COUNT(DISTINCT CASE WHEN e.is_qualified = 1 THEN e.gp_id END) AS qualifiedGpsYtd,
      COUNT(DISTINCT e.gp_id) AS totalGpsYtd
    FROM dbo.tb_mukt_entries e
    WHERE ${baseWhere}
      AND e.reporting_year = @qYear
      AND e.reporting_month BETWEEN 1 AND @reportingMonth
    `,
    baseParams
  );

  const kpi = await query(
    `
    SELECT
      COUNT(DISTINCT e.gp_id) AS totalGps,
      COUNT(DISTINCT CASE WHEN e.is_qualified = 1 THEN e.gp_id END) AS qualifiedGps,
      COUNT(DISTINCT CASE WHEN e.is_qualified = 0 THEN e.gp_id END) AS notQualifiedGps,
      ISNULL(SUM(e.overall_target), 0) AS testingTarget,
      ISNULL(SUM(e.tested_naat), 0) AS testingCompleted,
      ISNULL(SUM(e.tb_diagnosed), 0) AS diagnosedTotal,
      ISNULL(SUM(e.prev_year_success_treatment), 0) AS previousYearTxSuccessCount,
      ISNULL(SUM(CASE WHEN ${TX_SUCCESS_MET_SQL} THEN 1 ELSE 0 END), 0) AS treatmentOver90Gps,
      ISNULL(SUM(e.poshan_received), 0) AS poshanReceivedTotal,
      ISNULL(SUM(e.poshan_eligible), 0) AS poshanEligibleTotal,
      ISNULL(SUM(e.testing_pending), 0) AS testingPending,
      ISNULL(SUM(e.poshan_pending), 0) AS poshanPending
    FROM dbo.tb_mukt_entries e
    WHERE ${whereSql}
    `,
    params
  );

  const districtMedalPerformance = await query(
    `
    SELECT
      ISNULL(SUM(CASE WHEN d.goldGps > 0 THEN 1 ELSE 0 END), 0) AS districtsWithGold,
      ISNULL(SUM(CASE WHEN d.silverGps > 0 THEN 1 ELSE 0 END), 0) AS districtsWithSilver,
      ISNULL(SUM(CASE WHEN d.bronzeGps > 0 THEN 1 ELSE 0 END), 0) AS districtsWithBronze,
      COUNT(*) AS totalDistricts
    FROM (
      SELECT
        e.district_id,
        ISNULL(SUM(CASE WHEN q.medal = 'GOLD' THEN 1 ELSE 0 END), 0) AS goldGps,
        ISNULL(SUM(CASE WHEN q.medal = 'SILVER' THEN 1 ELSE 0 END), 0) AS silverGps,
        ISNULL(SUM(CASE WHEN q.medal = 'BRONZE' THEN 1 ELSE 0 END), 0) AS bronzeGps
      FROM (
        SELECT DISTINCT gp_id, district_id FROM dbo.tb_mukt_entries e
        WHERE ${baseWhere} AND e.reporting_year = @qYear AND e.reporting_month BETWEEN 1 AND @reportingMonth
      ) e
      LEFT JOIN dbo.tb_mukt_qualification_history q
        ON q.gp_id = e.gp_id AND q.year = @qYear
      GROUP BY e.district_id
    ) d
    `,
    baseParams
  );

  const blockMedalPerformance = await query(
    `
    SELECT
      ISNULL(SUM(CASE WHEN b.goldGps > 0 THEN 1 ELSE 0 END), 0) AS blocksWithGold,
      ISNULL(SUM(CASE WHEN b.silverGps > 0 THEN 1 ELSE 0 END), 0) AS blocksWithSilver,
      ISNULL(SUM(CASE WHEN b.bronzeGps > 0 THEN 1 ELSE 0 END), 0) AS blocksWithBronze,
      COUNT(*) AS totalBlocks
    FROM (
      SELECT
        e.block_id,
        ISNULL(SUM(CASE WHEN q.medal = 'GOLD' THEN 1 ELSE 0 END), 0) AS goldGps,
        ISNULL(SUM(CASE WHEN q.medal = 'SILVER' THEN 1 ELSE 0 END), 0) AS silverGps,
        ISNULL(SUM(CASE WHEN q.medal = 'BRONZE' THEN 1 ELSE 0 END), 0) AS bronzeGps
      FROM (
        SELECT DISTINCT gp_id, block_id FROM dbo.tb_mukt_entries e
        WHERE ${baseWhere} AND e.reporting_year = @qYear AND e.reporting_month BETWEEN 1 AND @reportingMonth
      ) e
      LEFT JOIN dbo.tb_mukt_qualification_history q
        ON q.gp_id = e.gp_id AND q.year = @qYear
      GROUP BY e.block_id
    ) b
    `,
    baseParams
  );

  const monthly = await query(
    `
    SELECT e.reporting_month AS month,
      COUNT(DISTINCT e.gp_id) AS gps,
      SUM(CASE WHEN e.is_qualified = 1 THEN 1 ELSE 0 END) AS qualified,
      SUM(e.tested_naat) AS tested,
      SUM(e.overall_target) AS target,
      SUM(e.testing_pending) AS pending
    FROM dbo.tb_mukt_entries e
    WHERE ${baseWhere} AND e.reporting_year = @qYear
    GROUP BY e.reporting_month
    ORDER BY e.reporting_month
    `,
    baseParams
  );

  const cumulative = await query(
    `
    SELECT
      ISNULL(SUM(e.tested_naat), 0) AS tested,
      ISNULL(SUM(e.tb_diagnosed), 0) AS diagnosed,
      ISNULL(SUM(e.prev_year_success_treatment), 0) AS previousYearTxSuccessCount,
      ISNULL(SUM(CASE WHEN ${TX_SUCCESS_MET_SQL} THEN 1 ELSE 0 END), 0) AS treatmentOver90Gps,
      ISNULL(SUM(e.poshan_received), 0) AS poshanReceived,
      ISNULL(SUM(e.poshan_eligible), 0) AS poshanEligible,
      ISNULL(SUM(e.overall_target), 0) AS target,
      ISNULL(SUM(e.testing_pending), 0) AS pending,
      ISNULL(SUM(e.poshan_pending), 0) AS poshanPending,
      COUNT(DISTINCT CASE WHEN e.is_qualified = 1 THEN e.gp_id END) AS qualifiedGps
    FROM dbo.tb_mukt_entries e
    WHERE ${baseWhere} AND e.reporting_month BETWEEN 1 AND @reportingMonth AND e.reporting_year = @qYear
    `,
    baseParams
  );

  const pendingBuckets = await query(
    `
    SELECT
      ISNULL(SUM(CASE WHEN g.pending BETWEEN 1 AND 10 THEN 1 ELSE 0 END), 0) AS bucket1to10,
      ISNULL(SUM(CASE WHEN g.pending BETWEEN 11 AND 20 THEN 1 ELSE 0 END), 0) AS bucket11to20,
      ISNULL(SUM(CASE WHEN g.pending BETWEEN 21 AND 30 THEN 1 ELSE 0 END), 0) AS bucket21to30,
      ISNULL(SUM(CASE WHEN g.pending BETWEEN 31 AND 50 THEN 1 ELSE 0 END), 0) AS bucket31to50,
      ISNULL(SUM(CASE WHEN g.pending > 50 THEN 1 ELSE 0 END), 0) AS bucketAbove50
    FROM (
      SELECT e.gp_id, SUM(e.testing_pending) AS pending
      FROM dbo.tb_mukt_entries e
      WHERE ${baseWhere} AND e.reporting_year = @qYear AND e.reporting_month BETWEEN 1 AND @reportingMonth
      GROUP BY e.gp_id
    ) g
    `,
    baseParams
  );

  // Prev-year medals for GPs that have submitted entries in the selected (current) year.
  const previousYearMedals = await query(
    `
    SELECT
      ISNULL(SUM(CASE WHEN q.medal = 'BRONZE' THEN 1 ELSE 0 END), 0) AS prevBronzeGps,
      ISNULL(SUM(CASE WHEN q.medal = 'SILVER' THEN 1 ELSE 0 END), 0) AS prevSilverGps,
      ISNULL(SUM(CASE WHEN q.medal = 'GOLD' THEN 1 ELSE 0 END), 0) AS prevGoldGps
    FROM dbo.tb_mukt_qualification_history q
    INNER JOIN (
      SELECT DISTINCT gp_id
      FROM dbo.tb_mukt_entries e
      WHERE ${scopeNoYear}
        AND e.reporting_year = @qYear
    ) e ON e.gp_id = q.gp_id
    WHERE q.year = @prevYear
    `,
    scopeNoYearParams
  );

  // Previous-year testing volume (same month / Jan?To window), matched by GP scope only.
  // Does not change eligibility or treatment-success logic.
  const previousYearTesting = await query(
    `
    SELECT
      ISNULL(SUM(CASE WHEN e.reporting_month = @reportingMonth THEN e.tested_naat ELSE 0 END), 0) AS testedNaatPrevMonth,
      ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.tested_naat ELSE 0 END), 0) AS testedNaatPrevYtd
    FROM dbo.tb_mukt_entries e
    WHERE ${scopeNoYear}
      AND e.reporting_year = @prevYear
    `,
    scopeNoYearParams
  );

  // Overview-parity KPIs ? exact same definitions as newDashboard AGG_COLUMNS / getMasterTotals.
  // Respects From/To period range when provided; defaults to Jan..reportingMonth of selected year.
  const parityTo = parseYearMonth(filters.dateTo) || { year, month: reportingMonth };
  const parityFrom = parseYearMonth(filters.dateFrom) || { year: parityTo.year, month: 1 };
  const parityParams = {
    ...scopeNoYearParams,
    pFromYear: parityFrom.year,
    pFromMonth: parityFrom.month,
    pToYear: parityTo.year,
    pToMonth: parityTo.month,
  };

  const overviewParity = await query(
    `
    SELECT
      COUNT(*) AS reportingGps,
      COUNT(DISTINCT g.district_id) AS reportingDistricts,
      COUNT(DISTINCT g.block_id) AS reportingBlocks,
      ISNULL(SUM(g.eligible), 0) AS eligibleGps,
      ISNULL(SUM(g.qualified), 0) AS overviewQualifiedGps,
      ISNULL(SUM(g.pendingGp), 0) AS pendingGps,
      ISNULL(SUM(CASE WHEN g.award = 'BRONZE' THEN 1 ELSE 0 END), 0) AS bronzeGps,
      ISNULL(SUM(CASE WHEN g.pendingGp = 1 AND g.pending BETWEEN 1 AND 50 THEN 1 ELSE 0 END), 0) AS pendingBelow50,
      ISNULL(SUM(CASE WHEN g.pendingGp = 1 AND g.pending > 50 THEN 1 ELSE 0 END), 0) AS pendingAbove50Gps,
      ISNULL(SUM(CASE WHEN g.cases = 0 THEN 1 ELSE 0 END), 0) AS zeroCaseGps,
      ISNULL(SUM(CASE WHEN g.eligible = 1 AND g.cases = 0 AND g.pending > 0 THEN 1 ELSE 0 END), 0) AS zeroCasePendingGps,
      ISNULL(SUM(CASE WHEN g.poshanPending > 0 THEN 1 ELSE 0 END), 0) AS poshanPendingGps
    FROM (
      SELECT
        base.gp_id,
        base.district_id,
        base.block_id,
        base.cases,
        base.poshanPending,
        base.award,
        base.eligible,
        CASE WHEN base.eligible = 1 AND base.tests >= base.target THEN 1 ELSE 0 END AS qualified,
        CASE WHEN base.eligible = 1 AND base.tests < base.target THEN 1 ELSE 0 END AS pendingGp,
        CASE
          WHEN base.eligible = 1 AND base.target > base.tests
          THEN CAST(ROUND(base.target - base.tests, 0) AS INT)
          ELSE 0
        END AS pending
      FROM (
        SELECT
          e.gp_id,
          MAX(e.district_id) AS district_id,
          MAX(e.block_id) AS block_id,
          ISNULL(MAX(e.gp_population), 0) AS pop,
          ISNULL(SUM(ISNULL(e.tested_naat, 0)), 0) AS tests,
          ISNULL(SUM(ISNULL(e.tb_diagnosed, 0)), 0) AS cases,
          CASE
            WHEN ISNULL(MAX(e.gp_population), 0) > 0
            THEN CAST(CEILING(ISNULL(MAX(e.gp_population), 0) * 30 / 1000.0) AS INT)
            ELSE 0
          END AS target,
          CASE
            WHEN ISNULL(MAX(e.gp_population), 0) > 0
             AND ISNULL(SUM(ISNULL(e.tb_diagnosed, 0)), 0) * 1000.0 <= ISNULL(MAX(e.gp_population), 0)
            THEN 1 ELSE 0
          END AS eligible,
          CASE
            WHEN ISNULL(SUM(ISNULL(e.poshan_consented, 0)), 0) > ISNULL(SUM(ISNULL(e.poshan_received, 0)), 0)
            THEN ISNULL(SUM(ISNULL(e.poshan_consented, 0)), 0) - ISNULL(SUM(ISNULL(e.poshan_received, 0)), 0)
            ELSE 0
          END AS poshanPending,
          CASE
            WHEN MAX(q.medal) IN ('BRONZE', 'SILVER', 'GOLD') THEN MAX(q.medal)
            ELSE 'NOT_QUALIFIED'
          END AS award
        FROM dbo.tb_mukt_entries e
        LEFT JOIN dbo.tb_mukt_qualification_history q
          ON q.gp_id = e.gp_id AND q.year = @pToYear AND q.district_id = e.district_id
        WHERE ${scopeNoYear}
          AND (e.reporting_year > @pFromYear OR (e.reporting_year = @pFromYear AND e.reporting_month >= @pFromMonth))
          AND (e.reporting_year < @pToYear OR (e.reporting_year = @pToYear AND e.reporting_month <= @pToMonth))
        GROUP BY e.gp_id
      ) base
    ) g
    `,
    parityParams
  );

  // Exact same master totals + historical Silver/Gold medals (2024..pToYear-1) matched by stable DB IDs.
  const masterParams = { pToYear: parityTo.year };
  const districtFilter = ['ISNULL(d.IsDeleted, 0) = 0'];
  const blockFilter = ['ISNULL(b.IsDeleted, 0) = 0'];
  const gpFilter = ['ISNULL(g.IsDeleted, 0) = 0'];
  const histFilter = [
    'ISNULL(g.IsDeleted, 0) = 0',
    'q.year >= 2024',
    'q.year < @pToYear',
    'q.district_id = g.FK_DistrictID',
  ];
  const scopeDivisionId = baseParams.scopeDivisionId || baseParams.divisionId;
  const scopeDistrictId = baseParams.scopeDistrictId || baseParams.districtId;
  const scopeBlockId = baseParams.scopeBlockId || baseParams.blockId;
  const scopeGpId = baseParams.scopeGpId || baseParams.gpId;
  if (scopeDivisionId) {
    masterParams.divisionId = scopeDivisionId;
    districtFilter.push('d.FK_DivisionID = @divisionId');
    blockFilter.push('b.FK_DivisionID = @divisionId');
    gpFilter.push('g.FK_DivisionID = @divisionId');
    histFilter.push('g.FK_DivisionID = @divisionId');
  }
  if (scopeDistrictId) {
    masterParams.districtId = scopeDistrictId;
    districtFilter.push('d.PK_UniqueID = @districtId');
    blockFilter.push('b.FK_DistrictID = @districtId');
    gpFilter.push('g.FK_DistrictID = @districtId');
    histFilter.push('g.FK_DistrictID = @districtId');
  }
  if (scopeBlockId) {
    masterParams.blockId = scopeBlockId;
    blockFilter.push('b.PK_UniqueID = @blockId');
    gpFilter.push('g.FK_BlockID = @blockId');
    histFilter.push('g.FK_BlockID = @blockId');
  }
  if (scopeGpId) {
    masterParams.gpId = scopeGpId;
    gpFilter.push('g.PK_UniqueId = @gpId');
    histFilter.push('q.gp_id = @gpId');
  }

  const [masterCounts, histMedals] = await Promise.all([
    query(
      `
      SELECT
        (SELECT COUNT(*) FROM dbo.District d WHERE ${districtFilter.join(' AND ')}) AS totalDistricts,
        (SELECT COUNT(*) FROM dbo.Block b WHERE ${blockFilter.join(' AND ')}) AS totalBlocks,
        (SELECT COUNT(*) FROM dbo.GramPanchayat g WHERE ${gpFilter.join(' AND ')}) AS totalGpsMaster
      `,
      masterParams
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
      WHERE ${histFilter.join(' AND ')}
      `,
      masterParams
    ),
  ]);

  const parity = overviewParity.recordset[0] || {};
  const master = masterCounts.recordset[0] || {};
  const hist = histMedals.recordset[0] || {};

  return {
    reportingMonth,
    year,
    kpis: {
      ...kpi.recordset[0],
      ...pendingBuckets.recordset[0],
      ...previousYearMedals.recordset[0],
      ...monthKpi.recordset[0],
      ...ytdKpi.recordset[0],
      ...previousYearTesting.recordset[0],
      ...districtMedalPerformance.recordset[0],
      ...blockMedalPerformance.recordset[0],
      // Overview values win for shared card names (bronze/eligible/totals/etc.)
      ...parity,
      ...master,
      silverGps: Number(hist.silverGps) || 0,
      goldGps: Number(hist.goldGps) || 0,
      districtsWithSilver: Number(hist.districtsWithSilver) || 0,
      districtsWithGold: Number(hist.districtsWithGold) || 0,
      blocksWithSilver: Number(hist.blocksWithSilver) || 0,
      blocksWithGold: Number(hist.blocksWithGold) || 0,
      totalGps: master.totalGpsMaster,
      pendingAbove50: parity.pendingAbove50Gps ?? pendingBuckets.recordset[0]?.bucketAbove50,
      overviewQualifiedGps: parity.overviewQualifiedGps,
    },
    monthly: monthly.recordset,
    cumulativeYtd: cumulative.recordset[0],
  };
}

async function getRankings(user, filters) {
  const { whereSql, params } = applyScope(user, filters);

  const gpRanking = await query(
    `
    SELECT TOP 100
      e.gp_id AS gpId, MAX(e.gp_name) AS gpName,
      MAX(e.block_name) AS blockName, MAX(e.district_name) AS districtName,
      SUM(e.testing_pending) AS testingPending,
      SUM(e.tested_naat) AS testingCompleted,
      MAX(CAST(e.is_qualified AS INT)) AS isQualified
    FROM dbo.tb_mukt_entries e
    WHERE ${whereSql}
    GROUP BY e.gp_id
    ORDER BY SUM(e.testing_pending) ASC
    `,
    params
  );

  const pendingDesc = await query(
    `
    SELECT TOP 10
      e.gp_id AS gpId, MAX(e.gp_name) AS gpName, MAX(e.block_name) AS blockName,
      MAX(e.district_name) AS districtName, SUM(e.testing_pending) AS testingPending
    FROM dbo.tb_mukt_entries e
    WHERE ${whereSql}
    GROUP BY e.gp_id
    ORDER BY SUM(e.testing_pending) DESC
    `,
    params
  );

  const pendingAsc = await query(
    `
    SELECT TOP 10
      e.gp_id AS gpId, MAX(e.gp_name) AS gpName, MAX(e.block_name) AS blockName,
      MAX(e.district_name) AS districtName, SUM(e.testing_pending) AS testingPending
    FROM dbo.tb_mukt_entries e
    WHERE ${whereSql}
    GROUP BY e.gp_id
    ORDER BY SUM(e.testing_pending) ASC
    `,
    params
  );

  const blockRanking = await query(
    `
    SELECT
      e.block_id AS blockId, MAX(e.block_name) AS blockName,
      COUNT(DISTINCT e.gp_id) AS totalGps,
      COUNT(DISTINCT CASE WHEN e.is_qualified = 1 THEN e.gp_id END) AS qualifiedGps,
      SUM(e.testing_pending) AS testingPending
    FROM dbo.tb_mukt_entries e
    WHERE ${whereSql}
    GROUP BY e.block_id
    ORDER BY qualifiedGps DESC, testingPending ASC
    `,
    params
  );

  const districtRanking = await query(
    `
    SELECT
      e.district_id AS districtId, MAX(e.district_name) AS districtName,
      COUNT(DISTINCT e.gp_id) AS totalGps,
      COUNT(DISTINCT CASE WHEN e.is_qualified = 1 THEN e.gp_id END) AS qualifiedGps,
      SUM(e.testing_pending) AS testingPending
    FROM dbo.tb_mukt_entries e
    WHERE ${whereSql}
    GROUP BY e.district_id
    ORDER BY qualifiedGps DESC, testingPending ASC
    `,
    params
  );

  const year = Number(filters.year) || new Date().getFullYear();
  const reportingMonth = Number(filters.reportingMonth) || new Date().getMonth() + 1;
  params.qYear = year;
  params.prevYear = year - 1;
  params.reportingMonth = reportingMonth;

  // Year-scoped (no single-month lock) so month + YTD columns can both be computed
  const { whereSql: lineWhere, params: lineParams } = applyScope(user, {
    ...filters,
    reportingMonth: undefined,
    monthFrom: undefined,
    monthTo: undefined,
  });
  lineParams.qYear = year;
  lineParams.prevYear = year - 1;
  lineParams.reportingMonth = reportingMonth;

  const qualifiedList = await query(
    `
    SELECT
      e.gp_id AS gpId,
      MAX(e.gp_name) AS gpName,
      MAX(e.gp_code) AS gpCode,
      MAX(e.block_name) AS blockName,
      MAX(e.block_code) AS blockCode,
      MAX(e.district_name) AS districtName,
      MAX(e.district_code) AS districtCode,
      MAX(e.gp_population) AS gpPopulation,
      ISNULL(NULLIF(MAX(e.tb_unit_name), ''), 'N/A') AS tbUnitName,
      MAX(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN CAST(e.is_qualified AS INT) ELSE 0 END) AS isQualified,
      MAX(q.medal) AS medal,
      MAX(pq.medal) AS previousMedal
    FROM dbo.tb_mukt_entries e
    LEFT JOIN dbo.tb_mukt_qualification_history q
      ON q.gp_id = e.gp_id AND q.year = @qYear AND q.district_id = e.district_id
    LEFT JOIN dbo.tb_mukt_qualification_history pq
      ON pq.gp_id = e.gp_id AND pq.year = @prevYear AND pq.district_id = e.district_id
    WHERE ${lineWhere} AND e.reporting_year = @qYear
    GROUP BY e.gp_id
    ORDER BY MAX(e.district_name), MAX(e.block_name), MAX(e.gp_name)
    `,
    lineParams
  );

  const tbUnitGpLineList = await query(
    `
    SELECT
      N'Uttar Pradesh' AS stateName,
      MAX(e.district_code) AS districtCode,
      MAX(e.district_name) AS districtName,
      MAX(e.block_code) AS blockCode,
      MAX(e.block_name) AS blockName,
      e.gp_id AS gpId,
      MAX(e.gp_code) AS gpCode,
      MAX(e.gp_name) AS gpName,
      MAX(e.gp_population) AS gpPopulation,
      MAX(e.village_code) AS villageCode,
      MAX(e.village_name) AS villageName,
      MAX(e.village_population) AS villagePopulation,
      ISNULL(NULLIF(MAX(e.tb_unit_name), ''), 'N/A') AS tbUnitName,
      ISNULL(SUM(CASE WHEN e.reporting_month = @reportingMonth THEN e.tested_naat ELSE 0 END), 0) AS testedNaatMonth,
      ISNULL(MAX(prevt.testedNaatPrevMonth), 0) AS testedNaatPrevMonth,
      ISNULL(SUM(CASE WHEN e.reporting_month = @reportingMonth THEN e.tb_diagnosed ELSE 0 END), 0) AS diagnosedMonth,
      ISNULL(SUM(CASE WHEN e.reporting_month = @reportingMonth THEN e.prev_year_success_treatment ELSE 0 END), 0) AS treatmentOver90Month,
      ISNULL(SUM(CASE WHEN e.reporting_month = @reportingMonth THEN e.poshan_received ELSE 0 END), 0) AS poshanReceivedMonth,
      ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.tested_naat ELSE 0 END), 0) AS testedNaatYtd,
      ISNULL(MAX(prevt.testedNaatPrevYtd), 0) AS testedNaatPrevYtd,
      ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.tb_diagnosed ELSE 0 END), 0) AS diagnosedYtd,
      ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.prev_year_success_treatment ELSE 0 END), 0) AS treatmentOver90Ytd,
      ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.poshan_received ELSE 0 END), 0) AS poshanReceivedYtd,
      ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.testing_pending ELSE 0 END), 0) AS testingPendingYtd,
      ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.poshan_pending ELSE 0 END), 0) AS poshanPendingYtd,
      CASE
        WHEN ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.testing_pending ELSE 0 END), 0) BETWEEN 1 AND 10 THEN '1-10'
        WHEN ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.testing_pending ELSE 0 END), 0) BETWEEN 11 AND 20 THEN '11-20'
        WHEN ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.testing_pending ELSE 0 END), 0) BETWEEN 21 AND 30 THEN '21-30'
        WHEN ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.testing_pending ELSE 0 END), 0) BETWEEN 31 AND 50 THEN '31-50'
        WHEN ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.testing_pending ELSE 0 END), 0) > 50 THEN 'Above 50'
        ELSE '0'
      END AS testingPendingBucket,
      MAX(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN CAST(e.is_qualified AS INT) ELSE 0 END) AS isQualified,
      MAX(q.medal) AS medal,
      MAX(pq.medal) AS previousMedal,
      -- legacy aliases used by district/block views
      ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.tested_naat ELSE 0 END), 0) AS testedNaat,
      ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.tb_diagnosed ELSE 0 END), 0) AS tbDiagnosed,
      ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.poshan_received ELSE 0 END), 0) AS poshanReceived,
      ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.poshan_eligible ELSE 0 END), 0) AS poshanEligible,
      ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.testing_pending ELSE 0 END), 0) AS testingPending,
      ISNULL(SUM(CASE WHEN e.reporting_month BETWEEN 1 AND @reportingMonth THEN e.poshan_pending ELSE 0 END), 0) AS poshanPending
    FROM dbo.tb_mukt_entries e
    LEFT JOIN dbo.tb_mukt_qualification_history q
      ON q.gp_id = e.gp_id AND q.year = @qYear AND q.district_id = e.district_id
    LEFT JOIN dbo.tb_mukt_qualification_history pq
      ON pq.gp_id = e.gp_id AND pq.year = @prevYear AND pq.district_id = e.district_id
    LEFT JOIN (
      SELECT
        p.gp_id,
        p.district_id,
        ISNULL(SUM(CASE WHEN p.reporting_month = @reportingMonth THEN p.tested_naat ELSE 0 END), 0) AS testedNaatPrevMonth,
        ISNULL(SUM(CASE WHEN p.reporting_month BETWEEN 1 AND @reportingMonth THEN p.tested_naat ELSE 0 END), 0) AS testedNaatPrevYtd
      FROM dbo.tb_mukt_entries p
      WHERE p.status = 'SUBMITTED'
        AND p.reporting_year = @prevYear
      GROUP BY p.gp_id, p.district_id
    ) prevt ON prevt.gp_id = e.gp_id AND prevt.district_id = e.district_id
    WHERE ${lineWhere} AND e.reporting_year = @qYear
    GROUP BY e.gp_id, e.tb_unit_name
    ORDER BY MAX(e.district_name), MAX(e.block_name), MAX(e.gp_name), e.tb_unit_name
    `,
    lineParams
  );

  const topDistricts = await query(
    `
    SELECT TOP 10
      e.district_id AS districtId, MAX(e.district_name) AS districtName,
      COUNT(DISTINCT e.gp_id) AS totalGps,
      COUNT(DISTINCT CASE WHEN e.is_qualified = 1 THEN e.gp_id END) AS qualifiedGps,
      SUM(e.testing_pending) AS testingPending
    FROM dbo.tb_mukt_entries e
    WHERE ${whereSql}
    GROUP BY e.district_id
    ORDER BY SUM(e.testing_pending) ASC
    `,
    params
  );

  const bottomDistricts = await query(
    `
    SELECT TOP 10
      e.district_id AS districtId, MAX(e.district_name) AS districtName,
      COUNT(DISTINCT e.gp_id) AS totalGps,
      COUNT(DISTINCT CASE WHEN e.is_qualified = 1 THEN e.gp_id END) AS qualifiedGps,
      SUM(e.testing_pending) AS testingPending
    FROM dbo.tb_mukt_entries e
    WHERE ${whereSql}
    GROUP BY e.district_id
    ORDER BY SUM(e.testing_pending) DESC
    `,
    params
  );

  const topBlocks = await query(
    `
    SELECT TOP 10
      e.block_id AS blockId, MAX(e.block_name) AS blockName, MAX(e.district_name) AS districtName,
      COUNT(DISTINCT e.gp_id) AS totalGps,
      COUNT(DISTINCT CASE WHEN e.is_qualified = 1 THEN e.gp_id END) AS qualifiedGps,
      SUM(e.testing_pending) AS testingPending
    FROM dbo.tb_mukt_entries e
    WHERE ${whereSql}
    GROUP BY e.block_id
    ORDER BY SUM(e.testing_pending) ASC
    `,
    params
  );

  const bottomBlocks = await query(
    `
    SELECT TOP 10
      e.block_id AS blockId, MAX(e.block_name) AS blockName, MAX(e.district_name) AS districtName,
      COUNT(DISTINCT e.gp_id) AS totalGps,
      COUNT(DISTINCT CASE WHEN e.is_qualified = 1 THEN e.gp_id END) AS qualifiedGps,
      SUM(e.testing_pending) AS testingPending
    FROM dbo.tb_mukt_entries e
    WHERE ${whereSql}
    GROUP BY e.block_id
    ORDER BY SUM(e.testing_pending) DESC
    `,
    params
  );

  return {
    gpRanking: gpRanking.recordset,
    top10LeastPending: pendingAsc.recordset,
    bottom10MostPending: pendingDesc.recordset,
    blockRanking: blockRanking.recordset,
    districtRanking: districtRanking.recordset,
    top10Districts: topDistricts.recordset,
    bottom10Districts: bottomDistricts.recordset,
    top10Blocks: topBlocks.recordset,
    bottom10Blocks: bottomBlocks.recordset,
    qualifiedGpList: qualifiedList.recordset.filter((r) => Number(r.isQualified) === 1),
    gpStatusLineList: qualifiedList.recordset,
    tbUnitGpLineList: tbUnitGpLineList.recordset,
  };
}

async function exportWorkbook(user, filters) {
  const summary = await getSummary(user, filters);
  const rankings = await getRankings(user, filters);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'TB Mukt UP';
  const k = summary.kpis || {};

  const listSheet = workbook.addWorksheet('Line List');
  listSheet.addRow([
    'State Name',
    'District Code',
    'District Name',
    'Block Code',
    'Block Name',
    'GP Code',
    'GP Name',
    'GP Population',
    'TB Unit Name',
    'Presumptive tested NAAT (Reporting month)',
    'Presumptive tested NAAT (Previous year, same month)',
    'TB diagnosed among tested (Reporting month)',
    'Prev-year Tx success >=92% (Reporting month)',
    'Poshan Potli received (Reporting month)',
    'Presumptive tested NAAT (Jan-reporting month)',
    'Presumptive tested NAAT (Previous year, Jan-same month)',
    'TB diagnosed among tested (Jan-reporting month)',
    'Prev-year Tx success >=92% (Jan-reporting month)',
    'Poshan Potli received (Jan–reporting month)',
    'Testing pending to qualify (Jan–reporting month)',
    'Testing pending bucket',
    'Poshan Potli pending (Jan–reporting month)',
    'GP qualified (Yes/No)',
    'Current Status (Bronze/Silver/Gold)',
    'Previous year status (Bronze/Silver/Gold)',
  ]);
  (rankings.tbUnitGpLineList || []).forEach((r) =>
    listSheet.addRow([
      r.stateName || 'Uttar Pradesh',
      r.districtCode,
      r.districtName,
      r.blockCode,
      r.blockName,
      r.gpCode,
      r.gpName,
      r.gpPopulation,
      r.tbUnitName,
      r.testedNaatMonth,
      r.testedNaatPrevMonth,
      r.diagnosedMonth,
      r.treatmentOver90Month,
      r.poshanReceivedMonth,
      r.testedNaatYtd,
      r.testedNaatPrevYtd,
      r.diagnosedYtd,
      r.treatmentOver90Ytd,
      r.poshanReceivedYtd,
      Math.round(Number(r.testingPendingYtd) || 0),
      r.testingPendingBucket,
      r.poshanPendingYtd,
      Number(r.isQualified) ? 'Yes' : 'No',
      r.medal || 'NONE',
      r.previousMedal || 'NONE',
    ])
  );

  const summarySheet = workbook.addWorksheet('Summary');
  summarySheet.addRow(['Metric', 'Value']);
  summarySheet.addRow(['Total Eligible GPs', k.eligibleGps]);
  summarySheet.addRow(['GPs Qualified', k.overviewQualifiedGps]);
  summarySheet.addRow(['Pending GPs', k.pendingGps]);
  summarySheet.addRow(['Tests Pending Below 50', k.pendingBelow50]);
  summarySheet.addRow(['Tests Pending Above 50', k.pendingAbove50]);
  summarySheet.addRow(['Bronze GPs', k.bronzeGps]);
  summarySheet.addRow(['Silver GPs (Prev. Years)', k.silverGps]);
  summarySheet.addRow(['Gold GPs (Prev. Years)', k.goldGps]);
  summarySheet.addRow(['Testing pending bucket 1-10', k.bucket1to10]);
  summarySheet.addRow(['Testing pending bucket 11-20', k.bucket11to20]);
  summarySheet.addRow(['Testing pending bucket 21-30', k.bucket21to30]);
  summarySheet.addRow(['Testing pending bucket 31-50', k.bucket31to50]);
  summarySheet.addRow(['Testing pending bucket Above 50', k.bucketAbove50]);
  summarySheet.addRow(['Districts with Gold GPs', k.districtsWithGold]);
  summarySheet.addRow(['Districts with Silver GPs', k.districtsWithSilver]);
  summarySheet.addRow(['Districts with Bronze GPs', k.districtsWithBronze]);
  summarySheet.addRow(['Blocks with Gold GPs', k.blocksWithGold]);
  summarySheet.addRow(['Blocks with Silver GPs', k.blocksWithSilver]);
  summarySheet.addRow(['Blocks with Bronze GPs', k.blocksWithBronze]);

  const rankSheet = workbook.addWorksheet('Rankings');
  rankSheet.addRow(['Rank Type', 'Name', 'Qualified GPs', 'Total GPs', 'Testing Pending']);
  const pendingInt = (v) => Math.round(Number(v) || 0);
  (rankings.top10Districts || []).forEach((r) =>
    rankSheet.addRow(['Top 10 Districts (least pending)', r.districtName, r.qualifiedGps, r.totalGps, pendingInt(r.testingPending)])
  );
  (rankings.bottom10Districts || []).forEach((r) =>
    rankSheet.addRow(['Bottom 10 Districts (most pending)', r.districtName, r.qualifiedGps, r.totalGps, pendingInt(r.testingPending)])
  );
  (rankings.top10Blocks || []).forEach((r) =>
    rankSheet.addRow(['Top 10 Blocks (least pending)', r.blockName, r.qualifiedGps, r.totalGps, pendingInt(r.testingPending)])
  );
  (rankings.bottom10Blocks || []).forEach((r) =>
    rankSheet.addRow(['Bottom 10 Blocks (most pending)', r.blockName, r.qualifiedGps, r.totalGps, pendingInt(r.testingPending)])
  );

  const buffer = await workbook.xlsx.writeBuffer();
  return buffer;
}

function assertDashboardAccess(user, level) {
  const map = {
    state: ['STATE'],
    district: ['STATE', 'DIVISION', 'DISTRICT'],
    block: ['STATE', 'DIVISION', 'DISTRICT', 'TEHSIL', 'BLOCK'],
  };
  if (!(map[level] || []).includes(user.role) && user.role !== 'STATE') {
    // Allow higher roles always; lower roles to their level
    if (level === 'block' && ['GP', 'VILLAGE'].includes(user.role)) {
      throw new AppError('Use GP-scoped views for your role', 403);
    }
  }
}

module.exports = {
  getSummary,
  getRankings,
  getAvailablePeriods,
  exportWorkbook,
  assertDashboardAccess,
};
