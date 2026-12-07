import { describe, expect, test } from 'bun:test';
import { normalizeSectorId, sectorScopeFromIntelligence } from './sector-scope.js';
import { runScreen, type ScreenStocksInput } from '../finance/screen-stocks.js';
import type { Snapshot, Universe } from '../finance/sector-screen-core.js';

// Synthetic fixtures shaped like Trade_Ideas_hub/global_market_intelligence.py::IntelligencePayload with an
// algotrader.global_market_intelligence.models.Snapshot (contract global_market_intelligence_v1).
// Monday 2026-12-07 10:00 ET (15:00Z): RTH, source session Fri 12-04, target session 12-07.
const NOW = Date.parse('2026-12-07T15:00:00Z');
const T = '2026-12-07T14:59:30Z';
type Row = Record<string, unknown>;
const stock = (id: string, sector_ids: string[]): Row => ({ id, kind: 'ticker', asset_class: 'stock', sector_ids });
const etf = (id: string, sector_ids: string[]): Row => ({ id, kind: 'ticker', asset_class: 'etf', sector_ids });
const sectorGroup = (name: string, etfSymbol: string): Row => ({ id: `sector:${name}`, title: name, kind: 'sector', members: [etfSymbol] });
const SECTORS = (): Row[] => [sectorGroup('technology', 'XLK'), sectorGroup('energy', 'XLE'), sectorGroup('utilities', 'XLU')];
// Canonical producer rows: sector ETFs carry their sector link; SPY maps to market:us; one index row.
const baseTickers = (): Row[] => [stock('NVDA', ['sector:technology']), stock('MSFT', ['sector:technology']), stock('XOM', ['sector:energy']),
  etf('XLK', ['sector:technology']), etf('XLE', ['sector:energy']), etf('SPY', ['market:us']),
  { id: '^VIX', kind: 'ticker', asset_class: 'index', sector_ids: [] }];

function payload(over: Row = {}, snapOver: Row = {}): Row {
  return {
    available: true, status: 'available', cutoff: '2026-12-07T15:00:00Z', execution_authority: 'none',
    snapshot: {
      contract: 'global_market_intelligence_v1', assessment_id: 'a'.repeat(64), generated_at: T, captured_at: T,
      source_session: '2026-12-04', target_session: '2026-12-07', session_state: 'rth',
      sectors: SECTORS(), themes: [{ id: 'theme:ai', kind: 'theme', members: ['NVDA', 'XOM'] }],
      tickers: baseTickers(), candidates: ['NVDA'], universe_sha256: 'b'.repeat(64), input_sha256: 'c'.repeat(64),
      execution_authority: 'none', ...snapOver,
    },
    ...over,
  };
}
const scope = (p: unknown, sector = 'technology', now = NOW, session: 'regular' | 'premarket' | null = null) =>
  sectorScopeFromIntelligence(p, sector, now, session);
const reason = (r: ReturnType<typeof scope>) => (r.ok ? 'ok' : `${r.status}:${r.reason}`);

describe('sector id input', () => {
  test('names map to the producer id form, nothing fuzzy', () => {
    expect(normalizeSectorId('Health Care')).toBe('sector:health_care');
    expect(normalizeSectorId('sector:technology')).toBe('sector:technology');
    expect(normalizeSectorId('tech!')).toBeNull();
  });
});

