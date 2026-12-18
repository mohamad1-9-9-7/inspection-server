// utils/multiPerDay.cjs
// Report types that legitimately file SEVERAL records on the same day.
// Everything else keeps the one-record-per-(company, type, reportDate) rule
// (unique index ux_reports_type_reportdate, db/schema.cjs).
//
// For these types a record is identified by its id only: create = POST,
// update = PUT /api/reports/:id. The date-keyed writes (PUT /api/reports and
// PUT /api/reports/:type) would overwrite EVERY record of that day, so they
// refuse these types.
const MULTI_PER_DAY_TYPES = Object.freeze([
  "maintenance",            // many requests per day, each with its own requestNo
  "qcs_product_rejection",  // QCS: one record per rejected product, several a day
]);

const isMultiPerDay = (type) => MULTI_PER_DAY_TYPES.includes(String(type || ""));

/** SQL list literal: 'a','b' (types are fixed strings above, still escaped). */
const multiPerDaySqlList = () =>
  MULTI_PER_DAY_TYPES.map((t) => `'${String(t).replace(/'/g, "''")}'`).join(",");

module.exports = { MULTI_PER_DAY_TYPES, isMultiPerDay, multiPerDaySqlList };
