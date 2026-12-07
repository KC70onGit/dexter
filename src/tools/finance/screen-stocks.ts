import { DynamicStructuredTool } from '@langchain/core/tools';
import type { RunnableConfig } from '@langchain/core/runnables';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { formatToolResult } from '../types.js';
import { api } from './free-api.js';
import { withTimeout } from './utils.js';
import {
  FIELDS, OPERATORS, MAX_TICKERS, QUOTE_FIELDS, ScreenRequestError, resolveScope, screen, validateCriteria, validateUniverses,
  type Clock, type Criteria, type Loader, type Snapshot, type Universe,
} from './sector-screen-core.js';
import { TradeIdeasHubClient } from '../trade-ideas-hub/client.js';
import { sectorScopeFromIntelligence } from '../trade-ideas-hub/sector-scope.js';

/**
 * Sector-First screener (free mode). Deterministic: no model call inside the tool, so no
 * sector, ticker or condition is added or dropped here. The caller passes the scope and the
 * criteria as structured input; the result echoes exactly what was applied.
 */
export const SCREEN_STOCKS_DESCRIPTION = `
Read-only research screen over an EXPLICIT scope: tickers the user named, one managed sector universe by id, or one MyTrade sector. It is not a whole-market screener and has no default scope.

## When to Use

- The user names tickers, or a configured sector universe id, and asks which of them meet price/volume/valuation/margin/growth conditions
- The user asks for a sector from MyTrade / the Trade Ideas Hub (e.g. "MyTrade technology stocks above $20") → mytrade_sector

## When NOT to Use

- "Find all stocks that..." with no ticker list, universe or MyTrade sector — say that free mode has no market-wide screen; do not invent a ticker list
- Choosing a sector the user did not ask for — never pick or guess one
- Premarket volume, RVOL, ATR, historical or intraday-bar filters — not supported
- Execution or order decisions — quotes are free research snapshots; results are candidates, not admitted trades

## Usage Notes

- Exactly one scope: tickers (as the user gave them), universe_id, or mytrade_sector; never made up
- mytrade_sector is the sector name or id as the user asked for it (e.g. "technology", "sector:health_care"). Members are MyTrade's monitored stocks whose broker-industry primary sector is that sector: a bounded cohort, not the whole sector and not GICS. An unknown name returns the known sector ids; ask the user, do not choose
- Map every user condition to a filter. Put each condition you cannot map in unsupported_criteria (the run then stops with invalid_request) — never drop one silently
- session: "regular" (RTH quote) or "premarket" (only price is available premarket)
- Units: change_pct in percentage points (5% = 5); margins, ROE/ROA and growth as fractions (15% = 0.15)
- Status: ok (some matched), empty (every ticker checked, none matched), partial (some could not be checked), unavailable (nothing could be checked or no data/config), invalid_request
- Report unknown tickers and their reasons; unknown is not a failed condition
`.trim();

const FilterSchema = z.object({
  field: z.enum(FIELDS).describe('Supported metric field'),
  operator: z.enum(OPERATORS).describe('gt, gte, lt, lte or eq; use two filters for a range'),
  value: z.number().describe('Threshold in the unit of the field'),
});

const ScreenStocksInputSchema = z.object({
  tickers: z.array(z.string()).optional()
    .describe(`Tickers exactly as the user supplied them (max ${MAX_TICKERS}). Never invented or expanded from a sector name.`),
  universe_id: z.string().optional()
    .describe('Id of one configured, managed sector universe. Use only an id the user named.'),
  mytrade_sector: z.string().optional()
    .describe('One MyTrade (Trade Ideas Hub) sector the user asked for, e.g. "technology" or "sector:health_care". Never chosen by you.'),
  session: z.enum(['regular', 'premarket']).describe('regular = RTH quote; premarket = premarket quote (price only)'),
  filters: z.array(FilterSchema).max(12).describe('All user conditions, combined with AND. Empty only if the user gave none.'),
  unsupported_criteria: z.array(z.string())
    .describe('Every user condition that no filter field covers, verbatim. Empty array when all were mapped.'),
  sort: z.object({ field: z.enum(FIELDS), direction: z.enum(['asc', 'desc']) }).optional(),
  limit: z.number().int().min(1).max(MAX_TICKERS).optional().describe('Max results returned; default 25'),
});

export type ScreenStocksInput = z.infer<typeof ScreenStocksInputSchema>;

const PROVIDER_CALL_TIMEOUT_MS = 5_000;
const DEFAULT_UNIVERSE_PATH = new URL('../../../config/sector-universes.json', import.meta.url);

