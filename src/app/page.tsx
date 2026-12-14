"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { InvoiceRow } from "@/lib/sheets";

type SortKey = "invoiceNo" | "guestName" | "saleDate" | "centerName" | "due" | "collected" | "nextPaymentDate";
type SortDir = "asc" | "desc";

function formatINR(n: number): string {
  return new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(Math.round(n));
}

function hasPaymentPlan(row: InvoiceRow): boolean {
  return Boolean(row.payment1Date);
}

const EXPORT_COLUMNS: { label: string; get: (r: InvoiceRow) => string | number }[] = [
  { label: "Sale Date", get: (r) => r.saleDate },
  { label: "Invoice No", get: (r) => r.invoiceNo },
  { label: "Guest Name", get: (r) => r.guestName },
  { label: "Guest Code", get: (r) => r.guestCode },
  { label: "Center", get: (r) => r.centerName },
  { label: "Item", get: (r) => r.itemName },
  { label: "Item Type", get: (r) => r.itemType },
  { label: "Sold By", get: (r) => r.soldBy },
  { label: "Created By", get: (r) => r.invoiceCreatedBy },
  { label: "Sales (Inc. Tax)", get: (r) => r.salesIncTax },
  { label: "Collected", get: (r) => r.collected },
  { label: "Due", get: (r) => r.due },
  { label: "Next Payment Date", get: (r) => r.nextPaymentDate },
  { label: "Approval Code", get: (r) => r.approvalCode },
  { label: "1st Payment Date", get: (r) => r.payment1Date },
  { label: "1st Payment Amount", get: (r) => r.payment1Amount ?? "" },
  { label: "2nd Payment Date", get: (r) => r.payment2Date },
  { label: "2nd Payment Amount", get: (r) => r.payment2Amount ?? "" },
  { label: "3rd Payment Date", get: (r) => r.payment3Date },
  { label: "3rd Payment Amount", get: (r) => r.payment3Amount ?? "" },
];

