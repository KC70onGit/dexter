/**
 * Sector-First screening core: pure, deterministic, read-only.
 *
 * The scope (explicit tickers, one managed universe, or MyTrade sector members resolved by
 * trade-ideas-hub/sector-scope.ts) and the criteria come in as structured
 * input; nothing here asks a model to fill in or drop a ticker, universe or condition.
 * Every candidate ends as match, no_match or unknown, and the run status keeps
 * "nothing matched" (empty) apart from "could not tell" (partial / unavailable).
 * Research only: free provider snapshots, no execution-grade quotes, no orders.
 */
export const QUOTE_FIELDS = ['price', 'volume', 'market_cap', 'change_pct'] as const;
/** Quote fields that have an honest premarket meaning in the free quote. */
export const PREMARKET_QUOTE_FIELDS = ['price'] as const;
export const FUNDAMENTAL_FIELDS = ['pe_ratio', 'forward_pe', 'price_to_book', 'price_to_sales',
  'ev_to_ebitda', 'ev_to_revenue', 'profit_margin', 'operating_margin', 'gross_margin',
  'return_on_equity', 'return_on_assets', 'current_ratio', 'revenue_growth', 'earnings_growth'] as const;
export const FIELDS = [...QUOTE_FIELDS, ...FUNDAMENTAL_FIELDS] as const;
export const OPERATORS = ['gt', 'gte', 'lt', 'lte', 'eq'] as const;
export type Field = typeof FIELDS[number];
export type Operator = typeof OPERATORS[number];
export type Session = 'regular' | 'premarket';
export type Filter = { field: Field; operator: Operator; value: number };
export type Criteria = {
  session: Session;
  filters: Filter[];
  limit: number;
  sort?: { field: Field; direction: 'asc' | 'desc' } | null;
  /** Conditions the caller could not map to a supported field. Any entry stops the run. */
  unsupported_criteria: string[];
};

/** Units as returned by the free adapter; reported back so the caller cannot mix scales. */
export const METRIC_DEFINITIONS: Record<Field, string> = {
  price: 'USD; regular session: last regular-market price; premarket: Yahoo preMarketPrice',
  volume: 'shares, regular-session cumulative (regular session only)',
  market_cap: 'USD (regular session only)',
  change_pct: 'percentage points vs previous regular close (5% = 5; regular session only)',
  pe_ratio: 'trailing P/E multiple; missing or <= 0 is unknown, not cheap',
  forward_pe: 'forward P/E multiple; missing or <= 0 is unknown',
  price_to_book: 'multiple', price_to_sales: 'multiple (trailing 12 months)',
  ev_to_ebitda: 'multiple', ev_to_revenue: 'multiple',
  profit_margin: 'fraction (15% = 0.15)', operating_margin: 'fraction', gross_margin: 'fraction',
  return_on_equity: 'fraction', return_on_assets: 'fraction', current_ratio: 'ratio',
  revenue_growth: 'fraction, provider definition (Yahoo: latest quarter year-over-year)',
  earnings_growth: 'fraction, provider definition (Yahoo: latest quarter year-over-year)',
};

/** Proposed safeguards, not operator-approved production settings. */
export const MAX_TICKERS = 50;
export const MAX_UNIVERSE_AGE_DAYS = 7;
export const QUOTE_MAX_AGE_MS = 20 * 60_000;
export const FUTURE_TOLERANCE_MS = 30_000;
export const BUDGET_MS = 40_000;
const DAY_MS = 86_400_000;

export type Universe = {
  id: string;
  asOf: string;
  source: { kind: 'issuer_holdings' | 'manual_approved'; ref: string; approved_by?: string };
  tickers: string[];
};
export type Candidate = { ticker: string; input: string };
export type Snapshot = {
  quote?: Record<string, unknown>;
  fundamentals?: Record<string, unknown>;
  errors: string[];
  sourceUrls: string[];
  retrievedAt: string;
};
export type Loader = (ticker: string, needFundamentals: boolean) => Promise<Snapshot>;
export type Clock = () => number;