/** null = no universe configuration installed (unset). Never falls back to an example file. */
export async function readUniverseConfig(path: string | URL = process.env.DEXTER_SCREEN_UNIVERSES || DEFAULT_UNIVERSE_PATH): Promise<Universe[] | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ScreenRequestError('unavailable', 'universe_config_unreadable', e instanceof Error ? e.message : String(e));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ScreenRequestError('unavailable', 'universe_config_invalid', 'Universe configuration is not valid JSON');
  }
  return validateUniverses(parsed);
}

function snapshotRecord(data: Record<string, unknown>): Record<string, unknown> | undefined {
  const value = data.snapshot;
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length
    ? value as Record<string, unknown> : undefined;
}

/** Reuses the free quote adapter; only supported GET endpoints, never cached, never a paid source. */
export function createSnapshotLoader(get: typeof api.get = api.get, clock: Clock = Date.now): Loader {
  return async (ticker: string, needFundamentals: boolean): Promise<Snapshot> => {
    const sourceUrls: string[] = [];
    const errors: string[] = [];
    async function read(endpoint: string) {
      try {
        const result = await withTimeout(get(endpoint, { ticker }), PROVIDER_CALL_TIMEOUT_MS, `${endpoint} ${ticker}`);
        const snap = snapshotRecord(result.data);
        if (!snap) { errors.push(`missing_snapshot:${endpoint}`); return undefined; }
        sourceUrls.push(result.url);
        return snap;
      } catch (e) {
        errors.push(`provider_error:${endpoint}:${e instanceof Error ? e.message : String(e)}`);
        return undefined;
      }
    }
    const quote = await read('/prices/snapshot/');
    // Spend the second request only on a quote whose identity the screen will accept (same checks as identityIssue).
    const identityOk = quote?.ticker === ticker && quote.provider_symbol === ticker && quote.currency === 'USD'
      && quote.quote_type === 'EQUITY' && quote.exchange_timezone === 'America/New_York';
    const fundamentals = needFundamentals && identityOk ? await read('/financial-metrics/snapshot/') : undefined;
    return { quote, fundamentals, sourceUrls, errors, retrievedAt: new Date(clock()).toISOString() };
  };
}

export type ScreenDeps = {
  loader?: Loader;
  readUniverses?: () => Promise<Universe[] | null>;
  /** Raw /api/global-market-intelligence payload; default is the read-only Hub client (no fallback). */
  readMyTradeIntelligence?: () => Promise<unknown>;
  clock?: Clock;
};

const NOTE = 'Research only: free provider snapshots, not execution-grade quotes. Candidates, not admitted trades. No orders.';
/** Machine-readable non-execution flags on every screener payload, whatever the outcome. */
const NON_EXECUTION = { execution_authority: 'none', candidates_are_admitted_trades: false } as const;
const QUOTE_FIELD_SET: ReadonlySet<string> = new Set(QUOTE_FIELDS);

