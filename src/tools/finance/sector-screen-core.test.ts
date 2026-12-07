import { describe, expect, test } from 'bun:test';
import {
  MAX_TICKERS, ScreenRequestError, resolveScope, screen, validateCriteria, validateUniverses,
  type Candidate, type Criteria, type Snapshot, type Universe,
} from './sector-screen-core.js';

const NOW = Date.parse('2026-12-07T15:00:00Z');
const cands = (...t: string[]): Candidate[] => t.map(ticker => ({ ticker, input: ticker }));
const base: Criteria = { session: 'regular', filters: [{ field: 'price', operator: 'gte', value: 10 }], limit: 25, sort: null, unsupported_criteria: [] };

function snap(ticker: string, quote: Record<string, unknown> = {}, fundamentals?: Record<string, unknown>, at = NOW): Snapshot {
  return {
    quote: { ticker, provider_symbol: ticker, currency: 'USD', quote_type: 'EQUITY', exchange_timezone: 'America/New_York',
      market_state: 'REGULAR', time: new Date(at), exchange_delay_minutes: 0, price: 20, close: 19, volume: 1000, market_cap: 1e9, ...quote },
    fundamentals, errors: [], sourceUrls: [`fixture://${ticker}`], retrievedAt: new Date(at).toISOString(),
  };
}

function reasonOf(fn: () => unknown): string {
  try { fn(); } catch (e) { if (e instanceof ScreenRequestError) return `${e.status}:${e.reason}`; throw e; }
  return 'no_error';
}

const universe = (asOf: string): Universe => ({ id: 'chips', asOf, source: { kind: 'issuer_holdings', ref: 'https://issuer.example/holdings.csv' }, tickers: ['NVDA', 'AMD'] });

describe('scope binding', () => {
  test('no scope, both scopes, unset config, unknown, stale and future universes are refused', () => {
    expect(reasonOf(() => resolveScope({}, [], NOW))).toBe('invalid_request:scope_missing');
    expect(reasonOf(() => resolveScope({ tickers: ['AAPL'], universe_id: 'chips' }, [universe('2026-12-07')], NOW))).toBe('invalid_request:scope_conflict');
    expect(reasonOf(() => resolveScope({ universe_id: 'chips' }, null, NOW))).toBe('unavailable:universe_config_missing');
    expect(reasonOf(() => resolveScope({ universe_id: 'other' }, [universe('2026-12-07')], NOW))).toBe('invalid_request:universe_unknown');
    expect(reasonOf(() => resolveScope({ universe_id: 'chips' }, [universe('2026-11-20')], NOW))).toBe('unavailable:universe_stale');
    expect(reasonOf(() => resolveScope({ universe_id: 'chips' }, [universe('2026-12-09')], NOW))).toBe('unavailable:universe_future_dated');
  });

  test('explicit tickers are normalized and deduplicated, never broadened; bad inputs reported per ticker', () => {
    const s = resolveScope({ tickers: ['aapl', 'BRK.B', 'brk b', '???', 'AAPL'] }, [], NOW);
    expect(s.candidates.map(c => c.ticker)).toEqual(['AAPL', 'BRK-B']);
    expect(s.rejected_inputs).toEqual([{ input: '???', reason: 'invalid_us_ticker' }]);
    expect(s.provenance.membership).toBe('caller_supplied_unverified');
    expect(reasonOf(() => resolveScope({ tickers: ['???'] }, [], NOW))).toBe('invalid_request:no_valid_tickers');
  });

  test('a scope above the cap is refused, not cut', () => {
    const many = Array.from({ length: MAX_TICKERS + 1 }, (_, i) => `A${i}`);
    expect(reasonOf(() => resolveScope({ tickers: many }, [], NOW))).toBe('invalid_request:scope_too_large');
  });

  test('a fresh managed universe resolves to exactly its members with provenance', () => {
    const s = resolveScope({ universe_id: 'chips' }, [universe('2026-12-05')], NOW);
    expect(s.candidates.map(c => c.ticker)).toEqual(['NVDA', 'AMD']);
    expect(s.provenance).toMatchObject({ universe_id: 'chips', as_of: '2026-12-05', age_days: 2 });
  });

  test('example and untraceable universe entries never load', () => {
    expect(reasonOf(() => validateUniverses([{ ...universe('2026-12-07'), example: true }]))).toBe('unavailable:universe_config_invalid');
    expect(reasonOf(() => validateUniverses([{ ...universe('2026-12-07'), source: { kind: 'manual_approved', ref: 'list' } }]))).toBe('unavailable:universe_config_invalid');
    expect(reasonOf(() => validateUniverses([{ ...universe('2026-12-07'), source: { kind: 'issuer_holdings', ref: 'http://x' } }]))).toBe('unavailable:universe_config_invalid');
    expect(reasonOf(() => validateUniverses([{ ...universe('2026-12-07'), source: { kind: 'trade_ideas_hub', ref: 'copied' } }]))).toBe('unavailable:universe_config_invalid');
    expect(validateUniverses([universe('2026-12-07')])[0].tickers).toEqual(['NVDA', 'AMD']);
  });
});

