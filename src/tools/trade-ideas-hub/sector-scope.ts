/**
 * MyTrade (Trade Ideas Hub) sector scope for the Sector-First screener. Pure and read-only.
 *
 * Source contract (DEV, read 2026-12-07): GET /api/global-market-intelligence returns
 * Trade_Ideas_hub/global_market_intelligence.py::IntelligencePayload with a
 * `global_market_intelligence_v1` Snapshot. In that snapshot:
 *   - `sectors[]` are sector groups (id "sector:<name>", members = the one sector ETF);
 *     they define which sector ids exist, NOT which stocks belong to them;
 *   - `tickers[]` are the monitored observations; a stock row's `sector_ids` is
 *     (primary_sector,) from the broker industry mapping, empty when unknown, and the
 *     producer labels it "primary_sector_is_broker_industry_proxy; not_verified_gics_membership".
 * So membership here = monitored stocks whose broker-proxy primary sector is the requested id.
 * It is bounded to the monitored cohort and is not whole-sector or GICS membership.
 * Members are research candidates only; nothing here is an admitted trade.
 * No local-artifact fallback: without a valid live Hub snapshot the scope fails closed.
 *
 * Session validity is the producer's call, not a second calendar here. The Hub sets
 * status "stale" when snapshot.target_session is not the next US session for its cutoff
 * (modules/utils.py::resolve_source_trade_dates: NYSE holidays and early closes included) or,
 * while the market is not closed at the cutoff, when the capture is older than 180 s.
 * That verdict only means "now" if the cutoff is now, so the cutoff is bound to the request
 * time; a pinned/historical or delayed payload is refused.
 */
import { normalizeTicker, parseTime } from '../finance/sector-screen-core.js';

export const INTELLIGENCE_PATH = '/api/global-market-intelligence';
export const INTELLIGENCE_CONTRACT = 'global_market_intelligence_v1';
/** The Hub's cutoff must be the request time (follow_latest); anything older is not a current verdict. */
export const CUTOFF_MAX_AGE_MS = 5 * 60_000;
/** Backstop only: the Hub already marks a live snapshot stale after 180 s. */
export const LIVE_MAX_AGE_MS = 15 * 60_000;
/** Backstop only for a closed market: longest closure is a 3-day weekend after an early close. */
export const CLOSED_MAX_AGE_MS = 4 * 86_400_000;
const FUTURE_TOLERANCE_MS = 30_000;
const SESSION_STATES = ['premarket', 'rth', 'closed'] as const;
/** algotrader/global_market_intelligence/models.py::NativeSeries.asset_class */
const ASSET_CLASSES = ['stock', 'etf', 'index', 'future', 'fx', 'reference'] as const;
type HubSession = typeof SESSION_STATES[number];

export type HubSectorScope =
  | { ok: true; sector_id: string; tickers: string[]; provenance: Record<string, unknown> }
  | { ok: false; status: 'unavailable' | 'invalid_request'; reason: string; detail: string;
      known_sector_ids?: string[]; tickers?: string[] };

/** Quote session the screen will use; null when only fundamentals are screened. */
export type RequestedQuoteSession = 'regular' | 'premarket' | null;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function isDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** "technology", "Technology", "sector:technology", "health care" -> "sector:<snake>"; no synonyms. */
export function normalizeSectorId(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const name = input.trim().toLowerCase().replace(/^sector:/, '').trim().replace(/[\s-]+/g, '_');
  return /^[a-z][a-z_]*$/.test(name) ? `sector:${name}` : null;
}

/** Duplicate key for any row id: canonical US ticker when it is one, else the trimmed upper-case id. */
function rowKey(id: string): string {
  return normalizeTicker(id) ?? id.trim().toUpperCase();
}