export type ScreenStatus = 'ok' | 'empty' | 'partial' | 'unavailable' | 'invalid_request';

const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isField = (x: unknown): x is Field => typeof x === 'string' && (FIELDS as readonly string[]).includes(x);
const isQuoteField = (f: Field) => (QUOTE_FIELDS as readonly string[]).includes(f);

export class ScreenRequestError extends Error {
  constructor(public readonly status: 'invalid_request' | 'unavailable', public readonly reason: string, message: string) {
    super(message);
  }
}

/** Date objects or ISO strings with an explicit zone only; no guessed epoch units or zones. */
export function parseTime(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value)) return Date.parse(value);
  return NaN;
}

/** US ticker to Yahoo form: BRK.B / "BRK B" -> BRK-B. Returns null for anything else. */
export function normalizeTicker(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const ticker = value.trim().toUpperCase().replace(/[.\s/]+/g, '-');
  return /^[A-Z][A-Z0-9]{0,5}(?:-[A-Z]{1,2})?$/.test(ticker) ? ticker : null;
}

// ── Scope ──────────────────────────────────────────────────────────────

export function validateUniverses(raw: unknown): Universe[] {
  if (!Array.isArray(raw)) throw new ScreenRequestError('unavailable', 'universe_config_invalid', 'Universe configuration must be an array');
  const ids = new Set<string>();
  return raw.map((entry: unknown): Universe => {
    const u = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    function fail(why: string): never {
      throw new ScreenRequestError('unavailable', 'universe_config_invalid', `${why}: ${String(u.id)}`);
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('Invalid universe entry');
    if (u.example === true) fail('Example universe entries are never active');
    const id = u.id;
    if (typeof id !== 'string' || !/^[a-z0-9_]+$/.test(id) || ids.has(id)) fail('Invalid or duplicate universe id');
    const asOf = u.asOf;
    if (typeof asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) fail('Invalid asOf');
    const asOfDate = new Date(`${asOf}T00:00:00Z`);
    if (!Number.isFinite(asOfDate.getTime()) || asOfDate.toISOString().slice(0, 10) !== asOf) fail('Invalid asOf');
    const src = (u.source && typeof u.source === 'object' ? u.source : {}) as Record<string, unknown>;
    const kind = src.kind;
    const ref = src.ref;
    // MyTrade sectors are read live (mytrade_sector scope), never copied into this file.
    if (kind !== 'issuer_holdings' && kind !== 'manual_approved') fail('Missing traceable source kind');
    if (typeof ref !== 'string' || !ref.trim()) fail('Missing traceable source ref');
    if (kind === 'issuer_holdings' && !/^https:\/\//.test(ref)) fail('Issuer holdings source must be an https URL');
    const approvedBy = src.approved_by;
    if (kind === 'manual_approved' && (typeof approvedBy !== 'string' || !approvedBy.trim())) fail('Manual universe needs approved_by');
    if (!Array.isArray(u.tickers) || !u.tickers.length) fail('Empty universe');
    const tickers: string[] = [];
    for (const value of u.tickers as unknown[]) {
      const t = normalizeTicker(value);
      if (!t) fail(`Invalid ticker ${String(value)} in universe`);
      tickers.push(t);
    }
    ids.add(id);
    return {
      id, asOf,
      source: { kind, ref, ...(typeof approvedBy === 'string' ? { approved_by: approvedBy } : {}) },
      tickers: [...new Set(tickers)],
    };
  });
}

export type ScopeInput = { tickers?: string[]; universe_id?: string };
export type ResolvedScope = {
  kind: 'tickers' | 'universe';
  candidates: Candidate[];
  rejected_inputs: Array<{ input: string; reason: string }>;
  provenance: Record<string, unknown>;
};

/** Exactly one scope; candidates are exactly the given members, never broadened. */
export function resolveScope(input: ScopeInput, universes: Universe[] | null, now: number): ResolvedScope {
  const hasTickers = Array.isArray(input.tickers) && input.tickers.length > 0;
  const hasUniverse = typeof input.universe_id === 'string' && input.universe_id.trim() !== '';
  if (!hasTickers && !hasUniverse) {
    throw new ScreenRequestError('invalid_request', 'scope_missing', 'Give explicit tickers or one configured universe_id; there is no market-wide fallback');
  }
  if (hasTickers && hasUniverse) {
    throw new ScreenRequestError('invalid_request', 'scope_conflict', 'Give tickers OR universe_id, not both');
  }
  let raw: string[];
  let provenance: Record<string, unknown>;
  if (hasUniverse) {
    if (universes === null) {
      throw new ScreenRequestError('unavailable', 'universe_config_missing', 'No universe configuration is installed; nothing was screened');
    }
    const u = universes.find(x => x.id === input.universe_id);
    if (!u) throw new ScreenRequestError('invalid_request', 'universe_unknown', `Unknown universe: ${input.universe_id}`);
    const ageDays = Math.floor((now - Date.parse(`${u.asOf}T00:00:00Z`)) / DAY_MS);
    if (ageDays < 0) throw new ScreenRequestError('unavailable', 'universe_future_dated', `Universe ${u.id} is dated in the future (${u.asOf})`);
    if (ageDays > MAX_UNIVERSE_AGE_DAYS) throw new ScreenRequestError('unavailable', 'universe_stale', `Universe ${u.id} is ${ageDays} days old (${u.asOf}); refresh it from its source`);
    raw = u.tickers;
    provenance = { kind: 'universe', universe_id: u.id, as_of: u.asOf, age_days: ageDays, source: u.source, member_count: u.tickers.length };
  } else {
    raw = input.tickers!;
    provenance = { kind: 'tickers', membership: 'caller_supplied_unverified', input_count: raw.length };
  }
  const rejected: Array<{ input: string; reason: string }> = [];
  const seen = new Map<string, Candidate>();
  for (const value of raw) {
    const ticker = normalizeTicker(value);
    if (!ticker) { rejected.push({ input: String(value), reason: 'invalid_us_ticker' }); continue; }
    if (!seen.has(ticker)) seen.set(ticker, { ticker, input: String(value) });
  }
  if (!seen.size) throw new ScreenRequestError('invalid_request', 'no_valid_tickers', 'No valid US ticker in the scope');
  if (seen.size > MAX_TICKERS) {
    throw new ScreenRequestError('invalid_request', 'scope_too_large', `Scope has ${seen.size} unique tickers; the limit is ${MAX_TICKERS}. Split it; nothing is dropped silently`);
  }
  return { kind: hasUniverse ? 'universe' : 'tickers', candidates: [...seen.values()], rejected_inputs: rejected, provenance };
}

// ── Criteria ───────────────────────────────────────────────────────────

export function validateCriteria(c: Criteria): void {
  function bad(reason: string, msg: string): never {
    throw new ScreenRequestError('invalid_request', reason, msg);
  }
  if (!Array.isArray(c.unsupported_criteria)) bad('criteria_invalid', 'unsupported_criteria must be listed (empty when none)');
  if (c.unsupported_criteria.length) bad('unsupported_criteria', `Unsupported criteria: ${c.unsupported_criteria.join('; ')}`);
  if (c.session !== 'regular' && c.session !== 'premarket') bad('session_invalid', 'session must be regular or premarket');
  if (!Number.isInteger(c.limit) || c.limit < 1 || c.limit > MAX_TICKERS) bad('limit_invalid', `limit must be 1-${MAX_TICKERS}`);
  if (!Array.isArray(c.filters) || c.filters.length > 12) bad('criteria_invalid', 'At most 12 filters');
  const fields = [...c.filters.map(f => f.field), ...(c.sort ? [c.sort.field] : [])];
  for (const f of c.filters) {
    if (!isField(f.field)) bad('unsupported_field', `Unsupported field: ${String(f.field)}`);
    if (!(OPERATORS as readonly string[]).includes(f.operator)) bad('unsupported_operator', `Unsupported operator: ${String(f.operator)}`);
    if (!isNumber(f.value)) bad('value_invalid', `Value for ${f.field} must be a finite number`);
  }
  if (c.sort && (!isField(c.sort.field) || !['asc', 'desc'].includes(c.sort.direction))) bad('unsupported_sort', 'Unsupported sort');
  if (c.session === 'premarket') {
    const notPremarket = fields.filter(f => isQuoteField(f) && !(PREMARKET_QUOTE_FIELDS as readonly string[]).includes(f));
    if (notPremarket.length) bad('field_not_available_premarket', `Not available premarket in the free quote: ${[...new Set(notPremarket)].join(', ')}`);
  }
}

function compare(n: number, f: Filter): boolean {
  switch (f.operator) {
    case 'gt': return n > f.value;
    case 'gte': return n >= f.value;
    case 'lt': return n < f.value;
    case 'lte': return n <= f.value;
    case 'eq': return n === f.value;
  }
}

/** Identity first: a quote that is not a USD US-listed common-equity quote for this exact ticker is unknown. */
function identityIssue(q: Record<string, unknown> | undefined, ticker: string): string | null {
  if (!q) return 'quote_unavailable';
  if (q.ticker !== ticker || q.provider_symbol !== ticker) return 'quote_symbol_mismatch';
  if (q.currency !== 'USD') return 'quote_currency_not_usd';
  if (q.quote_type !== 'EQUITY') return 'quote_not_equity';
  if (q.exchange_timezone !== 'America/New_York') return 'quote_not_us_exchange';
  return null;
}

/** Freshness for market fields; returns the quote time used, or the reason it cannot be used. */
function sessionIssue(q: Record<string, unknown>, session: Session, now: number): { issue: string | null; asOf: number } {
  const expectedState = session === 'regular' ? 'REGULAR' : 'PRE';
  const ts = parseTime(session === 'regular' ? q.time : q.pre_market_time);
  if (q.market_state !== expectedState) return { issue: `session_not_${session}:${String(q.market_state)}`, asOf: ts };
  if (!Number.isFinite(ts)) return { issue: 'quote_timestamp_missing', asOf: ts };
  if (ts > now + FUTURE_TOLERANCE_MS) return { issue: 'quote_timestamp_future', asOf: ts };
  if (now - ts > QUOTE_MAX_AGE_MS) return { issue: 'quote_stale', asOf: ts };
  if (!isNumber(q.exchange_delay_minutes) || q.exchange_delay_minutes < 0) return { issue: 'quote_delay_unknown', asOf: ts };
  if (q.exchange_delay_minutes * 60_000 > QUOTE_MAX_AGE_MS) return { issue: 'quote_delayed', asOf: ts };
  return { issue: null, asOf: ts };
}

function quoteValue(q: Record<string, unknown>, field: Field, session: Session): unknown {
  if (session === 'premarket') return field === 'price' ? q.pre_market_price : undefined;
  if (field === 'change_pct') {
    return isNumber(q.price) && isNumber(q.close) && q.close > 0 ? 100 * (q.price / q.close - 1) : undefined;
  }
  return q[field];
}

function valid(field: Field, value: unknown): value is number {
  if (!isNumber(value)) return false;
  if (field === 'price' || field === 'pe_ratio' || field === 'forward_pe') return value > 0;
  if (field === 'volume' || field === 'market_cap') return value >= 0;
  return true;
}

// ── Run ────────────────────────────────────────────────────────────────

type Row = {
  ticker: string;
  outcome: 'match' | 'no_match' | 'unknown';
  values: Partial<Record<Field, number>>;
  reasons: string[];
  quote_as_of: string | null;
  quote_market_state: string | null;
  exchange_delay_minutes: number | null;
  retrieved_at: string | null;
  source_urls: string[];
};

export async function screen(candidates: Candidate[], criteria: Criteria, load: Loader, clock: Clock = Date.now) {
  validateCriteria(criteria);
  const startedAt = clock();
  const deadline = startedAt + BUDGET_MS;
  const fields = [...new Set([...criteria.filters.map(f => f.field), ...(criteria.sort ? [criteria.sort.field] : [])])];
  const needFundamentals = fields.some(f => !isQuoteField(f));
  const needSession = fields.some(isQuoteField);
  const rows: Row[] = [];
  let providerCalls = 0;

  // Serial on purpose: bounded, non-bursty use of a free provider.
  for (const c of candidates) {
    const row: Row = { ticker: c.ticker, outcome: 'unknown', values: {}, reasons: [], quote_as_of: null,
      quote_market_state: null, exchange_delay_minutes: null, retrieved_at: null, source_urls: [] };
    rows.push(row);
    if (clock() >= deadline) { row.reasons.push('screening_budget_exhausted'); continue; }
    let s: Snapshot;
    try {
      providerCalls++;
      s = await load(c.ticker, needFundamentals);
    } catch (e) {
      row.reasons.push(`provider_error:${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    row.retrieved_at = s.retrievedAt;
    row.source_urls = s.sourceUrls;
    row.reasons.push(...s.errors);
    const q = s.quote;
    const identity = identityIssue(q, c.ticker);
    if (identity) { row.reasons.push(identity); continue; }
    row.quote_market_state = typeof q!.market_state === 'string' ? q!.market_state : null;
    if (isNumber(q!.exchange_delay_minutes)) row.exchange_delay_minutes = q!.exchange_delay_minutes;
    // Session freshness is judged against the time the quote was retrieved, not the run start.
    let marketIssue: string | null = null;
    if (needSession) {
      const at = parseTime(s.retrievedAt);
      const res = sessionIssue(q!, criteria.session, Number.isFinite(at) ? at : clock());
      marketIssue = res.issue;
      if (Number.isFinite(res.asOf)) row.quote_as_of = new Date(res.asOf).toISOString();
      if (marketIssue) row.reasons.push(marketIssue);
    }
    for (const field of fields) {
      let value: unknown;
      if (isQuoteField(field)) {
        if (marketIssue) continue;
        value = quoteValue(q!, field, criteria.session);
      } else if (s.fundamentals?.ticker === c.ticker) {
        value = s.fundamentals[field];
      }
      if (valid(field, value)) row.values[field] = value;
      else row.reasons.push(`missing_or_invalid:${field}`);
    }
    // AND semantics: one conclusive failure excludes even when another field is unknown.
    const failed = criteria.filters.some(f => row.values[f.field] !== undefined && !compare(row.values[f.field]!, f));
    const missing = fields.some(f => row.values[f] === undefined);
    row.outcome = failed ? 'no_match' : missing ? 'unknown' : 'match';
  }

  const matched = rows.filter(r => r.outcome === 'match');
  const unknown = rows.filter(r => r.outcome === 'unknown');
  const excluded = rows.filter(r => r.outcome === 'no_match');
  if (criteria.sort) {
    const { field, direction } = criteria.sort;
    matched.sort((a, b) => (direction === 'asc' ? 1 : -1) * (a.values[field]! - b.values[field]!) || a.ticker.localeCompare(b.ticker));
  }
  const status: ScreenStatus = unknown.length === rows.length ? 'unavailable'
    : unknown.length ? 'partial'
    : matched.length ? 'ok' : 'empty';
  const finishedAt = clock();
  return {
    status,
    results: matched.slice(0, criteria.limit),
    unknown,
    excluded,
    counts: { requested: rows.length, evaluated: matched.length + excluded.length, matched: matched.length,
      returned: Math.min(criteria.limit, matched.length), unknown: unknown.length, excluded: excluded.length,
      provider_calls: providerCalls },
    truncated: matched.length > criteria.limit,
    session: criteria.session,
    quote_policy: needSession
      ? { session: criteria.session, max_age_ms: QUOTE_MAX_AGE_MS, grade: 'research_only_not_execution_grade' }
      : 'not_requested',
    fundamentals_period: needFundamentals ? 'provider_snapshot_period_unknown_research_only' : 'not_requested',
    metric_definitions: Object.fromEntries(fields.map(f => [f, METRIC_DEFINITIONS[f]])),
    started_at: new Date(startedAt).toISOString(),
    finished_at: new Date(finishedAt).toISOString(),
    budget_ms: BUDGET_MS,
    source_urls: [...new Set(rows.flatMap(r => r.source_urls))],
  };
}