describe('criteria binding', () => {
  test('unsupported criteria stop the run before any provider call', async () => {
    let calls = 0;
    const c = { ...base, unsupported_criteria: ['RVOL above 2'] };
    await expect(screen(cands('AAA'), c, async t => { calls++; return snap(t); }, () => NOW)).rejects.toThrow('Unsupported criteria');
    expect(calls).toBe(0);
  });

  test('premarket only allows price among quote fields', () => {
    expect(reasonOf(() => validateCriteria({ ...base, session: 'premarket', filters: [{ field: 'volume', operator: 'gt', value: 0 }] })))
      .toBe('invalid_request:field_not_available_premarket');
    expect(reasonOf(() => validateCriteria({ ...base, session: 'premarket' }))).toBe('no_error');
  });
});

describe('screen outcomes', () => {
  const run = (load: (t: string) => Promise<Snapshot>, c: Criteria = base, t = cands('AAA', 'BBB')) => screen(t, c, load, () => NOW);

  test('true empty: every ticker checked, none matched', async () => {
    const r = await run(async t => snap(t, { price: 9 }));
    expect(r.status).toBe('empty');
    expect(r.counts).toMatchObject({ requested: 2, evaluated: 2, matched: 0, unknown: 0, excluded: 2 });
  });

  test('all provider errors are unavailable, not empty', async () => {
    const r = await run(async () => { throw new Error('429'); });
    expect(r.status).toBe('unavailable');
    expect(r.unknown.map(u => u.reasons[0])).toEqual(['provider_error:429', 'provider_error:429']);
  });

  test('partial keeps matches and names the unknown ticker', async () => {
    const r = await run(async t => snap(t, t === 'AAA' ? {} : { price: null }));
    expect(r.status).toBe('partial');
    expect(r.results.map(x => x.ticker)).toEqual(['AAA']);
    expect(r.unknown[0]).toMatchObject({ ticker: 'BBB', reasons: ['missing_or_invalid:price'] });
  });

  test('partial can hold zero results and is still not empty', async () => {
    const r = await run(async t => (t === 'AAA' ? snap(t, { price: 9 }) : snap(t, { price: undefined })));
    expect(r.status).toBe('partial');
    expect(r.results).toEqual([]);
  });

  test('stale, wrong-session and future quotes are unknown, never matched', async () => {
    for (const q of [{ time: new Date(NOW - 30 * 60_000) }, { market_state: 'PRE' }, { market_state: 'CLOSED' },
      { time: new Date(NOW + 60_000) }, { exchange_delay_minutes: undefined }, { exchange_delay_minutes: 30 }, { time: undefined }]) {
      expect((await run(async t => snap(t, q))).status).toBe('unavailable');
    }
    const r = await run(async t => snap(t, { time: new Date(NOW - 30 * 60_000) }));
    expect(r.unknown[0].reasons).toContain('quote_stale');
  });

  test('premarket uses the premarket price and time only in PRE state', async () => {
    const pm = { ...base, session: 'premarket' as const, filters: [{ field: 'price' as const, operator: 'gte' as const, value: 10 }] };
    const ok = await run(async t => snap(t, { market_state: 'PRE', price: 5, pre_market_price: 12, pre_market_time: new Date(NOW) }), pm);
    expect(ok.status).toBe('ok');
    expect(ok.results[0].values.price).toBe(12);
    const reg = await run(async t => snap(t, { market_state: 'REGULAR', pre_market_price: 12, pre_market_time: new Date(NOW) }), pm);
    expect(reg.status).toBe('unavailable');
  });

  test('identity must be a USD US equity for the exact ticker', async () => {
    for (const q of [{ currency: 'EUR' }, { quote_type: 'ETF' }, { provider_symbol: 'OTHER' }, { exchange_timezone: 'Europe/London' }]) {
      expect((await run(async t => snap(t, q))).status).toBe('unavailable');
    }
  });

  test('missing or non-positive P/E is unknown, not cheap; a definite AND failure still excludes', async () => {
    const pe: Criteria = { ...base, filters: [{ field: 'pe_ratio', operator: 'lt', value: 15 }] };
    const r = await run(async t => snap(t, {}, { ticker: t, pe_ratio: -5 }), pe);
    expect(r.status).toBe('unavailable');
    const and: Criteria = { ...base, filters: [...base.filters, { field: 'revenue_growth', operator: 'gt', value: 0.2 }] };
    expect((await run(async t => snap(t, { price: 9 }), and)).status).toBe('empty');
  });

  test('sort happens before the limit and truncation is reported', async () => {
    const r = await run(async t => snap(t, { price: t === 'AAA' ? 11 : 30 }), { ...base, limit: 1, sort: { field: 'price', direction: 'desc' } });
    expect(r.results.map(x => x.ticker)).toEqual(['BBB']);
    expect(r).toMatchObject({ truncated: true, counts: { matched: 2, returned: 1 } });
  });

  test('budget exhaustion marks the rest unknown and stops calling the provider (fake clock)', async () => {
    let t = NOW;
    let calls = 0;
    const r = await screen(cands('AAA', 'BBB', 'CCC'), base, async x => { calls++; const s = snap(x, {}, undefined, t); t += 25_000; return s; }, () => t);
    expect(calls).toBe(2);
    expect(r.status).toBe('partial');
    expect(r.unknown).toEqual([expect.objectContaining({ ticker: 'CCC', reasons: ['screening_budget_exhausted'] })]);
  });
});