export function sectorScopeFromIntelligence(
  payload: unknown, sectorInput: unknown, now: number, requestedSession: RequestedQuoteSession = null,
): HubSectorScope {
  const unavailable = (reason: string, detail: string, extra: Partial<HubSectorScope> = {}): HubSectorScope =>
    ({ ok: false, status: 'unavailable', reason, detail, ...extra } as HubSectorScope);

  const sectorId = normalizeSectorId(sectorInput);
  if (!sectorId) return { ok: false, status: 'invalid_request', reason: 'sector_id_invalid', detail: `Not a sector id: ${String(sectorInput)}` };

  // ── Wrapper and the Hub's own verdict ──
  if (!isRecord(payload)) return unavailable('hub_payload_invalid', 'Hub payload is not an object');
  if (payload.execution_authority !== 'none') return unavailable('hub_payload_invalid', 'Hub payload lacks execution_authority "none"');
  if (payload.available !== true) {
    return unavailable(`hub_${String(payload.status ?? 'unavailable')}`, String(payload.reason ?? payload.error ?? 'Hub reports the intelligence snapshot unavailable'));
  }
  // "partial" is about price-data coverage of groups, not the membership mapping (checked below).
  if (payload.status !== 'available' && payload.status !== 'partial') {
    return unavailable(payload.status === 'stale' ? 'hub_snapshot_stale' : 'hub_status_unknown', `Hub status ${String(payload.status)}`);
  }
  const cutoff = parseTime(payload.cutoff);
  if (!Number.isFinite(cutoff)) return unavailable('hub_timestamp_missing', 'Hub cutoff missing or without time zone');
  if (cutoff > now + FUTURE_TOLERANCE_MS) return unavailable('hub_timestamp_future', 'Hub cutoff is after the request time');
  if (now - cutoff > CUTOFF_MAX_AGE_MS) {
    return unavailable('hub_cutoff_not_current', 'Hub cutoff is not the request time; its stale verdict does not describe now');
  }

  // ── Snapshot identity, time and session ──
  const snap = payload.snapshot;
  if (!isRecord(snap)) return unavailable('hub_payload_incomplete', 'Hub payload has no snapshot');
  if (snap.contract !== INTELLIGENCE_CONTRACT) return unavailable('hub_contract_mismatch', `Snapshot contract ${String(snap.contract)}`);
  if (snap.execution_authority !== 'none') return unavailable('hub_payload_invalid', 'Snapshot lacks execution_authority "none"');
  // The producer always writes captured_at (assess_capture); no fallback to generated_at.
  const captured = parseTime(snap.captured_at);
  const generated = parseTime(snap.generated_at);
  if (!Number.isFinite(captured) || !Number.isFinite(generated)) {
    return unavailable('hub_timestamp_missing', 'Snapshot captured_at or generated_at missing or without time zone');
  }
  if (captured > generated + FUTURE_TOLERANCE_MS || generated > cutoff + FUTURE_TOLERANCE_MS) {
    return unavailable('hub_timestamp_future', 'Snapshot is dated after its assessment or the Hub cutoff');
  }
  const sessionState = snap.session_state as HubSession;
  if (!(SESSION_STATES as readonly unknown[]).includes(sessionState)) return unavailable('hub_session_unknown', `session_state ${String(sessionState)}`);
  if (!isDate(snap.target_session) || !isDate(snap.source_session) || snap.source_session >= snap.target_session) {
    return unavailable('hub_session_missing', 'Snapshot source_session/target_session missing, invalid or out of order');
  }
  const maxAge = sessionState === 'closed' ? CLOSED_MAX_AGE_MS : LIVE_MAX_AGE_MS;
  if (cutoff - captured > maxAge) return unavailable('hub_snapshot_stale', `Snapshot is ${Math.round((cutoff - captured) / 60_000)} min old (${sessionState})`);
  // Quote filters need a Hub snapshot from the same live session; fundamentals-only screens do not.
  const neededState = requestedSession === 'regular' ? 'rth' : requestedSession === 'premarket' ? 'premarket' : null;
  if (neededState && sessionState !== neededState) {
    return unavailable('hub_session_mismatch', `Requested ${requestedSession} quotes but the Hub snapshot is ${sessionState}`);
  }

  // ── Sector catalog ──
  if (!Array.isArray(snap.sectors) || snap.sectors.length === 0) return unavailable('hub_sectors_incomplete', 'Snapshot has no sector catalog');
  const known: string[] = [];
  for (const s of snap.sectors) {
    if (!isRecord(s) || s.kind !== 'sector' || typeof s.id !== 'string' || !s.id.startsWith('sector:')) {
      return unavailable('hub_sectors_incomplete', 'Malformed sector row in the snapshot');
    }
    if (known.includes(s.id)) return unavailable('hub_sectors_incomplete', `Duplicate sector ${s.id}`);
    known.push(s.id);
  }
  const sectorRow = (snap.sectors as Record<string, unknown>[]).find(s => s.id === sectorId)!;
  if (!known.includes(sectorId)) {
    return { ok: false, status: 'invalid_request', reason: 'sector_unknown', detail: `MyTrade has no sector ${sectorId}`, known_sector_ids: known };
  }

  // ── Monitored cohort: every row must be well-formed before any membership is read ──
  if (!Array.isArray(snap.tickers) || !Array.isArray(snap.candidates)) return unavailable('hub_payload_incomplete', 'Snapshot tickers or candidates missing');
  const rows = snap.tickers;
  const keys = new Set<string>();
  for (const r of rows) {
    if (!isRecord(r) || typeof r.id !== 'string' || !r.id.trim()) return unavailable('hub_payload_incomplete', 'Ticker row without id');
    if (!(ASSET_CLASSES as readonly unknown[]).includes(r.asset_class)) {
      return unavailable('hub_asset_class_unknown', `Row ${r.id} has asset_class ${String(r.asset_class)}`, { tickers: [r.id] });
    }
    if (!Array.isArray(r.sector_ids) || !(r.sector_ids as unknown[]).every(x => typeof x === 'string')) {
      return unavailable('hub_payload_incomplete', `Row ${r.id} has no sector_ids list`, { tickers: [r.id] });
    }
    const key = rowKey(r.id);
    if (keys.has(key)) return unavailable('hub_duplicate_ticker_rows', `Snapshot lists ${key} twice (after symbol normalization)`, { tickers: [key] });
    keys.add(key);
  }
  const typed = rows as Array<Record<string, unknown> & { id: string; sector_ids: string[] }>;
  const missingCandidates = (snap.candidates as unknown[]).filter(c => typeof c !== 'string' || !keys.has(rowKey(c)));
  if (missingCandidates.length) return unavailable('hub_tickers_incomplete', 'Snapshot candidates are missing from its ticker rows', { tickers: missingCandidates.map(String) });

  // Only stocks are screenable members. ETF/index rows legitimately carry sector links (e.g. XLK ->
  // sector:technology); they are excluded from the stock universe, not treated as an error.
  const stocks = typed.filter(r => r.asset_class === 'stock');
  if (!stocks.length) return unavailable('hub_stock_cohort_empty', 'Snapshot has no monitored stock rows; membership cannot be read');
  // A stock whose sector is unknown (no sector:* id from the catalog: none, only market:us, or an id
  // the catalog does not define) could belong to the requested sector.
  const unresolved = stocks.filter(r => !r.sector_ids.some(s => known.includes(s))
    || r.sector_ids.some(s => s !== 'market:us' && !known.includes(s))).map(r => r.id);

  const members = stocks.filter(r => r.sector_ids.includes(sectorId) && !unresolved.includes(r.id)).map(r => r.id);
  if (!members.length && unresolved.length) {
    // Zero proven members while some membership is unknown: not a genuine empty sector.
    return unavailable('hub_sector_membership_unknown',
      `No proven member of ${sectorId}, and ${unresolved.length} monitored stock(s) have unknown sector membership`, { tickers: unresolved });
  }
  const unsupported = members.filter(t => normalizeTicker(t) === null);
  if (unsupported.length) {
    return unavailable('hub_member_ticker_unsupported', 'A member symbol is not a supported US ticker; refusing rather than dropping it', { tickers: unsupported });
  }
  const tickers = members.map(t => normalizeTicker(t) as string);

  return {
    ok: true,
    sector_id: sectorId,
    tickers,
    provenance: {
      kind: 'mytrade_sector',
      source: `trade_ideas_hub:${INTELLIGENCE_PATH}`,
      sector_id: sectorId,
      sector_title: sectorRow.title ?? null,
      sector_reference_etf: Array.isArray(sectorRow.members) ? sectorRow.members : [],
      membership: 'mytrade_broker_industry_proxy_not_gics',
      coverage: 'monitored_cohort_only_not_whole_sector',
      // partial: some monitored stocks have unknown sector membership and may be missing from tickers.
      membership_coverage: unresolved.length ? 'partial' : 'complete',
      membership_unknown_count: unresolved.length,
      membership_unknown_tickers: unresolved,
      member_count: tickers.length,
      monitored_stock_count: stocks.length,
      monitored_row_count: typed.length,
      candidates_are_admitted_trades: false,
      execution_authority: 'none',
      session_validity: 'hub_status_at_current_cutoff',
      hub_status: payload.status,
      session_state: sessionState,
      source_session: snap.source_session,
      target_session: snap.target_session,
      generated_at: snap.generated_at,
      captured_at: snap.captured_at,
      hub_cutoff: payload.cutoff,
      assessment_id: snap.assessment_id ?? null,
      universe_sha256: snap.universe_sha256 ?? null,
      input_sha256: snap.input_sha256 ?? null,
    },
  };
}
