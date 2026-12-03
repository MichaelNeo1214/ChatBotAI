/**
 * Static wiring for the assistant library, the tools palette and the analysis
 * studios (Sections 9, 13, 14, 23.3 and 26.1).
 *
 * Source-level checks only: no server and no browser. They guard the failures
 * that are invisible until a user clicks — a drawer with no opener, a tool with
 * no id, a script loaded after the main bundle, a palette that silently lost
 * one of the 18 tools, or a service worker serving the previous cache.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../css/style.css', import.meta.url), 'utf8');
const assistants = readFileSync(new URL('../js/assistants.js', import.meta.url), 'utf8');
const tools = readFileSync(new URL('../js/tools-sandbox.js', import.meta.url), 'utf8');
const projects = readFileSync(new URL('../js/projects.js', import.meta.url), 'utf8');
const adapter = readFileSync(new URL('../api/[...path].ts', import.meta.url), 'utf8');

function has(haystack: string, needle: RegExp | string, where: string): void {
  const found = typeof needle === 'string' ? haystack.includes(needle) : needle.test(haystack);
  assert.ok(found, `${where} is missing ${String(needle)}`);
}

describe('script loading and offline cache', () => {
  test('the assistant and tools modules load before the main bundle', () => {
    const assistantsAt = html.indexOf('src="js/assistants.js"');
    const toolsAt = html.indexOf('src="js/tools-sandbox.js"');
    const mainAt = html.indexOf('src="js/script.js"');
    assert.ok(assistantsAt > 0, 'assistants.js is loaded');
    assert.ok(toolsAt > 0, 'tools-sandbox.js is loaded');
    assert.ok(mainAt > 0, 'script.js is loaded');
    assert.ok(assistantsAt < mainAt, 'assistants.js loads before script.js');
    assert.ok(toolsAt < mainAt, 'tools-sandbox.js loads before script.js');
  });

  test('the service worker precaches both modules under a new cache version', () => {
    has(sw, "'/js/assistants.js'", 'sw.js precache');
    has(sw, "'/js/tools-sandbox.js'", 'sw.js precache');
    has(sw, /CACHE_NAME = 'chatbotai-static-v18'/, 'sw.js cache version');
  });
});

describe('My Assistants drawer', () => {
  test('has an opener, a library, a detail pane and a builder', () => {
    for (const id of [
      'wsAssistants',
      'assistantsDrawer',
      'assistantsDrawerTitle',
      'assistantsClose',
      'assistantSearch',
      'assistantCategory',
      'assistantFavoritesOnly',
      'assistantsList',
      'assistantsEmpty',
      'assistantDetail',
      'assistantDetailName',
      'assistantDetailMeta',
      'assistantDetailBody',
      'assistantFavorite',
      'assistantDuplicate',
      'assistantStart',
      'assistantEdit',
      'assistantDelete',
      'assistantNew',
      'assistantBuilder',
      'assistantName',
      'assistantDescription',
      'assistantInstruction',
      'assistantGreeting',
      'assistantStarters',
      'assistantStyle',
      'assistantCategory',
      'assistantVisibility',
      'assistantPreferredModel',
      'assistantKnowledge',
      'assistantTools',
      'assistantPreview',
      'assistantSave',
      'assistantCancel',
      'assistantNote',
      'assistantAvatar',
      'assistantBanner',
      'assistantBannerName',
      'assistantBannerText',
      'assistantBannerStarters',
      'assistantBannerClose',
      'assistantAgentGoal',
      'assistantRunAgent',
      'assistantAgentHistory',
    ]) {
      has(html, `id="${id}"`, 'index.html');
    }
  });

  test('the client covers the library views, ratings, builder and chat handoff', () => {
    for (const view of ['mine', 'featured', 'recent']) {
      has(html, `data-assistant-view="${view}"`, 'index.html library tabs');
    }
    has(assistants, "params.set('view'", 'assistants.js');
    has(assistants, '/assistants', 'assistants.js');
    has(assistants, '/rate', 'assistants.js');
    has(assistants, '/favorite', 'assistants.js');
    has(assistants, '/duplicate', 'assistants.js');
    has(assistants, 'updatePreview', 'assistants.js');
    has(assistants, '/chat', 'assistants.js');
    has(assistants, 'ChatBotChats.setThread', 'assistants.js');
    has(assistants, 'ChatBotChat.loadConversation', 'assistants.js');
    has(assistants, 'assistantKnowledge', 'assistants.js');
    has(assistants, 'assistantTools', 'assistants.js');
    has(assistants, 'ChatBotAssistants', 'assistants.js');
    for (const category of ['coding', 'study', 'writing', 'data_analyst', 'research', 'business']) {
      has(assistants, category, 'assistants.js');
    }
  });

  test('the assistant banner offers starters and a way back to the plain chat', () => {
    has(assistants, 'assistantBannerStarters', 'assistants.js');
    has(assistants, 'assistantBannerClose', 'assistants.js');
    has(css, '.assistant-banner', 'style.css');
    has(css, '.assistant-starter', 'style.css');
    has(css, '.assistant-tool-pill', 'style.css');
  });
});

describe('agent progress and approval', () => {
  test('carries the plan, approval controls, log and stop button', () => {
    for (const id of [
      'agentPanel',
      'agentTitle',
      'agentStatus',
      'agentPlan',
      'agentApproval',
      'agentApprovalText',
      'agentApprove',
      'agentReject',
      'agentLog',
      'agentLogBody',
      'agentLogsToggle',
      'agentStop',
      'agentClose',
    ]) {
      has(html, `id="${id}"`, 'index.html');
    }
  });

  test('streams the run, resumes a checkpoint and cancels it', () => {
    has(tools, '/api/agents/run', 'tools-sandbox.js');
    has(tools, '/approve', 'tools-sandbox.js');
    has(tools, "'approve'", 'tools-sandbox.js');
    has(tools, "'reject'", 'tools-sandbox.js');
    has(tools, '/cancel', 'tools-sandbox.js');
    has(tools, 'approval_required', 'tools-sandbox.js');
    has(tools, 'step_completed', 'tools-sandbox.js');
    has(tools, 'readAgentStream', 'tools-sandbox.js');
    has(css, '.agent-approval', 'style.css');
    has(css, '.agent-step', 'style.css');
    has(css, '.agent-log', 'style.css');
  });
});

describe('tools palette', () => {
  test('lists all 18 tools with availability badges, chips and a run card', () => {
    for (const id of [
      'btnTools',
      'toolsMenu',
      'toolsMenuList',
      'toolSearch',
      'toolHistory',
      'toolActiveChips',
      'toolRunCard',
      'toolRunTitle',
      'toolRunStatus',
      'toolRunProgress',
      'toolRunInput',
      'toolRunOutput',
      'toolRunArtifacts',
      'toolRunCancel',
      'toolRunRetry',
      'toolRunClose',
    ]) {
      has(html, `id="${id}"`, 'index.html');
    }

    const keys = [...tools.matchAll(/\{ key: '([a-z_]+)', name: '/g)].map((match) => match[1]);
    assert.equal(keys.length, 18, `fallback palette has 18 tools, found ${keys.length}`);
    assert.deepEqual(
      [...new Set(keys)].sort(),
      [
        'calculator',
        'canvas',
        'code_interpreter',
        'data_analysis',
        'deep_research',
        'diagram',
        'document',
        'file_analysis',
        'image_generation',
        'image_understanding',
        'mermaid',
        'presentation',
        'spreadsheet',
        'summarizer',
        'translator',
        'url_reader',
        'voice',
        'web_search',
      ],
    );

    has(tools, "fetch('/api/tools'", 'tools-sandbox.js');
    has(tools, 'tool-availability', 'tools-sandbox.js');
    has(tools, 'AbortController', 'tools-sandbox.js');
    has(tools, '/execute', 'tools-sandbox.js');
    has(tools, '/history', 'tools-sandbox.js');
    has(css, '.tool-palette', 'style.css');
    has(css, '.tool-menu-item', 'style.css');
    has(css, '.tool-chip', 'style.css');
    has(css, '.tool-run-card', 'style.css');
  });

  test('never evaluates tool input in the page', () => {
    assert.doesNotMatch(tools, /\beval\s*\(/, 'the palette must not call eval');
    assert.doesNotMatch(tools, /new Function\s*\(/, 'the palette must not build functions from strings');
  });
});

describe('code interpreter and data studios', () => {
  test('wires the sandbox editor, console, artifacts and run history', () => {
    for (const id of [
      'sandboxStudio',
      'sandboxStudioTitle',
      'sandboxClose',
      'sandboxCode',
      'sandboxTimeout',
      'sandboxRun',
      'sandboxClear',
      'sandboxNote',
      'sandboxStdout',
      'sandboxStderr',
      'sandboxArtifacts',
      'sandboxRuns',
    ]) {
      has(html, `id="${id}"`, 'index.html');
    }
    has(tools, '/api/sandbox/runs', 'tools-sandbox.js');
    has(tools, '/artifacts.zip', 'tools-sandbox.js');
    has(tools, 'renderSandboxArtifacts', 'tools-sandbox.js');
    has(css, '.studio-overlay', 'style.css');
    has(css, '.studio-code', 'style.css');
    has(css, '.studio-output', 'style.css');
  });

  test('wires the data profiler, all seven charts and every export', () => {
    for (const id of [
      'dataStudio',
      'dataStudioTitle',
      'dataStudioClose',
      'dataFile',
      'dataCsv',
      'dataAnalyze',
      'dataChartType',
      'dataExportCsv',
      'dataExportXlsx',
      'dataExportJson',
      'dataNote',
      'dataProfile',
      'dataCharts',
    ]) {
      has(html, `id="${id}"`, 'index.html');
    }
    for (const type of ['bar', 'line', 'pie', 'scatter', 'histogram', 'area', 'heatmap']) {
      has(html, new RegExp(`<option value="${type}"`), 'dataChartType');
    }
    has(tools, '/data-analysis/analyze', 'tools-sandbox.js');
    has(tools, '/data-analysis/chart', 'tools-sandbox.js');
    has(tools, '/data-analysis/export', 'tools-sandbox.js');
    has(tools, 'safeSvg', 'tools-sandbox.js');
    has(css, '.data-table', 'style.css');
    has(css, '.data-chart', 'style.css');
  });

  test('exposes one entry point for the rest of the app', () => {
    has(tools, 'ChatBotTools', 'tools-sandbox.js');
    has(tools, 'runAgent', 'tools-sandbox.js');
    has(tools, 'openSandbox', 'tools-sandbox.js');
    has(tools, 'openDataStudio', 'tools-sandbox.js');
    has(tools, 'showAgentLogs', 'tools-sandbox.js');
  });
});

describe('collections and sort wiring', () => {
  test('the projects drawer groups chats and documents and sorts the list', () => {
    for (const id of [
      'projectSort',
      'collectionsSection',
      'collectionsList',
      'collectionItems',
      'collectionName',
      'collectionKind',
      'collectionCreate',
      'collectionAddChat',
      'collectionAddFile',
      'collectionFileId',
      'collectionNote',
    ]) {
      has(html, `id="${id}"`, 'index.html');
    }
    for (const sort of ['newest', 'oldest', 'alphabetical', 'updated']) {
      has(html, new RegExp(`<option value="${sort}"`), 'projectSort');
    }
    has(projects, '/collections', 'projects.js');
    has(projects, "params.set('sort'", 'projects.js');
    has(projects, 'data-collection-remove-item', 'projects.js');
  });
});

describe('vercel parity', () => {
  test('registers every new route prefix in the adapter', () => {
    for (const prefix of [
      'api/assistants',
      'api/agents',
      'api/sandbox',
      'api/data-analysis',
      'api/tools',
      'api/collections',
    ]) {
      has(adapter, prefix, 'api/[...path].ts');
    }
  });
});