describe('membership from the monitored cohort', () => {
  test('members are exactly the mapped stocks; sector-linked ETFs, indexes and themes are excluded, not rejected', () => {
    const r = scope(payload());
    expect(r.ok && r.tickers).toEqual(['NVDA', 'MSFT']);
    expect(r.ok && r.provenance).toMatchObject({ kind: 'mytrade_sector', sector_reference_etf: ['XLK'], membership: 'mytrade_broker_industry_proxy_not_gics',
      coverage: 'monitored_cohort_only_not_whole_sector', membership_coverage: 'complete', membership_unknown_count: 0,
      monitored_stock_count: 3, monitored_row_count: 7, candidates_are_admitted_trades: false, execution_authority: 'none', captured_at: T });
  });

  test('unmapped stocks with proven members: screen the proven members, coverage partial with the unknown list', () => {
    const rows = [...baseTickers(), stock('AMD', []), stock('PLTR', ['market:us']), stock('TSM', ['sector:semis'])];
    const r = scope(payload({}, { tickers: rows }));
    expect(r.ok && r.tickers).toEqual(['NVDA', 'MSFT']);
    expect(r.ok && r.provenance).toMatchObject({ membership_coverage: 'partial', membership_unknown_count: 3, membership_unknown_tickers: ['AMD', 'PLTR', 'TSM'] });
  });

  test('zero proven members while membership is unknown is unavailable, not empty', () => {
    const r = scope(payload({}, { tickers: [...baseTickers(), stock('AMD', [])] }), 'utilities');
    expect(r).toMatchObject({ ok: false, status: 'unavailable', reason: 'hub_sector_membership_unknown', tickers: ['AMD'] });
  });

  test('a known sector with every stock mapped and none in it is a genuine empty', () => {
    expect(scope(payload(), 'utilities')).toMatchObject({ ok: true, tickers: [], provenance: { membership_coverage: 'complete' } });
  });

  test('no monitored stock rows at all is unavailable, not empty', () => {
    expect(reason(scope(payload({}, { tickers: [etf('XLK', ['sector:technology'])], candidates: [] }), 'utilities'))).toBe('unavailable:hub_stock_cohort_empty');
    expect(reason(scope(payload({}, { tickers: [], candidates: [] }), 'utilities'))).toBe('unavailable:hub_stock_cohort_empty');
  });

  test('missing, wrong-cased or unknown asset classes fail closed', () => {
    for (const asset_class of [undefined, null, 'STOCK', 'equity']) {
      const rows = [...baseTickers(), { id: 'AMD', asset_class, sector_ids: ['sector:technology'] }];
      expect(reason(scope(payload({}, { tickers: rows })))).toBe('unavailable:hub_asset_class_unknown');
    }
  });

  test('raw and alias-normalized duplicate rows fail closed', () => {
    for (const dup of [stock('NVDA', ['sector:technology']), stock('nvda', ['sector:energy'])]) {
      expect(reason(scope(payload({}, { tickers: [...baseTickers(), dup] })))).toBe('unavailable:hub_duplicate_ticker_rows');
    }
    const brk = [...baseTickers(), stock('BRK.B', ['sector:energy']), stock('BRK-B', ['sector:technology'])];
    expect(scope(payload({}, { tickers: brk }))).toMatchObject({ ok: false, reason: 'hub_duplicate_ticker_rows', tickers: ['BRK-B'] });
  });

  test('a member listed after row 25 is included', () => {
    const filler = Array.from({ length: 30 }, (_, i) => stock(`E${String.fromCharCode(65 + (i % 26))}${i}`, ['sector:energy']));
    const r = scope(payload({}, { tickers: [...filler, stock('AMD', ['sector:technology']), ...baseTickers()] }));
    expect(r.ok && r.tickers).toEqual(['AMD', 'NVDA', 'MSFT']);
  });

  test('candidates missing from the ticker rows and unsupported member symbols fail closed', () => {
    expect(reason(scope(payload({}, { candidates: ['NVDA', 'AMD'] })))).toBe('unavailable:hub_tickers_incomplete');
    expect(scope(payload({}, { tickers: [...baseTickers(), stock('ES=F', ['sector:technology'])] })))
      .toMatchObject({ ok: false, reason: 'hub_member_ticker_unsupported', tickers: ['ES=F'] });
  });
});

describe('sector catalog', () => {
  test('empty, malformed or duplicate catalog is unavailable; an unknown sector on a valid catalog is invalid_request', () => {
    expect(reason(scope(payload({}, { sectors: [] })))).toBe('unavailable:hub_sectors_incomplete');
    expect(reason(scope(payload({}, { sectors: [...SECTORS(), { id: 'technology', kind: 'sector' }] })))).toBe('unavailable:hub_sectors_incomplete');
    expect(reason(scope(payload({}, { sectors: [...SECTORS(), sectorGroup('energy', 'XLE')] })))).toBe('unavailable:hub_sectors_incomplete');
    expect(scope(payload(), 'semiconductors')).toMatchObject({ ok: false, status: 'invalid_request', reason: 'sector_unknown',
      known_sector_ids: ['sector:technology', 'sector:energy', 'sector:utilities'] });
  });
});

