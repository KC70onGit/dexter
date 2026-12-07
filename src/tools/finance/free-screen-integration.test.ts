import { describe, expect, test } from 'bun:test';
import { mapQuoteSnapshot, type api } from './free-api.js';
import { createSnapshotLoader, readUniverseConfig, runScreen, type ScreenStocksInput } from './screen-stocks.js';
import { GET_MARKET_DATA_DESCRIPTION, ownershipUnavailable } from './get-market-data.js';

const identity = { ticker: 'AAA', provider_symbol: 'AAA', currency: 'USD', quote_type: 'EQUITY', exchange_timezone: 'America/New_York' };

describe('free quote adapter contract', () => {
  test('existing snapshot keys keep their values; new metadata is additive', () => {
    const t = new Date('2026-12-07T15:00:00Z');
    const s = mapQuoteSnapshot('AAA', { symbol: 'AAA', regularMarketPrice: 10, regularMarketOpen: 9, regularMarketDayHigh: 11,
      regularMarketDayLow: 8, regularMarketPreviousClose: 9.5, regularMarketVolume: 100, marketCap: 1e9, regularMarketTime: t,
      currency: 'USD', quoteType: 'EQUITY', exchangeTimezoneName: 'America/New_York', exchangeDataDelayedBy: 0, marketState: 'REGULAR' });
    expect(s).toMatchObject({ ticker: 'AAA', price: 10, open: 9, high: 11, low: 8, close: 9.5, volume: 100, market_cap: 1e9, time: t });
    expect(s).toMatchObject({ provider_symbol: 'AAA', currency: 'USD', quote_type: 'EQUITY', market_state: 'REGULAR', exchange_delay_minutes: 0 });
    expect(s.pre_market_price).toBeUndefined();
  });
});

describe('snapshot loader (no network)', () => {
  test('uses only the two supported GETs and never asks for caching', async () => {
    const calls: unknown[][] = [];
    const get: typeof api.get = async (...args) => { calls.push(args); return { data: { snapshot: { ...identity } }, url: 'fixture://ok' }; };
    const s = await createSnapshotLoader(get)('AAA', true);
    expect(calls).toEqual([['/prices/snapshot/', { ticker: 'AAA' }], ['/financial-metrics/snapshot/', { ticker: 'AAA' }]]);
    expect(s.sourceUrls).toEqual(['fixture://ok', 'fixture://ok']);
  });

  test('an empty payload is reported missing and costs no second request', async () => {
    let calls = 0;
    const get: typeof api.get = async () => { calls++; return { data: {}, url: 'fixture://empty' }; };
    const s = await createSnapshotLoader(get)('AAA', true);
    expect(calls).toBe(1);
    expect(s.quote).toBeUndefined();
    expect(s.errors).toEqual(['missing_snapshot:/prices/snapshot/']);
  });

  test('a non-USD quote is not followed by a fundamentals request', async () => {
    let calls = 0;
    const get: typeof api.get = async () => { calls++; return { data: { snapshot: { ...identity, currency: 'EUR' } }, url: 'fixture://eur' }; };
    await createSnapshotLoader(get)('AAA', true);
    expect(calls).toBe(1);
  });
});

describe('screener tool entry (no network, no model)', () => {
  const input: ScreenStocksInput = { session: 'regular', filters: [{ field: 'price', operator: 'gte', value: 10 }], unsupported_criteria: [] };

  test('unset universe configuration is unavailable, not empty, and calls no provider', async () => {
    let calls = 0;
    const { data } = await runScreen({ ...input, universe_id: 'chips' }, { readUniverses: async () => null, loader: async () => { calls++; throw new Error('no'); } });
    expect(data).toMatchObject({ status: 'unavailable', reason: 'universe_config_missing', results: [] });
    expect(calls).toBe(0);
  });

  test('the shipped example config never loads as a live universe', async () => {
    await expect(readUniverseConfig(new URL('../../../config/sector-universes.example.json', import.meta.url))).rejects.toThrow('Example universe');
  });

  test('explicit tickers are echoed and marked unverified membership', async () => {
    const now = Date.parse('2026-12-07T15:00:00Z');
    const { data } = await runScreen({ ...input, tickers: ['aaa'] }, {
      clock: () => now,
      loader: async t => ({ quote: { ...identity, ticker: t, provider_symbol: t, market_state: 'REGULAR', time: new Date(now), exchange_delay_minutes: 0, price: 12 },
        errors: [], sourceUrls: ['fixture://q'], retrievedAt: new Date(now).toISOString() }),
    });
    expect(data).toMatchObject({ status: 'ok', requested_scope: { tickers: ['aaa'], universe_id: null }, scope: { membership: 'caller_supplied_unverified' } });
  });
});

describe('ownership capability', () => {
  test('every ownership kind returns explicit unavailable, no holdings and no source URLs', async () => {
    for (const kind of ['insider', 'institutional', 'beneficial'] as const) {
      const out = JSON.parse(String(await ownershipUnavailable.invoke({ kind, ticker: 'aapl' })));
      expect(out.data).toMatchObject({ status: 'unavailable', kind, ticker: 'AAPL', holdings: null });
      expect(out.sourceUrls).toBeUndefined();
    }
  });

  test('market-data description no longer advertises holdings data', () => {
    expect(GET_MARKET_DATA_DESCRIPTION).not.toContain('what insiders hold)');
    expect(GET_MARKET_DATA_DESCRIPTION).toContain('free mode has NO ownership data');
  });
});
