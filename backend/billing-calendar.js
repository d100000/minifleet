function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// Derive every anniversary from the original anchor. A short February must
// not turn a 30th-of-the-month subscription into a 28th-of-the-month one.
export function advanceBillingDate(
  expiresOn,
  cycle,
  anchorOn = expiresOn,
  periods = 1,
) {
  if (!expiresOn || !["monthly", "yearly"].includes(cycle)) return null;
  const [year, month] = expiresOn.split("-").map(Number);
  const [anchorYear, anchorMonth, anchorDay] = (anchorOn || expiresOn)
    .split("-")
    .map(Number);
  const index =
    year * 12 + month - 1 + periods * (cycle === "monthly" ? 1 : 12);
  const targetYear = Math.floor(index / 12),
    targetMonth = (index % 12) + 1;
  if (targetYear > 9999) return null;
  const lastDay = daysInMonth(targetYear, targetMonth);
  const monthEnd =
    cycle === "monthly" && anchorDay === daysInMonth(anchorYear, anchorMonth);
  const targetDay = monthEnd ? lastDay : Math.min(anchorDay, lastDay);
  return [
    String(targetYear),
    String(targetMonth).padStart(2, "0"),
    String(targetDay).padStart(2, "0"),
  ].join("-");
}

export function overdueBillingPeriods(expiresOn, cycle, anchorOn, asOf) {
  if (expiresOn >= asOf) return 0;
  const [year, month] = expiresOn.split("-").map(Number);
  const [targetYear, targetMonth] = asOf.split("-").map(Number);
  const months = (targetYear - year) * 12 + targetMonth - month;
  const elapsed = Math.max(
    1,
    cycle === "yearly" ? Math.floor(months / 12) : months,
  );
  const end = advanceBillingDate(expiresOn, cycle, anchorOn, elapsed);
  return end && end < asOf ? elapsed + 1 : elapsed;
}