describe('session and time validity', () => {
  test('the Hub verdict decides session validity: unavailable, disabled and stale fail closed; partial coverage is accepted', () => {
    expect(reason(scope(payload({ available: false, status: 'unavailable', snapshot: null, reason: 'Native observations are not published yet.' })))).toBe('unavailable:hub_unavailable');
    expect(reason(scope(payload({ available: false, status: 'disabled', snapshot: null })))).toBe('unavailable:hub_disabled');
    expect(reason(scope(payload({ status: 'stale' })))).toBe('unavailable:hub_snapshot_stale');
    expect(reason(scope(payload({ status: 'partial' })))).toBe('ok');
  });

  test('the Hub cutoff must be the request time', () => {
    expect(reason(scope(payload({ cutoff: '2026-12-07T14:40:00Z' })))).toBe('unavailable:hub_cutoff_not_current');
    expect(reason(scope(payload({ cutoff: '2026-12-07T15:05:00Z' })))).toBe('unavailable:hub_timestamp_future');
    expect(reason(scope(payload({ cutoff: null })))).toBe('unavailable:hub_timestamp_missing');
  });

  test('captured_at is required (no generated_at fallback), zone-qualified and not after generated_at or the cutoff', () => {
    expect(reason(scope(payload({}, { captured_at: null })))).toBe('unavailable:hub_timestamp_missing');
    expect(reason(scope(payload({}, { captured_at: '2026-12-07T14:59:30' })))).toBe('unavailable:hub_timestamp_missing');
    expect(reason(scope(payload({}, { captured_at: '2026-12-07T15:02:00Z' })))).toBe('unavailable:hub_timestamp_future');
    expect(reason(scope(payload({}, { generated_at: '2026-12-07T15:02:00Z' })))).toBe('unavailable:hub_timestamp_future');
    expect(reason(scope(payload({}, { captured_at: '2026-12-07T14:30:00Z', generated_at: '2026-12-07T14:30:00Z' })))).toBe('unavailable:hub_snapshot_stale');
  });

  test('invalid, impossible or out-of-order session dates fail closed without throwing', () => {
    expect(reason(scope(payload({}, { target_session: '2026-02-30' })))).toBe('unavailable:hub_session_missing');
    expect(reason(scope(payload({}, { target_session: '9999-99-99' })))).toBe('unavailable:hub_session_missing');
    expect(reason(scope(payload({}, { target_session: undefined })))).toBe('unavailable:hub_session_missing');
    expect(reason(scope(payload({}, { source_session: '2026-12-07' })))).toBe('unavailable:hub_session_missing');
    expect(reason(scope(payload({}, { session_state: 'weekend' })))).toBe('unavailable:hub_session_unknown');
  });

  test('closed market: the last session snapshot stays valid at a closed cutoff (Saturday), not for days', () => {
    const SAT = Date.parse('2026-12-05T15:00:00Z');
    const closed = (captured: string) => payload({ cutoff: '2026-12-05T15:00:00Z' }, { session_state: 'closed', captured_at: captured, generated_at: captured });
    expect(reason(scope(closed('2026-12-04T21:05:00Z'), 'technology', SAT))).toBe('ok');
    expect(reason(scope(closed('2026-11-30T21:05:00Z'), 'technology', SAT))).toBe('unavailable:hub_snapshot_stale');
  });

  test('quote filters need a Hub snapshot from the same live session; fundamentals-only does not', () => {
    expect(reason(scope(payload(), 'technology', NOW, 'regular'))).toBe('ok');
    expect(reason(scope(payload({}, { session_state: 'premarket' }), 'technology', NOW, 'regular'))).toBe('unavailable:hub_session_mismatch');
    expect(reason(scope(payload(), 'technology', NOW, 'premarket'))).toBe('unavailable:hub_session_mismatch');
    expect(reason(scope(payload({}, { session_state: 'closed' }), 'technology', NOW, 'regular'))).toBe('unavailable:hub_session_mismatch');
    expect(reason(scope(payload({}, { session_state: 'premarket' }), 'technology', NOW, null))).toBe('ok');
  });

  test('wrong contract or any execution authority fails closed', () => {
    expect(reason(scope(payload({}, { contract: 'other_v2' })))).toBe('unavailable:hub_contract_mismatch');
    expect(reason(scope(payload({ execution_authority: 'orders' })))).toBe('unavailable:hub_payload_invalid');
    expect(reason(scope(payload({}, { execution_authority: 'orders' })))).toBe('unavailable:hub_payload_invalid');
    expect(reason(scope(payload({}, { execution_authority: undefined })))).toBe('unavailable:hub_payload_invalid');
  });
});

