import { StructuredToolInterface } from '@langchain/core/tools';
import {
  ALGOTRADER_CHART_DESCRIPTION,
  ALGOTRADER_HEALTH_DESCRIPTION,
  ALGOTRADER_MARKET_REGIME_DESCRIPTION,  // [FIX-403]
  ALGOTRADER_POSITIONS_DESCRIPTION,
  ALGOTRADER_REQUEST_TRADE_DESCRIPTION,
  ALGOTRADER_SIGNALS_DESCRIPTION,
  ALGOTRADER_STATUS_DESCRIPTION,
  ALGOTRADER_TRADES_DESCRIPTION,
  createAlgoTraderChartTool,
  createAlgoTraderHealthTool,
  createAlgoTraderMarketRegimeTool,  // [FIX-403]
  createAlgoTraderPositionsTool,
  createAlgoTraderRequestTradeTool,
  createAlgoTraderSignalsTool,
  createAlgoTraderStatusTool,
  createAlgoTraderTradesTool,
} from './algotrader/index.js';
import { createGetFinancials, createGetMarketData, createReadFilings, createScreenStocks } from './finance/index.js';
import { exaSearch, perplexitySearch, tavilySearch, langSearch, WEB_SEARCH_DESCRIPTION, xSearchTool, X_SEARCH_DESCRIPTION } from './search/index.js';
import { createWebSearchTool, type WebSearchProvider } from './search/web-search.js';
import { getSetting } from '../utils/config.js';
import type { SearchProviderId } from '../utils/env.js';
import { skillTool, SKILL_TOOL_DESCRIPTION } from './skill.js';
import { createWebFetch, WEB_FETCH_DESCRIPTION } from './fetch/web-fetch.js';
import { browserTool, BROWSER_DESCRIPTION } from './browser/browser.js';
import {
  dayTradingKbReadTool,
  dayTradingKbSearchTool,
  DAYTRADING_KB_READ_DESCRIPTION,
  DAYTRADING_KB_SEARCH_DESCRIPTION,
} from './daytrading-kb/index.js';
import {
  internalWikiReadTool,
  internalWikiSearchTool,
  INTERNAL_WIKI_READ_DESCRIPTION,
  INTERNAL_WIKI_SEARCH_DESCRIPTION,
} from './internal-wiki/index.js';
import {
  createTradeIdeasIntegratedUniverseTool,
  createTradeIdeasOpeningSessionTool,
  createTradeIdeasQualityAssuranceTool,
  createTradeIdeasWatchlistsTool,
  TRADE_IDEAS_INTEGRATED_UNIVERSE_DESCRIPTION,
  TRADE_IDEAS_OPENING_SESSION_DESCRIPTION,
  TRADE_IDEAS_QUALITY_ASSURANCE_DESCRIPTION,
  TRADE_IDEAS_WATCHLISTS_DESCRIPTION,
} from './trade-ideas-hub/index.js';
import {
  workflowListTool,
  workflowReadTool,
  workflowRunTool,
  workflowStatusTool,
  WORKFLOW_LIST_DESCRIPTION,
  WORKFLOW_READ_DESCRIPTION,
  WORKFLOW_RUN_DESCRIPTION,
  WORKFLOW_STATUS_DESCRIPTION,
} from './workflows/index.js';
import { readFileTool, READ_FILE_DESCRIPTION } from './filesystem/read-file.js';
import { writeFileTool, WRITE_FILE_DESCRIPTION } from './filesystem/write-file.js';
import { editFileTool, EDIT_FILE_DESCRIPTION } from './filesystem/edit-file.js';
import { GET_FINANCIALS_DESCRIPTION } from './finance/get-financials.js';
import { GET_MARKET_DATA_DESCRIPTION } from './finance/get-market-data.js';
import { READ_FILINGS_DESCRIPTION } from './finance/read-filings.js';
import { SCREEN_STOCKS_DESCRIPTION } from './finance/screen-stocks.js';
import { heartbeatTool, HEARTBEAT_TOOL_DESCRIPTION } from './heartbeat/heartbeat-tool.js';
import { cronTool, CRON_TOOL_DESCRIPTION } from './cron/cron-tool.js';
import { memoryGetTool, MEMORY_GET_DESCRIPTION, memorySearchTool, MEMORY_SEARCH_DESCRIPTION, memoryUpdateTool, MEMORY_UPDATE_DESCRIPTION } from './memory/index.js';
import { discoverSkills } from '../skills/index.js';
import { createSpawnSubagent, SPAWN_SUBAGENT_DESCRIPTION } from './subagent/spawn-subagent.js';
import { createAskUserQuestion, ASK_USER_QUESTION_DESCRIPTION } from './ask-user-question/ask-user-question.js';
import { createBash, BASH_TOOL_DESCRIPTION } from './bash/bash-tool.js';