function csvField(value: string | number): string {
  const s = String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Exports whatever's currently on screen â€” the filtered/sorted rows the
// caller already computed â€” not the full unfiltered dataset, so the CSV
// always matches exactly what the viewer is looking at.
function exportRowsToCsv(rows: InvoiceRow[]): void {
  const lines = [
    EXPORT_COLUMNS.map((c) => csvField(c.label)).join(","),
    ...rows.map((r) => EXPORT_COLUMNS.map((c) => csvField(c.get(r))).join(",")),
  ];
  // Leading BOM so Excel opens the â‚¹ symbol and other non-ASCII text correctly.
  const blob = new Blob(["ï»¿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const today = new Date();
  const stamp = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const link = document.createElement("a");
  link.href = url;
  link.download = `due-invoices-${stamp}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

interface CollectedBucket {
  label: string;
  test: (n: number) => boolean;
}

// "â‚¹0" is its own bucket (nothing collected yet), separate from "â‚¹0 â€“
// â‚¹10,000" (some amount up to 10k). Ranges are â‚¹10,000-wide up to
// â‚¹1,50,000, then â‚¹25,000-wide beyond that â€” extended dynamically so
// every real Collected value in the data always has a bucket, however
// high amounts eventually get.
function buildCollectedBuckets(maxCollected: number): CollectedBucket[] {
  const buckets: CollectedBucket[] = [{ label: "â‚¹0", test: (n) => n === 0 }];

  let lower = 0;
  const fineStepCeiling = 150_000;
  while (lower < fineStepCeiling) {
    // Bound to fresh per-iteration consts, not the outer `lower` â€” every
    // bucket's `test` closure must capture its own range, not whatever
    // `lower` happens to hold once the loop finishes.
    const bucketLower = lower;
    const bucketUpper = bucketLower + 10_000;
    buckets.push({
      label: `â‚¹${formatINR(bucketLower)} â€“ â‚¹${formatINR(bucketUpper)}`,
      test: (n) => n > bucketLower && n <= bucketUpper,
    });
    lower = bucketUpper;
  }

  while (lower < maxCollected) {
    const bucketLower = lower;
    const bucketUpper = bucketLower + 25_000;
    buckets.push({
      label: `â‚¹${formatINR(bucketLower)} â€“ â‚¹${formatINR(bucketUpper)}`,
      test: (n) => n > bucketLower && n <= bucketUpper,
    });
    lower = bucketUpper;
  }

  return buckets;
}

// Sheet stores Sale Date and Next payment Date as "DD-MM-YYYY" (confirmed
// against the live sheet). Pure string conversion to "YYYY-MM-DD" â€” no
// Date object, no timezone ambiguity â€” so range comparisons are just
// string comparisons.
function ddmmyyyyToIso(s: string): string | null {
  const m = s.trim().match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (!m) return null;
  const [, dd, mm, yyyy] = m;
  return `${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`;
}

// Only ever called once, from the mount effect below, which stores the
// result in the todayIso state - never call this directly during render.
// The server and the viewer's own browser can disagree on which calendar
// day it is for hours at a time (different timezones), so a value read
// during the render pass can be server-side and client-side inconsistent -
// that previously made today's own date render as out-of-range/unselectable
// in the Sale Date filter. Everything that needs "today" must read the
// todayIso state (or a prop threaded from it), not call this again.
function getTodayIso(): string {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

// Earliest sale date the dashboard has data for - must match
// HISTORY_START_ISO in the Supabase sync-sales-report function, which
// back-fills due invoices from this date into due_invoices_dashboard.
const EARLIEST_SALE_DATE_ISO = "2026-09-01";

function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + days);
  const yyyy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, "0");
  const dd = String(dt.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

type PaymentUrgency = "overdue" | "soon" | null;

// "soon" = due today through 3 days out; "overdue" = anything before
// today. Only Next payment Date drives this â€” not the individual
// installment dates â€” since that's the single field staff use to track
// what's next.
function paymentUrgency(nextPaymentDate: string, todayIso: string): PaymentUrgency {
  const iso = ddmmyyyyToIso(nextPaymentDate);
  if (!iso) return null;
  if (iso < todayIso) return "overdue";
  if (iso <= addDaysIso(todayIso, 3)) return "soon";
  return null;
}

// Rounding-level noise (Sales(Inc. Tax) carries fractional-rupee tax
// math) shouldn't trip a data-quality flag â€” only a gap large enough to
// be a real entry error.
const AMOUNT_TOLERANCE = 2;

interface DataIssue {
  label: string;
  detail: string;
}

// A payment plan is written as one atomic note (per the SOP, staff type
// the full plan in a single line) â€” so whenever 1st Payment Amount is
// set, the plan is already complete, not partially filled in. That
// means the installments can always be summed and checked as soon as
// any of them exist, no "wait until all 3 are filled" logic needed.
//
// invoiceSalesTotal/invoiceDueTotal default to this row's own Sales/Due
// but should be passed as the sum across every line item on the invoice â€”
// the payment-plan note is invoice-level (identical on every item row
// of a multi-item invoice), while Sales (Inc. Tax) and Due are per line
// item, so comparing the plan against a single item's share of a
// multi-item invoice flags a false mismatch every time (confirmed live:
// GKR68693, a 2-item invoice, has its real plan compared against each
// item's ~28%/72% split instead of the invoice's actual total).
function getDataIssues(
  row: InvoiceRow,
  invoiceSalesTotal: number = row.salesIncTax,
  invoiceDueTotal: number = row.due,
): DataIssue[] {
  const issues: DataIssue[] = [];

  if (row.payment1Amount != null) {
    // A plan on file legitimately sums to one of two things: the FULL
    // sale (written up front, before anything was collected - the common
    // case, past installments already collected included), or just what's
    // still Due (written later, for the remainder, after a deposit was
    // already collected outside the plan - confirmed live on BLRR23096:
    // â‚¹25,000 collected + a single â‚¹1,25,000 installment for the
    // â‚¹1,25,001 still due). Per the user, 2026-11-10: the second pattern
    // is intentional, not a data error, so only flag when the plan
    // matches neither - checked against a sample of invoices with a plan
    // on file, 15/17 matched Sales, 2/17 (incl. BLRR23096) matched Due.
    const planTotal = (row.payment1Amount ?? 0) + (row.payment2Amount ?? 0) + (row.payment3Amount ?? 0);
    const diff = planTotal - invoiceSalesTotal;
    const matchesDue = Math.abs(planTotal - invoiceDueTotal) <= AMOUNT_TOLERANCE;
    if (Math.abs(diff) > AMOUNT_TOLERANCE && !matchesDue) {
      issues.push({
        label: "Payment plan doesn't match Sales (Inc. Tax)",
        detail:
          diff > 0
            ? `Installments add up to â‚¹${formatINR(planTotal)} â€” â‚¹${formatINR(diff)} more than the â‚¹${formatINR(invoiceSalesTotal)} invoice total.`
            : `Installments add up to â‚¹${formatINR(planTotal)} â€” â‚¹${formatINR(-diff)} short of the â‚¹${formatINR(invoiceSalesTotal)} invoice total.`,
      });
    }
  }

  const reconDiff = row.collected + row.due - row.salesIncTax;
  if (Math.abs(reconDiff) > AMOUNT_TOLERANCE) {
    issues.push({
      label: "Collected + Due doesn't match Sales",
      detail: `Collected (â‚¹${formatINR(row.collected)}) + Due (â‚¹${formatINR(row.due)}) = â‚¹${formatINR(row.collected + row.due)}, not the â‚¹${formatINR(row.salesIncTax)} in Sales (Inc. Tax).`,
    });
  }

  return issues;
}

function KpiCard({
  label,
  value,
  emphasize,
}: {
  label: string;
  value: string;
  emphasize?: boolean;
}) {
  return (
    <div className="bg-white border border-[#e7dcd4] rounded-xl p-5 shadow-sm min-w-0">
      <p className="text-xs font-semibold uppercase tracking-wide text-[#a8988d] mb-2 truncate">
        {label}
      </p>
      <p
        className={`text-2xl font-semibold tabular-nums truncate ${
          emphasize ? "text-[#7a2e40]" : "text-[#2a211d]"
        }`}
      >
        {value}
      </p>
    </div>
  );
}

function FilterSelect({
  label,
  value,
  onChange,
  options,
  optionLabels,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: string[];
  optionLabels?: Record<string, string>;
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="border border-[#e7dcd4] rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-[#7a2e40] focus:border-transparent max-w-full min-w-0"
    >
      <option value="All">{label}: All</option>
      {options.map((opt) => (
        <option key={opt} value={opt}>
          {optionLabels?.[opt] ?? opt}
        </option>
      ))}
    </select>
  );
}

// Default Item Type selection on first load â€” Package + Product only,
// Service excluded. Compared against by set membership (order/duplicates
// don't matter), not array equality, since "Clear filters" resets back
// to this exact set rather than to nothing.
const DEFAULT_ITEM_TYPES = ["Package", "Product"];

const AUTO_REFRESH_MS = 30_000;

function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const bSet = new Set(b);
  return a.every((x) => bSet.has(x));
}

// Multi-select checkbox dropdown â€” used where picking several values at
// once is genuinely useful (Center, Sold by, Item type). An empty
// selection means "no filter" (matches every value), same as the old
// single-select "All" option.
function CheckboxFilter({
  label,
  selected,
  onChange,
  options,
}: {
  label: string;
  selected: string[];
  onChange: (v: string[]) => void;
  options: string[];
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, []);

  function toggle(opt: string) {
    onChange(selected.includes(opt) ? selected.filter((s) => s !== opt) : [...selected, opt]);
  }

  const summary =
    selected.length === 0
      ? `${label}: All`
      : selected.length === 1
        ? `${label}: ${selected[0]}`
        : `${label}: ${selected.length} selected`;

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="border border-[#e7dcd4] rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-[#7a2e40] focus:border-transparent max-w-[14rem] truncate text-left"
      >
        {summary}
      </button>
      {open && (
        <div className="absolute z-20 mt-1 w-64 max-h-72 overflow-y-auto bg-white border border-[#e7dcd4] rounded-lg shadow-lg p-2">
          <div className="flex items-center justify-between px-2 py-1 mb-1 border-b border-[#f1ebe6]">
            <button type="button" onClick={() => onChange([])} className="text-xs text-[#7a2e40] hover:underline">
              Clear
            </button>
            <button type="button" onClick={() => onChange(options)} className="text-xs text-[#7a2e40] hover:underline">
              Select all
            </button>
          </div>
          {options.map((opt) => (
            <label
              key={opt}
              className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-[#faf5f1] cursor-pointer text-sm"
            >
              <input
                type="checkbox"
                checked={selected.includes(opt)}
                onChange={() => toggle(opt)}
                className="accent-[#7a2e40]"
              />
              <span className="truncate">{opt}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

export default function DashboardPage() {
  const [invoices, setInvoices] = useState<InvoiceRow[] | null>(null);
  const [roster, setRoster] = useState<Record<string, string[]>>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // "all" for an admin account; an exact Center Name for a center-
  // restricted account (server already filtered `invoices` to just that
  // center â€” this only drives what the UI shows, e.g. hiding the Center
  // filter, since there's nothing left to filter).
  const [userEmail, setUserEmail] = useState<string>("");
  const [userScope, setUserScope] = useState<string>("all");

  const [query, setQuery] = useState("");
  const [centerFilter, setCenterFilter] = useState<string[]>([]);
  const [soldByFilter, setSoldByFilter] = useState<string[]>([]);
  const [createdByFilter, setCreatedByFilter] = useState<string[]>([]);
  const [nextPaymentFilter, setNextPaymentFilter] = useState<"All" | "Has" | "None">("All");
  const [planFilter, setPlanFilter] = useState<"All" | "Has" | "None">("All");
  const [dueFilter, setDueFilter] = useState<"All" | "DueOnly" | "PaidOff">("All");
  const [urgencyFilter, setUrgencyFilter] = useState<"All" | "Overdue" | "Soon">("All");
  const [reconcileFilter, setReconcileFilter] = useState<"All" | "Mismatch">("All");
  const [collectedFilter, setCollectedFilter] = useState<string[]>([]);
  // Package + Product checked by default, Service excluded.
  const [itemTypeFilter, setItemTypeFilter] = useState<string[]>(DEFAULT_ITEM_TYPES);
  // Sale Date range filter. saleDateEnd defaults to "today" (set in the
  // mount effect below, client-side only) â€” today's data is real now via
  // the same-day supplement, so it's included by default like everything
  // else. saleDateStart stays open-ended by default (no lower bound).
  const [saleDateStart, setSaleDateStart] = useState<string>("");
  const [saleDateEnd, setSaleDateEnd] = useState<string>("");
  const [sortKey, setSortKey] = useState<SortKey>("saleDate");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [selected, setSelected] = useState<InvoiceRow | null>(null);

  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);

  // `background` is the auto-refresh: it swaps the data in place without
  // blanking the table/KPIs to "â€¦", and a failed poll keeps showing the last
  // good data instead of replacing it with an error.
  async function load(background = false) {
    if (!background) {
      setLoading(true);
      setError(null);
    }
    try {
      const res = await fetch("/api/data", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to load data");
      setInvoices(data.invoices);
      setRoster(data.roster || {});
      setUserEmail(data.email || "");
      setUserScope(data.scope || "all");
      setUpdatedAt(new Date());
      setError(null);
    } catch (e) {
      if (!background) setError(e instanceof Error ? e.message : "Failed to load data");
    } finally {
      if (!background) setLoading(false);
    }
  }

  const [todayIso, setTodayIso] = useState<string>("");

  useEffect(() => {
    load();
    setSaleDateEnd(getTodayIso());
    setTodayIso(getTodayIso());
  }, []);

  // The backend picks up payments within ~15s (webhook-triggered sync, plus
  // a sync every minute), so poll at a similar pace while the tab is
  // visible, and catch up immediately when it's brought back into view.
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === "visible") load(true);
    }, AUTO_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") load(true);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  async function handleLogout() {
    await fetch("/api/logout", { method: "POST" });
    window.location.href = "/login";
  }

  const centers = useMemo(() => {
    if (!invoices) return [];
    const set = new Set(invoices.map((r) => r.centerName));
    return Array.from(set).sort();
  }, [invoices]);

  const itemTypes = useMemo(() => {
    if (!invoices) return [];
    const set = new Set(invoices.map((r) => r.itemType).filter(Boolean));
    return Array.from(set).sort();
  }, [invoices]);

  // No roster tracks "Invoice created by" (unlike Sold by, which comes
  // from the Sheet6 staff roster) â€” sourced directly from whoever
  // actually appears in the loaded invoices.
  const createdByList = useMemo(() => {
    if (!invoices) return [];
    const set = new Set(invoices.map((r) => r.invoiceCreatedBy).filter(Boolean));
    return Array.from(set).sort();
  }, [invoices]);

  // Computed from the full unfiltered dataset (like centers/itemTypes
  // above), not the currently-filtered rows, so the bucket list stays
  // stable regardless of what else is filtered.
  const collectedBuckets = useMemo(() => {
    const max = invoices ? Math.max(0, ...invoices.map((r) => r.collected)) : 0;
    return buildCollectedBuckets(max);
  }, [invoices]);

  // Sum of Sales (Inc. Tax) across every line item sharing an Invoice No â€”
  // computed from the full unfiltered dataset so it's always the real
  // invoice total regardless of which items happen to be filtered in/out.
  // Feeds getDataIssues's payment-plan check (see its comment above).
  const invoiceTotalsMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of invoices || []) {
      if (!r.invoiceNo) continue;
      map.set(r.invoiceNo, (map.get(r.invoiceNo) || 0) + r.salesIncTax);
    }
    return map;
  }, [invoices]);

  function invoiceSalesTotalFor(row: InvoiceRow): number {
    return invoiceTotalsMap.get(row.invoiceNo) ?? row.salesIncTax;
  }

  // Same aggregation as invoiceTotalsMap, for Due instead of Sales (Inc.
  // Tax) - feeds getDataIssues's payment-plan check now that it also
  // accepts a plan matching what's still Due (see that function's
  // comment). Without this, a multi-item invoice would hit the same false
  // mismatch invoiceTotalsMap was built to avoid, just against Due instead
  // of Sales.
  const invoiceDueTotalsMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of invoices || []) {
      if (!r.invoiceNo) continue;
      map.set(r.invoiceNo, (map.get(r.invoiceNo) || 0) + r.due);
    }
    return map;
  }, [invoices]);

  function invoiceDueTotalFor(row: InvoiceRow): number {
    return invoiceDueTotalsMap.get(row.invoiceNo) ?? row.due;
  }

  const soldByList = useMemo(() => {
    // Prefer the Sheet6 staff roster when available (scoped to the selected
    // center(s)) â€” it includes everyone on staff, even people with zero due
    // invoices right now. Google Sheets is optional in this deployment
    // though, so fall back to (and merge in) whoever actually appears in
    // the loaded invoices, the same way createdByList already works â€”
    // otherwise this list is silently empty whenever roster isn't configured.
    const rosterNames =
      centerFilter.length === 0
        ? Object.values(roster).flat()
        : centerFilter.flatMap((c) => roster[c] || []);

    const invoiceNames = (invoices || [])
      .filter((r) => centerFilter.length === 0 || centerFilter.includes(r.centerName))
      .map((r) => r.soldBy)
      .filter(Boolean);

    const set = new Set([...rosterNames, ...invoiceNames]);
    return Array.from(set).sort();
  }, [roster, centerFilter, invoices]);

  function handleCenterChange(next: string[]) {
    setCenterFilter(next);
    setSoldByFilter([]); // avoid keeping a Sold By selection that doesn't exist at the new center(s)
  }

  // Everything except the Item Type filter â€” the item-type KPI cards use
  // this (not `filtered`) so they always show the full type breakdown
  // within the rest of the current filter context, even once a single type
  // is selected below.
  const baseFiltered = useMemo(() => {
    if (!invoices) return [];
    const q = query.trim().toLowerCase();
    return invoices.filter((r) => {
      if (centerFilter.length > 0 && !centerFilter.includes(r.centerName)) return false;
      if (soldByFilter.length > 0 && !soldByFilter.includes(r.soldBy)) return false;
      if (createdByFilter.length > 0 && !createdByFilter.includes(r.invoiceCreatedBy)) return false;

      if (nextPaymentFilter === "Has" && !r.nextPaymentDate) return false;
      if (nextPaymentFilter === "None" && r.nextPaymentDate) return false;

      if (planFilter === "Has" && !hasPaymentPlan(r)) return false;
      if (planFilter === "None" && hasPaymentPlan(r)) return false;

      if (dueFilter === "DueOnly" && r.due <= 0) return false;
      if (dueFilter === "PaidOff" && r.due > 0) return false;

      if (urgencyFilter !== "All") {
        const urgency = paymentUrgency(r.nextPaymentDate, todayIso);
        if (urgencyFilter === "Overdue" && urgency !== "overdue") return false;
        if (urgencyFilter === "Soon" && urgency !== "soon") return false;
      }

      if (reconcileFilter === "Mismatch" && getDataIssues(r, invoiceSalesTotalFor(r), invoiceDueTotalFor(r)).length === 0) return false;

      if (collectedFilter.length > 0) {
        const matchesBucket = collectedBuckets
          .filter((b) => collectedFilter.includes(b.label))
          .some((b) => b.test(r.collected));
        if (!matchesBucket) return false;
      }

      if (saleDateStart || saleDateEnd) {
        const iso = ddmmyyyyToIso(r.saleDate);
        // Rows with an unparseable/blank Sale Date are excluded once any
        // date bound is active â€” there's no date to judge them against.
        if (!iso) return false;
        if (saleDateStart && iso < saleDateStart) return false;
        if (saleDateEnd && iso > saleDateEnd) return false;
      }

      if (!q) return true;
      return (
        r.invoiceNo.toLowerCase().includes(q) ||
        r.guestName.toLowerCase().includes(q) ||
        r.guestCode.toLowerCase().includes(q)
      );
    });
  }, [invoices, query, centerFilter, soldByFilter, createdByFilter, nextPaymentFilter, planFilter, dueFilter, urgencyFilter, reconcileFilter, todayIso, invoiceTotalsMap, collectedFilter, collectedBuckets, saleDateStart, saleDateEnd]);

  const filtered = useMemo(() => {
    if (itemTypeFilter.length === 0) return baseFiltered;
    return baseFiltered.filter((r) => itemTypeFilter.includes(r.itemType));
  }, [baseFiltered, itemTypeFilter]);

  // A type's card shows its real total only while that type is checked in
  // the Item Type filter â€” unchecked types show â‚¹0 rather than a number
  // that doesn't match any row actually visible in the table below. An
  // empty selection means "no filter" (same convention as Center/Sold
  // by), so every type shows its real total in that case.
  const itemTypeBreakdown = useMemo(() => {
    const due = new Map<string, number>();
    for (const r of baseFiltered) {
      due.set(r.itemType, (due.get(r.itemType) || 0) + r.due);
    }
    return itemTypes.map((type) => ({
      type,
      due: itemTypeFilter.length === 0 || itemTypeFilter.includes(type) ? due.get(type) || 0 : 0,
    }));
  }, [baseFiltered, itemTypes, itemTypeFilter]);

  const sorted = useMemo(() => {
    const copy = [...filtered];
    copy.sort((a, b) => {
      let cmp = 0;
      if (sortKey === "due" || sortKey === "collected") {
        cmp = a[sortKey] - b[sortKey];
      } else if (sortKey === "saleDate" || sortKey === "nextPaymentDate") {
        // Chronological, not lexicographic â€” "DD-MM-YYYY" sorts wrong as a
        // plain string (e.g. "05-09-2026" would sort before "20-08-2026").
        const aIso = ddmmyyyyToIso(a[sortKey]) ?? "";
        const bIso = ddmmyyyyToIso(b[sortKey]) ?? "";
        cmp = aIso.localeCompare(bIso);
      } else {
        cmp = String(a[sortKey]).localeCompare(String(b[sortKey]));
      }
      return sortDir === "asc" ? cmp : -cmp;
    });
    return copy;
  }, [filtered, sortKey, sortDir]);

  const totals = useMemo(() => {
    const totalDue = filtered.reduce((sum, r) => sum + r.due, 0);
    const invoiceSet = new Set(filtered.map((r) => r.invoiceNo).filter(Boolean));
    return { totalDue, invoiceCount: invoiceSet.size };
  }, [filtered]);

  function toggleSort(key: SortKey) {
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir(key === "due" || key === "collected" ? "desc" : "asc");
    }
  }

  function SortHeader({
    label,
    sortKeyName,
    hideBelow,
    align = "left",
  }: {
    label: string;
    sortKeyName: SortKey;
    hideBelow?: "sm" | "md" | "lg";
    align?: "left" | "right";
  }) {
    const active = sortKey === sortKeyName;
    const visibility =
      hideBelow === "sm" ? "hidden min-[47.5rem]:table-cell" :
      hideBelow === "md" ? "hidden min-[60.625rem]:table-cell" :
      hideBelow === "lg" ? "hidden min-[75.625rem]:table-cell" : "";
    // Numeric columns' data cells are right-aligned (tabular-nums) â€” the
    // header must match, or the label and its own values visibly don't
    // line up. Right-aligned columns also get whitespace-nowrap instead
    // of break-words: currency figures shouldn't wrap.
    const alignCls = align === "right" ? "text-right whitespace-nowrap" : "text-left break-words";
    return (
      <th
        className={`${visibility} ${alignCls} text-xs font-semibold uppercase tracking-wide text-[#a8988d] px-2 py-2.5 cursor-pointer select-none`}
        onClick={() => toggleSort(sortKeyName)}
      >
        <span className={active ? "text-[#7a2e40]" : ""}>
          {label}
          {active ? (sortDir === "asc" ? " â†‘" : " â†“") : ""}
        </span>
      </th>
    );
  }

  return (
    <div className="h-screen flex flex-col overflow-hidden bg-[#faf5f1] text-[#2a211d]">
      {/* Header, KPI row and filters are pinned - they never scroll out of
          view. Only the table area below (its own independent scroll
          region, with the column header row sticky inside it too) moves. */}
      <div className="shrink-0 w-full px-4 sm:px-8 lg:px-12 pt-8 pb-4 bg-[#faf5f1] border-b border-[#e7dcd4] shadow-[0_6px_14px_-10px_rgba(42,33,29,0.25)] relative z-20">
        <header className="mb-8">
          <p className="text-xs font-semibold tracking-wide uppercase text-[#7a2e40] mb-2">
            Isaac Wellness Â· Due Invoices
          </p>
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <h1 className="text-3xl font-serif">Due Invoices Dashboard</h1>
            <div className="flex items-center gap-3">
              {updatedAt && (
                <span className="text-xs text-[#a8988d]" title="Refreshes automatically every 30 seconds">
                  Updated {updatedAt.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                </span>
              )}
              <button
                onClick={() => load()}
                disabled={loading}
                className="text-sm px-3 py-1.5 rounded-lg border border-[#e7dcd4] bg-white hover:bg-[#f6e2e7] transition-colors disabled:opacity-50"
              >
                {loading ? "Refreshingâ€¦" : "Refresh"}
              </button>
              <button
                onClick={() => exportRowsToCsv(sorted)}
                disabled={loading || sorted.length === 0}
                className="text-sm px-3 py-1.5 rounded-lg border border-[#e7dcd4] bg-white hover:bg-[#f6e2e7] transition-colors disabled:opacity-50"
                title="Export the rows currently shown below, with the active filters and sort applied"
              >
                Export CSV
              </button>
              {userEmail && (
                <div className="flex items-center gap-2 text-sm text-[#a8988d]">
                  <span className="truncate max-w-[12rem]" title={userEmail}>
                    {userEmail}
                  </span>
                  <button
                    onClick={handleLogout}
                    className="text-[#7a2e40] hover:underline"
                  >
                    Log out
                  </button>
                </div>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#7a685e] mt-2">
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block w-3 h-3 rounded-sm bg-[#fbeaea] border border-[#e7b3b3]" />
              Next payment due within 3 days
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block w-3 h-3 rounded-sm bg-[#eec4c4] border border-[#d99a9a]" />
              Next payment overdue
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="text-[#b23b3b]">âš </span>
              Payment figures don&apos;t reconcile â€” click the row for detail
            </span>
          </div>
        </header>

        {error && (
          <div className="mb-6 rounded-lg border border-[#e7b3b3] bg-[#fbeaea] text-[#8a2e2e] px-4 py-3 text-sm">
            Could not load data: {error}
          </div>
        )}

        {/* KPI row â€” Total due + Invoices, then one card per Item Type
            (due-only, always reflecting the full type breakdown within the
            other active filters). Auto-fit keeps every card the same width
            and perfectly aligned no matter how many item types exist. */}
        <div className="grid grid-cols-[repeat(auto-fit,minmax(9.375rem,1fr))] gap-3 mb-6">
          <KpiCard label="Total due" value={loading ? "â€¦" : `â‚¹${formatINR(totals.totalDue)}`} emphasize />
          <KpiCard label="Invoices" value={loading ? "â€¦" : String(totals.invoiceCount)} />
          {itemTypeBreakdown.map(({ type, due }) => (
            <KpiCard key={type} label={`${type} due`} value={loading ? "â€¦" : `â‚¹${formatINR(due)}`} emphasize />
          ))}
        </div>

        {/* Filters */}
        <div className="bg-white border border-[#e7dcd4] rounded-xl p-4 mb-4 shadow-sm">
          <input
            type="text"
            placeholder="Search invoice no. or guest nameâ€¦"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full border border-[#e7dcd4] rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-[#7a2e40] focus:border-transparent mb-3"
          />
          <div className="flex flex-wrap items-center gap-3">
            {userScope === "all" ? (
              <CheckboxFilter label="Center" selected={centerFilter} onChange={handleCenterChange} options={centers} />
            ) : (
              <span className="border border-[#e7dcd4] rounded-lg px-3 py-2 text-sm bg-[#faf5f1] text-[#7a685e]">
                Center: {userScope}
              </span>
            )}
            <CheckboxFilter label="Sold by" selected={soldByFilter} onChange={setSoldByFilter} options={soldByList} />
            <CheckboxFilter label="Created by" selected={createdByFilter} onChange={setCreatedByFilter} options={createdByList} />
            <CheckboxFilter label="Item type" selected={itemTypeFilter} onChange={setItemTypeFilter} options={itemTypes} />
            <div className="flex items-center gap-1.5 text-sm text-[#7a685e]">
              <span>Sale date</span>
              {/* Data now goes back to EARLIEST_SALE_DATE_ISO (1 Sept) via
                  due_invoices_dashboard, so the lower bound is that fixed
                  date instead of the old rolling today - 29, which is what
                  made early-Sept dates unselectable. max still comes from
                  the todayIso state (set client-side after mount), not a
                  fresh Date() call here - calling it directly during render
                  let the server's and the viewer's own clocks disagree on
                  "today" for hours at a time, which could make today's own
                  date unselectable. */}
              <input
                type="date"
                aria-label="Sale date from"
                value={saleDateStart}
                min={EARLIEST_SALE_DATE_ISO}
                max={todayIso || undefined}
                onChange={(e) => setSaleDateStart(e.target.value)}
                className="border border-[#e7dcd4] rounded-lg px-2 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-[#7a2e40] focus:border-transparent"
              />
              <span className="text-[#a8988d]">to</span>
              <input
                type="date"
                aria-label="Sale date to"
                value={saleDateEnd}
                min={saleDateStart || EARLIEST_SALE_DATE_ISO}
                max={todayIso || undefined}
                onChange={(e) => setSaleDateEnd(e.target.value)}
                className="border border-[#e7dcd4] rounded-lg px-2 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-[#7a2e40] focus:border-transparent"
              />
            </div>
            <FilterSelect
              label="Next payment date"
              value={nextPaymentFilter}
              onChange={(v) => setNextPaymentFilter(v as typeof nextPaymentFilter)}
              options={["Has", "None"]}
              optionLabels={{ Has: "Has a date", None: "No date set" }}
            />
            <FilterSelect
              label="Payment plan"
              value={planFilter}
              onChange={(v) => setPlanFilter(v as typeof planFilter)}
              options={["Has", "None"]}
              optionLabels={{ Has: "Has a plan", None: "No plan" }}
            />
            <FilterSelect
              label="Due status"
              value={dueFilter}
              onChange={(v) => setDueFilter(v as typeof dueFilter)}
              options={["DueOnly", "PaidOff"]}
              optionLabels={{ DueOnly: "Still due", PaidOff: "Fully collected" }}
            />
            <FilterSelect
              label="Payment urgency"
              value={urgencyFilter}
              onChange={(v) => setUrgencyFilter(v as typeof urgencyFilter)}
              options={["Overdue", "Soon"]}
              optionLabels={{ Overdue: "Next payment overdue", Soon: "Due within 3 days" }}
            />
            <FilterSelect
              label="Reconciliation"
              value={reconcileFilter}
              onChange={(v) => setReconcileFilter(v as typeof reconcileFilter)}
              options={["Mismatch"]}
              optionLabels={{ Mismatch: "Figures don't reconcile" }}
            />
            <CheckboxFilter
              label="Collected"
              selected={collectedFilter}
              onChange={setCollectedFilter}
              options={collectedBuckets.map((b) => b.label)}
            />
            {(centerFilter.length > 0 ||
              soldByFilter.length > 0 ||
              createdByFilter.length > 0 ||
              !sameSet(itemTypeFilter, DEFAULT_ITEM_TYPES) ||
              nextPaymentFilter !== "All" ||
              planFilter !== "All" ||
              dueFilter !== "All" ||
              urgencyFilter !== "All" ||
              reconcileFilter !== "All" ||
              collectedFilter.length > 0 ||
              saleDateStart !== "" ||
              // Comparing against a freshly-computed "today" rather than a
              // fixed default â€” narrowing the end date away from today
              // counts as an active filter worth offering to clear back to
              // baseline (today's data is real now, via the same-day
              // supplement, so it's the default upper bound, not yesterday).
              saleDateEnd !== todayIso ||
              query) && (
              <button
                onClick={() => {
                  setQuery("");
                  setCenterFilter([]);
                  setSoldByFilter([]);
                  setCreatedByFilter([]);
                  setItemTypeFilter(DEFAULT_ITEM_TYPES);
                  setNextPaymentFilter("All");
                  setPlanFilter("All");
                  setDueFilter("All");
                  setUrgencyFilter("All");
                  setReconcileFilter("All");
                  setCollectedFilter([]);
                  setSaleDateStart("");
                  setSaleDateEnd(todayIso);
                }}
                className="text-sm px-3 py-1.5 rounded-lg text-[#7a2e40] hover:bg-[#f6e2e7] transition-colors"
              >
                Clear filters
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Scroll region: only this area moves. The table card itself is the
          scrolling element (not an outer wrapper) so its own thead can
          stick to ITS top as rows scroll underneath â€” an overflow-hidden
          ancestor between a sticky element and its scrolling container
          would otherwise stop the stickiness from working. */}
      <div className="flex-1 min-h-0 w-full px-4 sm:px-8 lg:px-12 py-4 flex flex-col gap-3">
        {/* Table â€” fixed-width columns summing to 100% so the table never
            exceeds the viewport width; cells wrap instead of overflowing,
            so the table only ever scrolls vertically, never sideways. Center,
            item, type, collected, next payment and plan only join once
            there's enough width to show them without cramming â€” they're
            always available in the detail panel on tap/click regardless. */}
        <div className="flex-1 min-h-0 bg-white border border-[#e7dcd4] rounded-xl shadow-sm overflow-y-auto">
          <table className="w-full text-sm">
            <thead className="sticky top-0 z-10 bg-white">
              <tr className="border-b border-[#e7dcd4]">
                <SortHeader label="Sale date" sortKeyName="saleDate" />
                <SortHeader label="Invoice" sortKeyName="invoiceNo" />
                <SortHeader label="Guest" sortKeyName="guestName" />
                <th className="hidden min-[47.5rem]:table-cell text-left text-xs font-semibold uppercase tracking-wide text-[#a8988d] px-2 py-2.5 whitespace-nowrap">
                  Guest code
                </th>
                <SortHeader label="Center" sortKeyName="centerName" hideBelow="sm" />
                <th className="hidden min-[60.625rem]:table-cell text-left text-xs font-semibold uppercase tracking-wide text-[#a8988d] px-2 py-2.5 break-words">
                  Item
                </th>
                <th className="hidden min-[60.625rem]:table-cell text-left text-xs font-semibold uppercase tracking-wide text-[#a8988d] px-2 py-2.5 break-words">
                  Sold by
                </th>
                <th className="hidden min-[60.625rem]:table-cell text-left text-xs font-semibold uppercase tracking-wide text-[#a8988d] px-2 py-2.5 break-words">
                  Created by
                </th>
                <th className="hidden min-[47.5rem]:table-cell text-left text-xs font-semibold uppercase tracking-wide text-[#a8988d] px-2 py-2.5 whitespace-nowrap">
                  Type
                </th>
                <th className="hidden min-[75.625rem]:table-cell text-right text-xs font-semibold uppercase tracking-wide text-[#a8988d] px-3 py-2.5 whitespace-nowrap">
                  Sales (Inc. Tax)
                </th>
                <SortHeader label="Due" sortKeyName="due" align="right" />
                <SortHeader label="Collected" sortKeyName="collected" hideBelow="lg" align="right" />
                <SortHeader label="Next payment" sortKeyName="nextPaymentDate" hideBelow="sm" />
                <th className="hidden min-[47.5rem]:table-cell text-left text-xs font-semibold uppercase tracking-wide text-[#a8988d] px-2 py-2.5 whitespace-nowrap">
                  Approval code
                </th>
                <th className="hidden min-[47.5rem]:table-cell text-left text-xs font-semibold uppercase tracking-wide text-[#a8988d] px-1.5 py-2.5 whitespace-nowrap">
                  Plan
                </th>
              </tr>
            </thead>
            <tbody>
              {loading && (
                <tr>
                  <td colSpan={15} className="px-3 py-8 text-center text-[#a8988d]">
                    Loadingâ€¦
                  </td>
                </tr>
              )}
              {!loading && sorted.length === 0 && (
                <tr>
                  <td colSpan={15} className="px-3 py-8 text-center text-[#a8988d]">
                    No matching invoices.
                  </td>
                </tr>
              )}
              {!loading &&
                sorted.map((row, idx) => {
                  const urgency = paymentUrgency(row.nextPaymentDate, todayIso);
                  const issues = getDataIssues(row, invoiceSalesTotalFor(row), invoiceDueTotalFor(row));
                  const rowBg =
                    urgency === "overdue"
                      ? "bg-[#eec4c4] hover:bg-[#e6b5b5]"
                      : urgency === "soon"
                        ? "bg-[#fbeaea] hover:bg-[#f6dcdc]"
                        : "hover:bg-[#f6e2e7]";
                  return (
                    <tr
                      key={`${row.invoiceNo}-${idx}`}
                      onClick={() => setSelected(row)}
                      className={`border-b border-[#f1ebe6] last:border-0 cursor-pointer transition-colors align-top ${rowBg}`}
                    >
                      <td className="px-3 py-2.5 text-[#7a685e] whitespace-nowrap">{row.saleDate || "â€”"}</td>
                      <td className="px-3 py-2.5 font-medium break-words">
                        <span className="inline-flex items-center gap-1.5">
                          {row.invoiceNo}
                          {issues.length > 0 && (
                            <span
                              className="text-[#b23b3b]"
                              title={issues.map((i) => i.detail).join(" ")}
                              aria-label="Data quality issue"
                            >
                              âš 
                            </span>
                          )}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 break-words">{row.guestName}</td>
                      <td className="hidden min-[47.5rem]:table-cell px-2 py-2.5 text-[#7a685e] whitespace-nowrap">{row.guestCode || "â€”"}</td>
                      <td className="hidden min-[47.5rem]:table-cell px-3 py-2.5 text-[#7a685e] break-words">{row.centerName}</td>
                      <td className="hidden min-[60.625rem]:table-cell px-3 py-2.5 text-[#7a685e] break-words">{row.itemName}</td>
                      <td className="hidden min-[60.625rem]:table-cell px-3 py-2.5 text-[#7a685e] break-words">{row.soldBy || "â€”"}</td>
                      <td className="hidden min-[60.625rem]:table-cell px-3 py-2.5 text-[#7a685e] break-words">{row.invoiceCreatedBy || "â€”"}</td>
                      <td className="hidden min-[47.5rem]:table-cell px-1.5 py-2.5 whitespace-nowrap">
                        <span className="inline-flex items-center rounded-full bg-[#f1ebe6] text-[#7a685e] text-xs font-medium px-1.5 py-0.5">
                          {row.itemType || "â€”"}
                        </span>
                      </td>
                      <td className="hidden min-[75.625rem]:table-cell px-3 py-2.5 text-right tabular-nums text-[#7a685e] whitespace-nowrap">
                        â‚¹{formatINR(row.salesIncTax)}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums font-medium whitespace-nowrap">â‚¹{formatINR(row.due)}</td>
                      <td className="hidden min-[75.625rem]:table-cell px-3 py-2.5 text-right tabular-nums text-[#7a685e] whitespace-nowrap">
                        â‚¹{formatINR(row.collected)}
                      </td>
                      <td className="hidden min-[47.5rem]:table-cell px-3 py-2.5 text-[#7a685e] whitespace-nowrap">
                        {row.nextPaymentDate || "â€”"}
                        {urgency === "overdue" && (
                          <span className="ml-1.5 text-[10px] font-semibold uppercase tracking-wide text-[#8a2e2e]">Overdue</span>
                        )}
                        {urgency === "soon" && (
                          <span className="ml-1.5 text-[10px] font-semibold uppercase tracking-wide text-[#a15a5a]">Soon</span>
                        )}
                      </td>
                      <td className="hidden min-[47.5rem]:table-cell px-2 py-2.5 text-[#7a685e] whitespace-nowrap">
                        {row.approvalCode || "â€”"}
                      </td>
                      <td className="hidden min-[47.5rem]:table-cell px-1.5 py-2.5 whitespace-nowrap">
                        {hasPaymentPlan(row) ? (
                          <span
                            className={`inline-flex items-center rounded-full text-xs font-medium px-1.5 py-0.5 ${
                              issues.some((i) => i.label === "Payment plan doesn't match Sales (Inc. Tax)")
                                ? "bg-[#f3d4d4] text-[#8a2e2e]"
                                : "bg-[#e3ece7] text-[#3f5f4f]"
                            }`}
                          >
                            {issues.some((i) => i.label === "Payment plan doesn't match Sales (Inc. Tax)") ? "Mismatch" : "Yes"}
                          </span>
                        ) : (
                          <span className="text-[#c3b8ae] text-xs">â€”</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>

        <p className="shrink-0 text-xs text-[#a8988d]">
          Showing {sorted.length} of {invoices?.length ?? 0} line items. Click a row for full detail.
        </p>
      </div>

      {selected && (
        <DetailPanel
          row={selected}
          invoiceSalesTotal={invoiceSalesTotalFor(selected)}
          invoiceDueTotal={invoiceDueTotalFor(selected)}
          todayIso={todayIso}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  );
}

function DetailPanel({
  row,
  invoiceSalesTotal,
  invoiceDueTotal,
  todayIso,
  onClose,
}: {
  row: InvoiceRow;
  invoiceSalesTotal: number;
  invoiceDueTotal: number;
  todayIso: string;
  onClose: () => void;
}) {
  const installments = [
    { label: "1st payment", date: row.payment1Date, amount: row.payment1Amount },
    { label: "2nd payment", date: row.payment2Date, amount: row.payment2Amount },
    { label: "3rd payment", date: row.payment3Date, amount: row.payment3Amount },
  ].filter((p) => p.date);
  const planTotal = installments.reduce((sum, p) => sum + (p.amount ?? 0), 0);
  const urgency = paymentUrgency(row.nextPaymentDate, todayIso);
  const issues = getDataIssues(row, invoiceSalesTotal, invoiceDueTotal);
  const isMultiItemInvoice = invoiceSalesTotal !== row.salesIncTax;
  // getDataIssues accepts a plan matching either the full Sales total or
  // just what's still Due (see its comment) - this panel defaulted to
  // always displaying the Sales comparison, so a plan that was correctly
  // accepted against Due (no warning box below) still printed a line that
  // reads exactly like a mismatch, e.g. "â‚¹40,000 / â‚¹50,000" for BLRR23060.
  // Show whichever total the plan actually matches.
  const matchesSales = Math.abs(planTotal - invoiceSalesTotal) <= AMOUNT_TOLERANCE;
  const matchesDue = Math.abs(planTotal - invoiceDueTotal) <= AMOUNT_TOLERANCE;
  const compareToDue = matchesDue && !matchesSales;
  const [copied, setCopied] = useState(false);

  async function handleCopyInvoiceNo() {
    try {
      await navigator.clipboard.writeText(row.invoiceNo);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard API can be unavailable (permissions, non-HTTPS context) -
      // silently do nothing rather than show a broken "Copied" state.
    }
  }

  return (
    <div
      className="fixed inset-0 bg-black/30 flex items-center justify-center p-4 z-50"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-xl shadow-xl max-w-lg w-full max-h-[85vh] overflow-y-auto p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between mb-4">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-[#7a2e40] mb-1">
              Invoice {row.invoiceNo}
            </p>
            <h2 className="text-xl font-serif text-[#2a211d]">{row.guestName}</h2>
          </div>
          <button
            onClick={onClose}
            className="text-[#a8988d] hover:text-[#2a211d] text-xl leading-none px-1"
            aria-label="Close"
          >
            Ã—
          </button>
        </div>

        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm mb-5">
          <div>
            <dt className="text-[#a8988d] text-xs uppercase tracking-wide mb-0.5">Invoice Number</dt>
            <dd className="flex items-center gap-2">
              {row.invoiceNo}
              <button
                onClick={handleCopyInvoiceNo}
                className="text-xs text-[#7a2e40] hover:text-[#5a1e2d] border border-[#e7dcd4] rounded px-1.5 py-0.5"
                aria-label="Copy invoice number"
              >
                {copied ? "Copied" : "Copy"}
              </button>
            </dd>
          </div>
          <div>
            <dt className="text-[#a8988d] text-xs uppercase tracking-wide mb-0.5">Center</dt>
            <dd>{row.centerName}</dd>
          </div>
          <div>
            <dt className="text-[#a8988d] text-xs uppercase tracking-wide mb-0.5">Sale date</dt>
            <dd>{row.saleDate || "â€”"}</dd>
          </div>
          <div>
            <dt className="text-[#a8988d] text-xs uppercase tracking-wide mb-0.5">Item</dt>
            <dd>{row.itemName || "â€”"}</dd>
          </div>
          <div>
            <dt className="text-[#a8988d] text-xs uppercase tracking-wide mb-0.5">Item type</dt>
            <dd>{row.itemType || "â€”"}</dd>
          </div>
          <div>
            <dt className="text-[#a8988d] text-xs uppercase tracking-wide mb-0.5">Sold by</dt>
            <dd>{row.soldBy || "â€”"}</dd>
          </div>
          <div>
            <dt className="text-[#a8988d] text-xs uppercase tracking-wide mb-0.5">Created by</dt>
            <dd>{row.invoiceCreatedBy || "â€”"}</dd>
          </div>
          <div>
            <dt className="text-[#a8988d] text-xs uppercase tracking-wide mb-0.5">Sales (Inc. Tax)</dt>
            <dd className="tabular-nums">â‚¹{formatINR(row.salesIncTax)}</dd>
          </div>
          <div>
            <dt className="text-[#a8988d] text-xs uppercase tracking-wide mb-0.5">Collected</dt>
            <dd className="tabular-nums">â‚¹{formatINR(row.collected)}</dd>
          </div>
          <div>
            <dt className="text-[#a8988d] text-xs uppercase tracking-wide mb-0.5">Due</dt>
            <dd className="tabular-nums font-semibold text-[#7a2e40]">â‚¹{formatINR(row.due)}</dd>
          </div>
          <div>
            <dt className="text-[#a8988d] text-xs uppercase tracking-wide mb-0.5">Next payment date</dt>
            <dd>
              {row.nextPaymentDate || "â€”"}
              {urgency === "overdue" && (
                <span className="ml-1.5 text-[10px] font-semibold uppercase tracking-wide text-[#8a2e2e]">Overdue</span>
              )}
              {urgency === "soon" && (
                <span className="ml-1.5 text-[10px] font-semibold uppercase tracking-wide text-[#a15a5a]">Soon</span>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-[#a8988d] text-xs uppercase tracking-wide mb-0.5">Approval code</dt>
            <dd>{row.approvalCode || "â€”"}</dd>
          </div>
        </dl>

        {issues.length > 0 && (
          <div className="mb-5 rounded-lg border border-[#e7b3b3] bg-[#fbeaea] px-3 py-2.5">
            <p className="text-xs font-semibold uppercase tracking-wide text-[#8a2e2e] mb-1.5">
              âš  Data quality
            </p>
            <ul className="flex flex-col gap-1">
              {issues.map((issue) => (
                <li key={issue.label} className="text-sm text-[#8a2e2e]">
                  {issue.detail}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="border-t border-[#e7dcd4] pt-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-[#a8988d] mb-3">
            Payment plan
          </p>
          {installments.length === 0 ? (
            <p className="text-sm text-[#a8988d]">No structured payment plan recorded for this invoice.</p>
          ) : (
            <>
              <ul className="flex flex-col gap-2">
                {installments.map((p) => (
                  <li
                    key={p.label}
                    className="flex items-center justify-between bg-[#faf5f1] rounded-lg px-3 py-2 text-sm"
                  >
                    <span className="text-[#7a685e]">
                      {p.label} Â· {p.date}
                    </span>
                    <span className="tabular-nums font-medium">
                      {p.amount != null ? `â‚¹${formatINR(p.amount)}` : "â€”"}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="flex items-center justify-between px-3 pt-2.5 text-sm">
                <span className="text-[#a8988d]">
                  Plan total vs. {compareToDue ? "Due" : isMultiItemInvoice ? "invoice" : "Sales (Inc. Tax)"}
                </span>
                <span className="tabular-nums font-medium">
                  â‚¹{formatINR(planTotal)} / â‚¹{formatINR(compareToDue ? invoiceDueTotal : invoiceSalesTotal)}
                </span>
              </div>
              {compareToDue && (
                <p className="text-xs text-[#a8988d] px-3 pt-1">
                  This plan was written for what&apos;s still due (â‚¹{formatINR(invoiceDueTotal)}), not the full
                  â‚¹{formatINR(invoiceSalesTotal)} Sales (Inc. Tax) â€” accepted as valid.
                </p>
              )}
              {isMultiItemInvoice && !compareToDue && (
                <p className="text-xs text-[#a8988d] px-3 pt-1">
                  This invoice has more than one line item â€” the plan is compared against the invoice&apos;s
                  combined Sales (Inc. Tax), not just this item&apos;s â‚¹{formatINR(row.salesIncTax)} share.
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
