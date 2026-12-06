function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// Derive every anniversary from the original anchor. A short February must
// not turn a 30th-of-the-month subscription into a 28th-of-the-month one.
export function advanceBillingDate(expiresOn, cycle, anchorOn = expiresOn) {
  if (!expiresOn || !["monthly", "yearly"].includes(cycle)) return null;
  const [year, month] = expiresOn.split("-").map(Number);
  const [anchorYear, anchorMonth, anchorDay] = (anchorOn || expiresOn)
    .split("-")
    .map(Number);
  const index = year * 12 + month - 1 + (cycle === "monthly" ? 1 : 12);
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
