import assert from "node:assert/strict";
import test from "node:test";
import {
  advanceBillingDate,
  overdueBillingPeriods,
} from "./billing-calendar.js";

test("month-end anchors survive a short month and cross-year renewal", () => {
  assert.equal(advanceBillingDate("2026-12-31", "monthly"), "2027-01-31");
  const feb = advanceBillingDate("2027-01-31", "monthly");
  assert.equal(feb, "2027-02-28");
  assert.equal(advanceBillingDate(feb, "monthly", "2027-01-31"), "2027-03-31");
  assert.equal(advanceBillingDate("2028-02-29", "monthly"), "2028-03-31");
});

test("a non-month-end day resumes after clamping", () => {
  const feb = advanceBillingDate("2027-01-30", "monthly");
  assert.equal(feb, "2027-02-28");
  assert.equal(advanceBillingDate(feb, "monthly", "2027-01-30"), "2027-03-30");
});

test("a February 29 yearly anchor returns in the next leap year", () => {
  assert.equal(advanceBillingDate("2024-02-29", "yearly"), "2025-02-28");
  assert.equal(
    advanceBillingDate("2027-02-28", "yearly", "2024-02-29"),
    "2028-02-29",
  );
  assert.equal(advanceBillingDate("2027-02-28", "yearly"), "2028-02-28");
});

test("catch-up goes to the first period end on or after the business day", () => {
  assert.equal(
    overdueBillingPeriods("2026-01-31", "monthly", null, "2026-01-31"),
    0,
  );
  assert.equal(
    overdueBillingPeriods("2026-01-31", "monthly", null, "2026-03-31"),
    2,
  );
  assert.equal(
    overdueBillingPeriods("2026-01-31", "monthly", null, "2026-04-01"),
    3,
  );
  assert.equal(
    overdueBillingPeriods("2024-02-29", "yearly", null, "2028-02-28"),
    4,
  );
  assert.equal(
    overdueBillingPeriods("2024-02-29", "yearly", null, "2028-03-01"),
    5,
  );
  assert.equal(advanceBillingDate(null, "monthly"), null);
  assert.equal(advanceBillingDate("9999-12-31", "yearly"), null);
});