describe('stock_screener wiring (no network, no model)', () => {
  const base: ScreenStocksInput = { session: 'regular', filters: [{ field: 'price', operator: 'gte', value: 10 }], unsupported_criteria: [] };
  const fundamentalsOnly: ScreenStocksInput = { session: 'regular', filters: [{ field: 'pe_ratio', operator: 'lt', value: 40 }], unsupported_criteria: [] };
  const quote = (t: string, price = t === 'NVDA' ? 50 : 5): Snapshot => ({ quote: { ticker: t, provider_symbol: t, currency: 'USD', quote_type: 'EQUITY',
    exchange_timezone: 'America/New_York', market_state: 'REGULAR', time: new Date(NOW), exchange_delay_minutes: 0, price },
    fundamentals: { ticker: t, pe_ratio: 20 }, errors: [], sourceUrls: [`fixture://${t}`], retrievedAt: new Date(NOW).toISOString() });
  const flags = { execution_authority: 'none', candidates_are_admitted_trades: false };

  test('a MyTrade sector screens exactly its proven members and carries provenance and non-execution flags', async () => {
    const seen: string[] = [];
    const { data } = await runScreen({ ...base, mytrade_sector: 'Technology' }, {
      clock: () => NOW, readMyTradeIntelligence: async () => payload(), loader: async t => { seen.push(t); return quote(t); },
    });
    expect(seen).toEqual(['NVDA', 'MSFT']);
    expect(data).toMatchObject({ status: 'ok', counts: { requested: 2, matched: 1, excluded: 1 }, ...flags,
      scope: { kind: 'mytrade_sector', sector_id: 'sector:technology', membership_coverage: 'complete' } });
  });

  test('partially unknown membership turns an ok screen into partial and names the unknown stocks', async () => {
    const p = payload({}, { tickers: [...baseTickers(), stock('AMD', [])] });
    const { data } = await runScreen({ ...base, mytrade_sector: 'technology' }, { clock: () => NOW, readMyTradeIntelligence: async () => p, loader: async t => quote(t) });
    expect(data).toMatchObject({ status: 'partial', screen_status: 'ok', partial_reason: 'sector_membership_partially_unknown',
      scope: { membership_unknown_count: 1, membership_unknown_tickers: ['AMD'] }, ...flags });
  });

  test('a regular-quote screen on a premarket Hub snapshot is refused; fundamentals-only proceeds', async () => {
    const p = payload({}, { session_state: 'premarket' });
    const deps = { clock: () => NOW, readMyTradeIntelligence: async () => p, loader: async (t: string) => quote(t) };
    expect((await runScreen({ ...base, mytrade_sector: 'technology' }, deps)).data).toMatchObject({ status: 'unavailable', reason: 'hub_session_mismatch', ...flags });
    expect((await runScreen({ ...fundamentalsOnly, mytrade_sector: 'technology' }, deps)).data).toMatchObject({ status: 'ok', counts: { matched: 2 } });
  });

  test('more than 25 members are all evaluated before the result limit', async () => {
    const tech = Array.from({ length: 30 }, (_, i) => stock(`T${String.fromCharCode(65 + (i % 26))}${i}`, ['sector:technology']));
    const p = payload({}, { tickers: [...tech, etf('XLK', ['sector:technology'])], candidates: [] });
    const { data } = await runScreen({ ...base, mytrade_sector: 'technology' }, { clock: () => NOW, readMyTradeIntelligence: async () => p, loader: async t => quote(t, 20) });
    expect(data).toMatchObject({ status: 'ok', truncated: true, counts: { requested: 30, matched: 30, returned: 25 } });
  });

  test('a sector above the 50-ticker cap is unavailable, never a cut list', async () => {
    let calls = 0;
    const tech = Array.from({ length: 51 }, (_, i) => stock(`T${String.fromCharCode(65 + (i % 26))}${i}`, ['sector:technology']));
    const p = payload({}, { tickers: tech, candidates: [] });
    const { data } = await runScreen({ ...base, mytrade_sector: 'technology' }, { clock: () => NOW, readMyTradeIntelligence: async () => p, loader: async t => { calls++; return quote(t); } });
    expect(data).toMatchObject({ status: 'unavailable', reason: 'hub_sector_above_cap', results: [], ...flags });
    expect(calls).toBe(0);
  });

  test('a failed Hub request or invalid Hub scope screens nothing', async () => {
    let calls = 0;
    const loader = async (t: string) => { calls++; return quote(t); };
    const failed = await runScreen({ ...base, mytrade_sector: 'technology' }, { clock: () => NOW, loader, readMyTradeIntelligence: async () => { throw new Error('Trade Ideas Hub timed out'); } });
    expect(failed.data).toMatchObject({ status: 'unavailable', reason: 'hub_request_failed', results: [], ...flags });
    const stale = await runScreen({ ...base, mytrade_sector: 'technology' }, { clock: () => NOW, loader, readMyTradeIntelligence: async () => payload({ status: 'stale' }) });
    expect(stale.data).toMatchObject({ status: 'unavailable', reason: 'hub_snapshot_stale', ...flags });
    expect(calls).toBe(0);
  });

  test('a genuine empty sector returns empty with zero counts, distinct from unavailable', async () => {
    const { data } = await runScreen({ ...base, mytrade_sector: 'utilities' }, { clock: () => NOW, readMyTradeIntelligence: async () => payload() });
    expect(data).toMatchObject({ status: 'empty', reason: 'sector_has_no_monitored_members', counts: { requested: 0 }, ...flags });
  });

  test('two scopes are refused before any read; blank scope fields do not count', async () => {
    let reads = 0;
    let configReads = 0;
    const deps = { clock: () => NOW, readMyTradeIntelligence: async () => { reads++; return payload(); },
      readUniverses: async () => { configReads++; return null; }, loader: async (t: string) => quote(t) };
    expect((await runScreen({ ...base, mytrade_sector: 'technology', tickers: ['AAPL'] }, deps)).data).toMatchObject({ status: 'invalid_request', reason: 'scope_conflict' });
    expect((await runScreen({ ...base, mytrade_sector: 'technology', universe_id: 'chips' }, deps)).data).toMatchObject({ status: 'invalid_request', reason: 'scope_conflict' });
    expect((await runScreen({ ...base, tickers: ['NVDA'], universe_id: '   ', mytrade_sector: ' ' }, deps)).data).toMatchObject({ status: 'ok', scope: { kind: 'tickers' } });
    expect(reads).toBe(0);
    expect(configReads).toBe(0);
  });

  test('configured-universe scope still works without touching the Hub', async () => {
    let reads = 0;
    const chips: Universe = { id: 'chips', asOf: '2026-12-06', source: { kind: 'issuer_holdings', ref: 'https://issuer.example/holdings.csv' }, tickers: ['NVDA', 'AMD'] };
    const { data, sourceUrls } = await runScreen({ ...base, universe_id: ' chips ' }, {
      clock: () => NOW, readUniverses: async () => [chips], readMyTradeIntelligence: async () => { reads++; return payload(); }, loader: async t => quote(t),
    });
    expect(data).toMatchObject({ status: 'ok', scope: { kind: 'universe', universe_id: 'chips' }, ...flags });
    expect(sourceUrls).toContain('https://issuer.example/holdings.csv');
    expect(reads).toBe(0);
  });
});