export async function runScreen(input: ScreenStocksInput, deps: ScreenDeps = {}): Promise<{ data: Record<string, unknown>; sourceUrls: string[] }> {
  const clock = deps.clock ?? Date.now;
  const criteria: Criteria = {
    session: input.session,
    filters: input.filters,
    limit: input.limit ?? 25,
    sort: input.sort ?? null,
    unsupported_criteria: input.unsupported_criteria,
  };
  const universeId = input.universe_id?.trim() || undefined;
  const sector = input.mytrade_sector?.trim() || undefined;
  const echo = {
    requested_scope: { tickers: input.tickers ?? null, universe_id: universeId ?? null, mytrade_sector: sector ?? null },
    criteria,
  };
  try {
    validateCriteria(criteria);
    const given = [input.tickers?.length, universeId, sector].filter(Boolean).length;
    if (given > 1) throw new ScreenRequestError('invalid_request', 'scope_conflict', 'Give exactly one of tickers, universe_id or mytrade_sector');

    let scope: ReturnType<typeof resolveScope>;
    let membershipPartial = false;
    if (sector) {
      let payload: unknown;
      try {
        payload = await (deps.readMyTradeIntelligence ?? (() => new TradeIdeasHubClient().getGlobalMarketIntelligence()))();
      } catch (e) {
        // Timeout, connection error, non-2xx or an explicit Hub error: no fallback, nothing screened.
        throw new ScreenRequestError('unavailable', 'hub_request_failed', e instanceof Error ? e.message : String(e));
      }
      const fields = [...criteria.filters.map(f => f.field), ...(criteria.sort ? [criteria.sort.field] : [])];
      const quoteSession = fields.some(f => QUOTE_FIELD_SET.has(f)) ? criteria.session : null;
      const hub = sectorScopeFromIntelligence(payload, sector, clock(), quoteSession);
      if (!hub.ok) {
        return {
          data: { status: hub.status, reason: hub.reason, error: hub.detail, results: [],
            ...(hub.known_sector_ids ? { known_sector_ids: hub.known_sector_ids } : {}),
            ...(hub.tickers ? { affected_tickers: hub.tickers } : {}), ...echo, ...NON_EXECUTION,
            note: hub.status === 'unavailable' ? 'No valid MyTrade sector scope; nothing was screened. This is not an empty match set.' : 'Request not run; fix the request.' },
          sourceUrls: [],
        };
      }
      if (!hub.tickers.length) {
        // Genuine empty: every monitored stock has a known sector and none is in this one.
        return {
          data: { status: 'empty', reason: 'sector_has_no_monitored_members', results: [],
            counts: { requested: 0, evaluated: 0, matched: 0, returned: 0, unknown: 0, excluded: 0, provider_calls: 0 },
            scope: hub.provenance, ...echo, ...NON_EXECUTION, note: NOTE },
          sourceUrls: [],
        };
      }
      if (hub.tickers.length > MAX_TICKERS) {
        throw new ScreenRequestError('unavailable', 'hub_sector_above_cap',
          `MyTrade ${hub.sector_id} has ${hub.tickers.length} members; the screen cap is ${MAX_TICKERS}. Nothing was screened rather than a cut list`);
      }
      const resolved = resolveScope({ tickers: hub.tickers }, [], clock());
      scope = { ...resolved, kind: 'tickers', provenance: hub.provenance };
      membershipPartial = hub.provenance.membership_coverage === 'partial';
    } else {
      const universes = universeId ? await (deps.readUniverses ?? (() => readUniverseConfig()))() : [];
      scope = resolveScope({ tickers: input.tickers, universe_id: universeId }, universes, clock());
    }
    const result = await screen(scope.candidates, criteria, deps.loader ?? createSnapshotLoader(api.get, clock), clock);
    // Unknown sector membership elsewhere in the cohort means the member list may be incomplete:
    // an ok or empty screen over the proven members is only partial for the sector.
    const status = membershipPartial && (result.status === 'ok' || result.status === 'empty') ? 'partial' : result.status;
    const sourceRef = scope.provenance.source as { ref?: string } | undefined;
    return {
      data: { ...result, status, ...(status !== result.status ? { screen_status: result.status, partial_reason: 'sector_membership_partially_unknown' } : {}),
        scope: { ...scope.provenance, rejected_inputs: scope.rejected_inputs }, ...echo, ...NON_EXECUTION, note: NOTE },
      // Only a real https source counts as a URL; a manual approval note stays in scope.source.
      sourceUrls: [...new Set([...(sourceRef?.ref && /^https:\/\//.test(sourceRef.ref) ? [sourceRef.ref] : []), ...result.source_urls])],
    };
  } catch (e) {
    const status = e instanceof ScreenRequestError ? e.status : 'unavailable';
    const reason = e instanceof ScreenRequestError ? e.reason : 'execution_error';
    return {
      data: { status, reason, error: e instanceof Error ? e.message : String(e), results: [], ...echo, ...NON_EXECUTION,
        note: status === 'unavailable' ? 'Nothing could be screened; this is not an empty match set.' : 'Request not run; fix the request.' },
      sourceUrls: [],
    };
  }
}

/** Signature kept for the registry; the model is no longer used inside the screener. */
export function createScreenStocks(_model: string, deps: ScreenDeps = {}): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name: 'stock_screener',
    description: 'Research screen over exactly one explicit scope: a ticker list, one configured sector universe, or one MyTrade sector the user asked for (not whole-market). Structured filters on price, volume, market cap, change %, valuation, margins and growth; reports ok/empty/partial/unavailable/invalid_request with per-ticker reasons.',
    schema: ScreenStocksInputSchema,
    func: async (input, _runManager, config?: RunnableConfig) => {
      const onProgress = config?.metadata?.onProgress as ((msg: string) => void) | undefined;
      onProgress?.('Screening explicit scope...');
      const { data, sourceUrls } = await runScreen(input, deps);
      return formatToolResult(data, sourceUrls);
    },
  });
}