/**
 * A registered tool with its rich description for system prompt injection.
 */
export interface RegisteredTool {
  /** Tool name (must match the tool's name property) */
  name: string;
  /** The actual tool instance */
  tool: StructuredToolInterface;
  /** Rich description for system prompt (includes when to use, when not to use, etc.) */
  description: string;
  /** 1-2 sentence description for token-optimized system prompts. */
  compactDescription: string;
  /** Whether this tool can safely execute concurrently with other concurrent-safe tools. */
  concurrencySafe: boolean;
}

/**
 * Get all registered tools with their descriptions.
 * Conditionally includes tools based on environment configuration.
 *
 * @param model - The model name (needed for tools that require model-specific configuration)
 * @returns Array of registered tools
 */
export function getToolRegistry(model: string): RegisteredTool[] {
  const tools: RegisteredTool[] = [
    {
      name: 'algotrader_health',
      tool: createAlgoTraderHealthTool(),
      description: ALGOTRADER_HEALTH_DESCRIPTION,
      compactDescription: 'Read live AlgoTrader health and freshness before making claims about current state. Treat non-authoritative session_state as a stale monitor signal, not exchange-hours proof.',
      concurrencySafe: true,
    },
    {  // [FIX-403]
      name: 'algotrader_market_regime',
      tool: createAlgoTraderMarketRegimeTool(),
      description: ALGOTRADER_MARKET_REGIME_DESCRIPTION,
      compactDescription: 'Read the AlgoTrader SPY regime snapshot, QQQ bias, VIX stress, and market style. Use for explicit /MR, AlgoTrader regime, or SPY regime questions only.',
      concurrencySafe: true,
    },
    {
      name: 'algotrader_status',
      tool: createAlgoTraderStatusTool(),
      description: ALGOTRADER_STATUS_DESCRIPTION,
      compactDescription: 'Read IBKR broker/gateway connectivity. Use for "Is IBKR up?" or "Is the engine connected?"; for "Can I trade?" pair it with algotrader_health.',
      concurrencySafe: true,
    },
    {
      name: 'algotrader_positions',
      tool: createAlgoTraderPositionsTool(),
      description: ALGOTRADER_POSITIONS_DESCRIPTION,
      compactDescription: 'Read the live AlgoTrader positions snapshot with staleness metadata.',
      concurrencySafe: true,
    },
    {
      name: 'algotrader_signals',
      tool: createAlgoTraderSignalsTool(),
      description: ALGOTRADER_SIGNALS_DESCRIPTION,
      compactDescription: 'Read the current live AlgoTrader signal list.',
      concurrencySafe: true,
    },
    {
      name: 'algotrader_trades',
      tool: createAlgoTraderTradesTool(),
      description: ALGOTRADER_TRADES_DESCRIPTION,
      compactDescription: 'Read recent AlgoTrader trade history, excluding simulated rows by default.',
      concurrencySafe: true,
    },
    {
      name: 'algotrader_chart',
      tool: createAlgoTraderChartTool(),
      description: ALGOTRADER_CHART_DESCRIPTION,
      compactDescription: 'Read a cached AlgoTrader chart payload for a ticker.',
      concurrencySafe: true,
    },
    {
      name: 'algotrader_request_trade',
      tool: createAlgoTraderRequestTradeTool(),
      description: ALGOTRADER_REQUEST_TRADE_DESCRIPTION,
      compactDescription: 'Prepare a live trade request for Telegram confirmation buttons. Does not execute immediately.',
      concurrencySafe: false,
    },
    {
      name: 'trade_ideas_integrated_universe',
      tool: createTradeIdeasIntegratedUniverseTool(),
      description: TRADE_IDEAS_INTEGRATED_UNIVERSE_DESCRIPTION,
      compactDescription: 'Read the Trade Ideas Hub integrated ticker universe and ranked candidates. Hub API first, canonical local artifact fallback; read-only.',
      concurrencySafe: true,
    },
    {
      name: 'trade_ideas_quality_assurance',
      tool: createTradeIdeasQualityAssuranceTool(),
      description: TRADE_IDEAS_QUALITY_ASSURANCE_DESCRIPTION,
      compactDescription: 'Read existing Trade Ideas Hub/runtime QA truth for pipeline quality, freshness, and validation checks. Does not invent a second QA verdict.',
      concurrencySafe: true,
    },
    {
      name: 'trade_ideas_opening_session',
      tool: createTradeIdeasOpeningSessionTool(),
      description: TRADE_IDEAS_OPENING_SESSION_DESCRIPTION,
      compactDescription: 'Read opening-session candidates and preopen evidence from the Hub or persisted artifacts. Read-only; no order routing.',
      concurrencySafe: true,
    },
    {
      name: 'trade_ideas_watchlists',
      tool: createTradeIdeasWatchlistsTool(),
      description: TRADE_IDEAS_WATCHLISTS_DESCRIPTION,
      compactDescription: 'Read generated Trade Ideas watchlists and watchlist matrices. Hub API first, local watchlist artifact fallback; read-only.',
      concurrencySafe: true,
    },
    {
      name: 'get_financials',
      tool: createGetFinancials(model),
      description: GET_FINANCIALS_DESCRIPTION,
      compactDescription: 'Financial statements and metrics. Handles multi-company/multi-metric queries in one call.',
      concurrencySafe: true,
    },
    {
      name: 'get_market_data',
      tool: createGetMarketData(model),
      description: GET_MARKET_DATA_DESCRIPTION,
      compactDescription: 'Stock/crypto prices, company news, insider trade activity (Form 4). Ownership holdings unavailable in free mode. Handles multi-asset queries in one call.',
      concurrencySafe: true,
    },
    {
      name: 'read_filings',
      tool: createReadFilings(model),
      description: READ_FILINGS_DESCRIPTION,
      compactDescription: 'SEC filings (10-K, 10-Q, 8-K). Extracts and summarizes specific filing sections.',
      concurrencySafe: true,
    },
    {
      name: 'stock_screener',
      tool: createScreenStocks(model),
      description: SCREEN_STOCKS_DESCRIPTION,
      compactDescription: 'Screen an explicit ticker list, one configured sector universe or one MyTrade sector (not whole-market) by price, valuation, margins and growth.',
      concurrencySafe: true,
    },
    {
      name: 'spawn_subagent',
      tool: createSpawnSubagent(model),
      description: SPAWN_SUBAGENT_DESCRIPTION,
      compactDescription: 'Delegate a focused sub-task to an isolated subagent. Emit multiple calls in one turn to run independent sub-tasks in parallel.',
      concurrencySafe: true,
    },
    {
      name: 'ask_user_question',
      tool: createAskUserQuestion(),
      description: ASK_USER_QUESTION_DESCRIPTION,
      compactDescription: 'Ask the user 1-4 multiple-choice questions mid-turn and wait for their answers. CLI only.',
      concurrencySafe: false,
    },
    {
      name: 'web_fetch',
      tool: createWebFetch(model),
      description: WEB_FETCH_DESCRIPTION,
      compactDescription: 'Fetch a URL and answer a prompt about its content (HTML→markdown, fast-model summarized).',
      concurrencySafe: true,
    },
    {
      name: 'browser',
      tool: browserTool,
      description: BROWSER_DESCRIPTION,
      compactDescription: 'JavaScript-rendered pages and interactive navigation. Actions: navigate, snapshot, act, read, close.',
      concurrencySafe: true,
    },
    {
      name: 'daytrading_kb_search',
      tool: dayTradingKbSearchTool,
      description: DAYTRADING_KB_SEARCH_DESCRIPTION,
      compactDescription: 'Search the local r/Daytrading KB for education, workflow, broker, and psychology guidance.',
      concurrencySafe: true,
    },
    {
      name: 'daytrading_kb_read',
      tool: dayTradingKbReadTool,
      description: DAYTRADING_KB_READ_DESCRIPTION,
      compactDescription: 'Read a curated or normalized local DayTrading KB document by path.',
      concurrencySafe: true,
    },
    {
      name: 'internal_wiki_search',
      tool: internalWikiSearchTool,
      description: INTERNAL_WIKI_SEARCH_DESCRIPTION,
      compactDescription: 'Search the local internal engineering wiki for architecture, status, runbooks, and config guidance.',
      concurrencySafe: true,
    },
    {
      name: 'internal_wiki_read',
      tool: internalWikiReadTool,
      description: INTERNAL_WIKI_READ_DESCRIPTION,
      compactDescription: 'Read a local internal engineering wiki document by path.',
      concurrencySafe: true,
    },
    {
      name: 'workflow_list',
      tool: workflowListTool,
      description: WORKFLOW_LIST_DESCRIPTION,
      compactDescription: 'List local markdown workflows and show which ones Dexter can start remotely.',
      concurrencySafe: true,
    },
    {
      name: 'workflow_read',
      tool: workflowReadTool,
      description: WORKFLOW_READ_DESCRIPTION,
      compactDescription: 'Read a local workflow runbook from .agents/workflows by path.',
      concurrencySafe: true,
    },
    {
      name: 'workflow_run',
      tool: workflowRunTool,
      description: WORKFLOW_RUN_DESCRIPTION,
      compactDescription: 'Start a vetted local workflow in the background and return a run id plus log path.',
      concurrencySafe: false,
    },
    {
      name: 'workflow_status',
      tool: workflowStatusTool,
      description: WORKFLOW_STATUS_DESCRIPTION,
      compactDescription: 'Check the latest status and log tail for a Dexter-started workflow run.',
      concurrencySafe: true,
    },
    {
      name: 'read_file',
      tool: readFileTool,
      description: READ_FILE_DESCRIPTION,
      compactDescription: 'Read a local file by path. Returns file content as text.',
      concurrencySafe: true,
    },
    {
      name: 'write_file',
      tool: writeFileTool,
      description: WRITE_FILE_DESCRIPTION,
      compactDescription: 'Create or overwrite a file. Requires user approval.',
      concurrencySafe: false,
    },
    {
      name: 'edit_file',
      tool: editFileTool,
      description: EDIT_FILE_DESCRIPTION,
      compactDescription: 'Edit a file by replacing text. Requires user approval.',
      concurrencySafe: false,
    },
    {
      name: 'heartbeat',
      tool: heartbeatTool,
      description: HEARTBEAT_TOOL_DESCRIPTION,
      compactDescription: 'View or update the periodic heartbeat checklist (.dexter/HEARTBEAT.md).',
      concurrencySafe: true,
    },
    {
      name: 'cron',
      tool: cronTool,
      description: CRON_TOOL_DESCRIPTION,
      compactDescription: 'Manage scheduled cron jobs (create, list, update, delete).',
      concurrencySafe: true,
    },
    {
      name: 'memory_search',
      tool: memorySearchTool,
      description: MEMORY_SEARCH_DESCRIPTION,
      compactDescription: 'Search persistent memory and past conversations for stored facts and preferences.',
      concurrencySafe: true,
    },
    {
      name: 'memory_get',
      tool: memoryGetTool,
      description: MEMORY_GET_DESCRIPTION,
      compactDescription: 'Read specific memory file sections by line range.',
      concurrencySafe: true,
    },
    {
      name: 'memory_update',
      tool: memoryUpdateTool,
      description: MEMORY_UPDATE_DESCRIPTION,
      compactDescription: 'Add, edit, or delete persistent memory entries.',
      concurrencySafe: false,
    },
  ];

  // Build web_search as a fallback chain over whichever providers have keys configured.
  // The user's preferred provider (set via /search) is tried first; the others act as fallbacks.
  const allWebSearchProviders: WebSearchProvider[] = [];
  if (process.env.EXASEARCH_API_KEY) {
    allWebSearchProviders.push({ id: 'exa', name: 'Exa', tool: exaSearch });
  }
  if (process.env.PERPLEXITY_API_KEY) {
    allWebSearchProviders.push({ id: 'perplexity', name: 'Perplexity', tool: perplexitySearch });
  }
  if (process.env.TAVILY_API_KEY) {
    allWebSearchProviders.push({ id: 'tavily', name: 'Tavily', tool: tavilySearch });
  }
  if (process.env.LANGSEARCH_API_KEY) {
    allWebSearchProviders.push({ id: 'langsearch', name: 'LangSearch', tool: langSearch });
  }

  if (allWebSearchProviders.length > 0) {
    const preferred = getSetting<SearchProviderId | undefined>('webSearchPreferredProvider', undefined);
    const orderedProviders = preferred
      ? [
          ...allWebSearchProviders.filter((p) => p.id === preferred),
          ...allWebSearchProviders.filter((p) => p.id !== preferred),
        ]
      : allWebSearchProviders;

    tools.push({
      name: 'web_search',
      tool: createWebSearchTool(orderedProviders),
      description: WEB_SEARCH_DESCRIPTION,
      compactDescription: 'Search the web for current information. Returns titles, URLs, and snippets.',
      concurrencySafe: true,
    });
  }

  if (process.env.X_BEARER_TOKEN) {
    tools.push({
      name: 'x_search',
      tool: xSearchTool,
      description: X_SEARCH_DESCRIPTION,
      compactDescription: 'Search X/Twitter for tweets, profiles, and threads.',
      concurrencySafe: true,
    });
  }

  const availableSkills = discoverSkills();
  if (availableSkills.length > 0) {
    tools.push({
      name: 'skill',
      tool: skillTool,
      description: SKILL_TOOL_DESCRIPTION,
      compactDescription: 'Invoke a specialized skill workflow (e.g., DCF valuation).',
      concurrencySafe: false,
    });
  }

  // bash: Unix/macOS only (uses /bin/sh + POSIX process groups). Channel gating
  // (CLI-only) is handled by CLI_ONLY_TOOLS in Agent.create.
  if (process.platform !== 'win32') {
    tools.push({
      name: 'bash',
      tool: createBash(model),
      description: BASH_TOOL_DESCRIPTION,
      compactDescription: 'Run a shell command (stdout/stderr/exit code). CLI only; every command asks for approval.',
      concurrencySafe: false,
    });
  }

  return tools;
}

/**
 * Build a name → concurrencySafe map for the tool executor.
 */
export function getToolConcurrencyMap(model: string): Map<string, boolean> {
  return new Map(getToolRegistry(model).map(t => [t.name, t.concurrencySafe]));
}

/**
 * Get just the tool instances for binding to the LLM.
 *
 * @param model - The model name
 * @returns Array of tool instances
 */
export function getTools(model: string): StructuredToolInterface[] {
  return getToolRegistry(model).map((t) => t.tool);
}

/**
 * Build the tool descriptions section for the system prompt.
 * Formats each tool's rich description with a header.
 *
 * @param model - The model name
 * @returns Formatted string with all tool descriptions
 */
/**
 * Build compact tool descriptions for token-optimized system prompts.
 * Uses 1-2 sentence descriptions instead of full multi-paragraph ones.
 * The LLM already has full tool schemas via bindTools().
 */
export function buildCompactToolDescriptions(model: string): string {
  return getToolRegistry(model)
    .map((t) => `- **${t.name}**: ${t.compactDescription}`)
    .join('\n');
}
