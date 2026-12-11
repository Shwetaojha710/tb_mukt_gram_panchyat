const tuDirectory = require('../services/tuDirectory.service');

async function meta(req, res, next) {
  try {
    const data = await tuDirectory.getMeta(req.user);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function summary(req, res, next) {
  try {
    const data = await tuDirectory.getSummary(req.user, {
      year: req.query.year,
      q: req.query.q,
    });
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function districtDetail(req, res, next) {
  try {
    const data = await tuDirectory.getDistrictDetail(req.user, {
      year: req.query.year,
      district: req.query.district,
    });
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function yearData(req, res, next) {
  try {
    const data = await tuDirectory.getYearData(req.user, {
      year: req.query.year,
      sheet: req.query.sheet,
      q: req.query.q,
      district: req.query.district,
    });
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function exportYearData(req, res, next) {
  try {
    const buffer = await tuDirectory.exportYearDataWorkbook(req.user, {
      year: req.query.year,
      sheet: req.query.sheet,
      q: req.query.q,
    });
    const year = Number(req.query.year) || 2025;
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="tbmp-year-data-${year}.xlsx"`
    );
    res.send(Buffer.from(buffer));
  } catch (err) {
    next(err);
  }
}

module.exports = { meta, summary, districtDetail, yearData, exportYearData };
