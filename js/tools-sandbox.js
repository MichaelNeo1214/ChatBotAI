/**
 * Compose tools, the agent runner and the analysis studios
 * (Sections 9.4, 13, 14 and 23.3).
 *
 * Three surfaces share this module:
 *
 * - the composer Tools palette, which lists all 18 tools with live availability
 *   and runs a server tool into an inspectable card (progress, safe input and
 *   output, retry, cancel);
 * - the agent panel, which streams a run's plan, steps, approval checkpoints
 *   and execution log;
 * - the code interpreter and data analysis studios.
 *
 * The server is the authority on availability and permissions. This module
 * only renders what the API returned.
 */

(function (global) {
    'use strict';

    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    /**
     * The 18 tools of Section 14.1, in menu order. Used only until
     * `/api/tools` answers (or when it is unreachable), so the palette is never
     * an empty box offline.
     */
    var TOOL_FALLBACK = [
        { key: 'web_search', name: 'Web Search', category: 'search', mode: 'server', available: true },
        { key: 'deep_research', name: 'Deep Research', category: 'search', mode: 'client', endpoint: '/api/research', available: true },
        { key: 'image_generation', name: 'Image Generation', category: 'media', mode: 'client', endpoint: '/api/images/generate', available: true },
        { key: 'image_understanding', name: 'Image Understanding', category: 'media', mode: 'client', endpoint: '/api/chat', available: true },
        { key: 'file_analysis', name: 'File Analysis', category: 'analysis', mode: 'server', available: true },
        { key: 'data_analysis', name: 'Data Analysis', category: 'analysis', mode: 'server', available: true },
        { key: 'code_interpreter', name: 'Code Interpreter', category: 'code', mode: 'server', available: true },
        { key: 'voice', name: 'Voice', category: 'media', mode: 'client', endpoint: '/api/voice/transcribe', available: true },
        { key: 'canvas', name: 'Canvas', category: 'productivity', mode: 'client', endpoint: '/api/canvas', available: true },
        { key: 'url_reader', name: 'URL Reader', category: 'search', mode: 'server', available: true },
        { key: 'summarizer', name: 'Summarizer', category: 'utility', mode: 'server', available: true },
        { key: 'translator', name: 'Translator', category: 'utility', mode: 'server', available: true },
        { key: 'calculator', name: 'Calculator', category: 'utility', mode: 'server', available: true },
        { key: 'mermaid', name: 'Mermaid Generator', category: 'productivity', mode: 'server', available: true },
        { key: 'diagram', name: 'Diagram Generator', category: 'productivity', mode: 'server', available: true },
        { key: 'presentation', name: 'Presentation Generator', category: 'productivity', mode: 'server', available: true },
        { key: 'document', name: 'Document Generator', category: 'productivity', mode: 'server', available: true },
        { key: 'spreadsheet', name: 'Spreadsheet Generator', category: 'productivity', mode: 'server', available: true }
    ];

    var state = {
        tools: TOOL_FALLBACK.slice(),
        filter: '',
        selected: [],
        activeController: null,
        lastRun: null,
        artifactUrl: null,
        agent: { runId: null, stepId: null, reader: null, steps: [] },
        data: { fileBase64: '', filename: '', csv: '', last: null }
    };

    function get(id) {
        return document.getElementById(id);
    }

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    async function readError(res) {
        var message = 'Request failed (' + res.status + ')';
        try {
            var body = await res.json();
            if (body && body.error) message = body.error.message || body.error.code || message;
        } catch (e) { /* non-JSON error body */ }
        var error = new Error(message);
        error.status = res.status;
        return error;
    }

    function jsonRequest(path, method, body, signal) {
        return fetch('/api' + path, {
            method: method,
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(body || {}),
            signal: signal
        }).then(async function (res) {
            if (!res.ok) throw await readError(res);
            return res.status === 204 ? null : res.json();
        });
    }

    function note(id, message, kind) {
        var el = get(id);
        if (!el) return;
        el.textContent = message || '';
        el.setAttribute('data-kind', kind || '');
    }

    function download(name, mimeType, base64) {
        var link = document.createElement('a');
        link.href = 'data:' + mimeType + ';base64,' + base64;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
    }

    // -----------------------------------------------------------------------
    // Tools palette
    // -----------------------------------------------------------------------

    async function loadTools() {
        try {
            var res = await fetch('/api/tools', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
            if (res.ok) {
                var body = await res.json();
                if (Array.isArray(body.tools) && body.tools.length > 0) state.tools = body.tools;
            }
        } catch (e) { /* the fallback list stays */ }
        renderMenu();
    }

    var CATEGORY_LABELS = {
        search: 'Search & research',
        media: 'Media & voice',
        analysis: 'Analysis',
        code: 'Code',
        productivity: 'Create & export',
        utility: 'Utilities'
    };

    function renderMenu() {
        var list = get('toolsMenuList');
        if (!list) return;
        var query = state.filter.toLowerCase();
        var tools = state.tools.filter(function (tool) {
            if (query === '') return true;
            return (tool.name + ' ' + tool.key + ' ' + tool.category).toLowerCase().indexOf(query) !== -1;
        });

        var groups = {};
        tools.forEach(function (tool) {
            if (!groups[tool.category]) groups[tool.category] = [];
            groups[tool.category].push(tool);
        });

        var order = ['search', 'media', 'analysis', 'code', 'productivity', 'utility'];
        list.innerHTML = order.filter(function (category) { return groups[category]; }).map(function (category) {
            return '<div class="tool-group"><span class="palette-label">' + esc(CATEGORY_LABELS[category] || category) + '</span>' +
                groups[category].map(function (tool) {
                    var unavailable = tool.available === false;
                    var studio = tool.key === 'code_interpreter' || tool.key === 'data_analysis';
                    return '<button class="tool-menu-item' + (unavailable ? ' is-unavailable' : '') + '" type="button" role="menuitem"' +
                        ' data-tool-key="' + esc(tool.key) + '"' + (unavailable ? ' aria-disabled="true"' : '') + '>' +
                        '<span class="tool-menu-name">' + esc(tool.name) + (studio ? ' · studio' : '') + '</span>' +
                        '<span class="tool-menu-desc">' + esc(tool.hint || (tool.mode === 'client' ? 'Runs in its own panel' : 'Runs locally')) + '</span>' +
                        '<span class="tool-availability' + (unavailable ? ' off' : '') + '" title="' +
                            esc(unavailable ? (tool.reason || 'unavailable') : 'available') + '"></span>' +
                        '</button>';
                }).join('') +
                '</div>';
        }).join('') || '<p class="project-muted">No tool matches that search.</p>';
    }

    function toggleMenu(force) {
        var menu = get('toolsMenu');
        var button = get('btnTools');
        if (!menu) return;
        var open = typeof force === 'boolean' ? force : menu.hidden;
        menu.hidden = !open;
        if (button) button.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) loadHistory();
    }

    function renderChips() {
        var chips = get('toolActiveChips');
        if (!chips) return;
        if (state.selected.length === 0) {
            chips.hidden = true;
            chips.innerHTML = '';
            return;
        }
        chips.hidden = false;
        chips.innerHTML = state.selected.map(function (key) {
            var tool = state.tools.filter(function (entry) { return entry.key === key; })[0];
            return '<button class="tool-chip" type="button" data-tool-chip="' + esc(key) + '" aria-label="Remove ' + esc(key) + '">' +
                esc(tool ? tool.name : key) + ' ×</button>';
        }).join('');
    }

    function selectTool(key) {
        if (state.selected.indexOf(key) === -1) state.selected.push(key);
        renderChips();
    }

    function promptForInput(key) {
        var labels = {
            calculator: 'Expression (for example 12 * (3 + 4))',
            summarizer: 'Text to summarise',
            file_analysis: 'Text to analyse',
            translator: 'Text to translate',
            mermaid: 'Title, then steps on separate lines',
            diagram: 'Title, then steps on separate lines',
            presentation: 'Title, then slides on separate lines',
            document: 'Title, then paragraphs',
            spreadsheet: 'CSV rows (first line is the header)',
            data_analysis: 'CSV rows (first line is the header)',
            url_reader: 'Page URL (https://…)',
            web_search: 'Search query',
            image_generation: 'Image prompt',
            code_interpreter: 'Python code'
        };
        if (!global.prompt) return null;
        return global.prompt(labels[key] || 'Input for ' + key, '');
    }

    function payloadFor(key, raw) {
        switch (key) {
            case 'calculator':
                return { expression: raw };
            case 'translator':
                return { text: raw, targetLanguage: /\b(indonesian|indonesia)\b/i.test(raw) ? 'id' : 'en' };
            case 'mermaid':
            case 'diagram':
                return { title: raw.split('\n')[0] || 'Diagram', steps: raw.split('\n').slice(1).filter(Boolean) };
            case 'presentation':
                return { title: raw.split('\n')[0] || 'Presentation', slides: raw.split('\n').slice(1).filter(Boolean).map(function (line, index) {
                    return { title: line, bullets: [] };
                }) };
            case 'document':
                return { title: raw.split('\n')[0] || 'Document', text: raw };
            case 'spreadsheet':
            case 'data_analysis':
                return { title: raw.split('\n')[0] || 'Spreadsheet', csv: raw };
            case 'url_reader':
                return { url: raw.trim() };
            case 'web_search':
                return { query: raw.trim() };
            case 'image_generation':
                return { prompt: raw };
            case 'code_interpreter':
                return { code: raw };
            default:
                return { text: raw };
        }
    }

    async function runTool(key, input) {
        var tool = state.tools.filter(function (entry) { return entry.key === key; })[0];
        var card = get('toolRunCard');
        if (!card) return;
        card.hidden = false;
        state.lastRun = { key: key, input: input };
        if (get('toolRunTitle')) get('toolRunTitle').textContent = tool ? tool.name : key;
        if (get('toolRunStatus')) {
            get('toolRunStatus').textContent = 'running';
            get('toolRunStatus').setAttribute('data-status', 'running');
        }
        if (get('toolRunProgress')) get('toolRunProgress').textContent = 'Running ' + (tool ? tool.name : key) + '…';
        if (get('toolRunInput')) get('toolRunInput').textContent = JSON.stringify(input, null, 2);
        if (get('toolRunOutput')) get('toolRunOutput').textContent = '';
        if (get('toolRunArtifacts')) get('toolRunArtifacts').innerHTML = '';
        if (get('toolRunRetry')) get('toolRunRetry').hidden = true;
        if (get('toolRunCancel')) get('toolRunCancel').hidden = false;

        state.activeController = new AbortController();
        var started = Date.now();
        try {
            var body = await jsonRequest('/tools/' + encodeURIComponent(key) + '/execute', 'POST', { input: input }, state.activeController.signal);
            if (get('toolRunStatus')) get('toolRunStatus').textContent = body.ok ? 'completed' : 'failed';
            if (get('toolRunProgress')) {
                get('toolRunProgress').textContent = (body.ok ? 'Completed' : 'Failed') +
                    ' in ' + Number(body.durationMs || Date.now() - started) + ' ms' +
                    (body.invocationId ? ' · saved to history' : '');
            }
            if (get('toolRunOutput')) get('toolRunOutput').textContent = JSON.stringify(body.result || body.error || {}, null, 2);
            if (body.artifact && body.artifact.base64) {
                var link = document.createElement('button');
                link.type = 'button';
                link.className = 'btn-link';
                link.textContent = 'Download ' + body.artifact.filename;
                link.addEventListener('click', function () {
                    download(body.artifact.filename, body.artifact.mimeType, body.artifact.base64);
                });
                if (get('toolRunArtifacts')) get('toolRunArtifacts').appendChild(link);
            }
            if (get('toolRunRetry')) get('toolRunRetry').hidden = body.ok === true;
            loadHistory();
        } catch (error) {
            var aborted = error && error.name === 'AbortError';
            if (get('toolRunStatus')) get('toolRunStatus').textContent = aborted ? 'cancelled' : 'failed';
            if (get('toolRunProgress')) get('toolRunProgress').textContent = aborted ? 'Cancelled by you.' : error.message;
            if (get('toolRunRetry')) get('toolRunRetry').hidden = false;
        } finally {
            state.activeController = null;
        }
    }

    async function loadHistory() {
        var list = get('toolHistory');
        if (!list) return;
        try {
            var res = await fetch('/api/tools/history', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
            if (!res.ok) throw new Error('history unavailable');
            var body = await res.json();
            var invocations = (body.invocations || []).slice(0, 6);
            list.innerHTML = invocations.length === 0
                ? '<li class="project-muted">No tool runs yet.</li>'
                : invocations.map(function (invocation) {
                    return '<li><button class="btn-link" type="button" data-tool-history="' + esc(invocation.id) + '">' +
                        esc(invocation.tool_key) + ' · ' + esc(invocation.status) + ' · ' + esc(String(invocation.created_at).slice(0, 16)) +
                        '</button></li>';
                }).join('');
            state.history = invocations;
        } catch (e) {
            list.innerHTML = '<li class="project-muted">History needs an account.</li>';
        }
    }

    function showHistoryInvocation(id) {
        var invocation = (state.history || []).filter(function (entry) { return entry.id === id; })[0];
        var card = get('toolRunCard');
        if (!invocation || !card) return;
        card.hidden = false;
        if (get('toolRunTitle')) get('toolRunTitle').textContent = invocation.tool_key;
        if (get('toolRunStatus')) get('toolRunStatus').textContent = invocation.status;
        if (get('toolRunProgress')) get('toolRunProgress').textContent = 'From execution history';
        if (get('toolRunInput')) get('toolRunInput').textContent = JSON.stringify(invocation.input, null, 2);
        if (get('toolRunOutput')) get('toolRunOutput').textContent = JSON.stringify(invocation.output, null, 2);
        if (get('toolRunRetry')) get('toolRunRetry').hidden = false;
        state.lastRun = { key: invocation.tool_key, input: invocation.input, historyId: id };
    }

    function onToolClick(key) {
        var tool = state.tools.filter(function (entry) { return entry.key === key; })[0];
        if (!tool) return;
        if (tool.available === false) {
            toggleMenu(false);
            showClientNotice(tool.name + ' is unavailable: ' + (tool.reason || 'disabled'));
            return;
        }
        selectTool(key);
        toggleMenu(false);

        if (key === 'code_interpreter') {
            openSandbox();
            return;
        }
        if (key === 'data_analysis') {
            openDataStudio();
            return;
        }
        if (tool.mode === 'client') {
            if (key === 'canvas' && global.ChatBotCanvas && typeof global.ChatBotCanvas.open === 'function') {
                global.ChatBotCanvas.open();
                return;
            }
            showClientNotice(tool.name + ' runs in its own panel (' + (tool.endpoint || 'chat') + ').');
            return;
        }

        var raw = promptForInput(key);
        if (raw === null) return;
        runTool(key, payloadFor(key, raw));
    }

    function showClientNotice(message) {
        var card = get('toolRunCard');
        if (!card) return;
        card.hidden = false;
        if (get('toolRunTitle')) get('toolRunTitle').textContent = 'Tool';
        if (get('toolRunStatus')) get('toolRunStatus').textContent = 'client';
        if (get('toolRunProgress')) get('toolRunProgress').textContent = message;
        if (get('toolRunInput')) get('toolRunInput').textContent = '';
        if (get('toolRunOutput')) get('toolRunOutput').textContent = '';
        if (get('toolRunRetry')) get('toolRunRetry').hidden = true;
    }

    // -----------------------------------------------------------------------
    // Agent runner
    // -----------------------------------------------------------------------

    function agentEvent(name, payload) {
        var panel = get('agentPanel');
        if (!panel) return;
        if (name === 'plan') {
            state.agent.runId = payload.runId;
            state.agent.steps = payload.steps || [];
            if (get('agentStatus')) get('agentStatus').textContent = 'running';
            renderAgentPlan();
            return;
        }
        if (name === 'step_started' || name === 'step_completed' || name === 'error') {
            var step = payload.step;
            if (step) {
                var existing = state.agent.steps.filter(function (entry) { return entry.toolKey === step.tool_key; })[0];
                if (existing) existing.status = step.status;
                else state.agent.steps.push({ toolKey: step.tool_key, title: step.title, status: step.status, requiresApproval: false });
            }
            if (name === 'error' && get('agentStatus')) get('agentStatus').textContent = 'recovering';
            renderAgentPlan();
            return;
        }
        if (name === 'approval_required') {
            state.agent.runId = payload.runId;
            state.agent.stepId = payload.step ? payload.step.id : null;
            if (get('agentStatus')) get('agentStatus').textContent = 'awaiting approval';
            if (get('agentApproval')) get('agentApproval').hidden = false;
            if (get('agentApprovalText')) {
                get('agentApprovalText').textContent = (payload.reason || 'This step needs your approval.') +
                    (payload.step ? ' (' + payload.step.title + ')' : '');
            }
            if (payload.step) {
                var pending = state.agent.steps.filter(function (entry) { return entry.toolKey === payload.step.tool_key; })[0];
                if (pending) pending.status = 'awaiting_approval';
            }
            renderAgentPlan();
            return;
        }
        if (name === 'done') {
            if (get('agentStatus')) get('agentStatus').textContent = payload.status || 'completed';
            if (get('agentApproval')) get('agentApproval').hidden = true;
            renderAgentPlan();
            renderAgentLog(payload.steps || []);
            return;
        }
        if (name === 'cancelled') {
            if (get('agentStatus')) get('agentStatus').textContent = 'cancelled';
            if (get('agentApproval')) get('agentApproval').hidden = true;
        }
    }

    function renderAgentPlan() {
        var list = get('agentPlan');
        if (!list) return;
        list.innerHTML = state.agent.steps.map(function (step, index) {
            var status = step.status || 'pending';
            return '<li class="agent-step" data-status="' + esc(status) + '">' +
                '<span class="agent-step-index">' + (index + 1) + '</span>' +
                '<span class="agent-step-title">' + esc(step.title || step.toolKey) + '</span>' +
                '<span class="agent-step-status">' + esc(status) + '</span>' +
                '</li>';
        }).join('');
    }

    function renderAgentLog(steps) {
        var body = get('agentLogBody');
        var log = get('agentLog');
        if (!body || !log) return;
        body.textContent = (steps || []).map(function (step) {
            return '[' + (step.position != null ? step.position : '') + '] ' + step.kind + ' ' + step.title +
                ' — ' + step.status + (step.error ? ' — ' + step.error : '');
        }).join('\n');
        log.hidden = false;
    }

    function parseSseBlock(block) {
        var name = null;
        var data = [];
        block.split(/\r?\n/).forEach(function (line) {
            if (line.indexOf('event:') === 0) name = line.slice(6).trim();
            else if (line.indexOf('data:') === 0) data.push(line.slice(5).replace(/^ /, ''));
        });
        if (name === null && data.length === 0) return null;
        var text = data.join('\n');
        var payload = {};
        try { payload = text ? JSON.parse(text) : {}; } catch (e) { payload = { text: text }; }
        return { name: name, payload: payload };
    }

    async function readAgentStream(res) {
        if (!res.body || typeof res.body.getReader !== 'function') {
            var text = await res.text();
            text.split(/\r?\n\r?\n/).forEach(function (block) {
                var parsed = parseSseBlock(block);
                if (parsed) agentEvent(parsed.name, parsed.payload);
            });
            return;
        }
        var reader = res.body.getReader();
        state.agent.reader = reader;
        var decoder = new TextDecoder();
        var buffer = '';
        for (;;) {
            var chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            var parts = buffer.split(/\r?\n\r?\n/);
            buffer = parts.pop() || '';
            parts.forEach(function (block) {
                var parsed = parseSseBlock(block);
                if (parsed) agentEvent(parsed.name, parsed.payload);
            });
        }
    }

    async function runAgent(goal, options) {
        options = options || {};
        var panel = get('agentPanel');
        if (panel) panel.hidden = false;
        state.agent.steps = [];
        state.agent.stepId = null;
        if (get('agentTitle')) get('agentTitle').textContent = 'Agent: ' + goal.slice(0, 60);
        if (get('agentStatus')) get('agentStatus').textContent = 'planning';
        if (get('agentApproval')) get('agentApproval').hidden = true;
        if (get('agentLog')) get('agentLog').hidden = true;
        renderAgentPlan();

        try {
            var res = await fetch('/api/agents/run', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
                body: JSON.stringify({
                    goal: goal,
                    assistantId: options.assistantId,
                    conversationId: options.conversationId,
                    tools: options.tools || [],
                    maxSteps: options.maxSteps
                })
            });
            if (!res.ok) throw await readError(res);
            await readAgentStream(res);
        } catch (error) {
            if (get('agentStatus')) get('agentStatus').textContent = 'failed';
            showClientNotice('Agent run failed: ' + error.message);
        }
    }

    async function approveAgent(decision) {
        if (!state.agent.runId) return;
        if (get('agentStatus')) get('agentStatus').textContent = decision === 'approve' ? 'resuming' : 'rejecting';
        try {
            var body = await jsonRequest('/api/agents/runs/' + encodeURIComponent(state.agent.runId) + '/approve', 'POST', {
                decision: decision,
                stepId: state.agent.stepId
            });
            if (get('agentApproval')) get('agentApproval').hidden = true;
            if (get('agentStatus')) get('agentStatus').textContent = body.run ? body.run.status : 'completed';
            state.agent.steps = (body.steps || []).map(function (step) {
                return { toolKey: step.tool_key, title: step.title, status: step.status };
            });
            renderAgentPlan();
            renderAgentLog(body.steps || []);
            var approval = (body.events || []).filter(function (entry) { return entry.event === 'approval_required'; })[0];
            if (approval) agentEvent('approval_required', approval.data);
        } catch (error) {
            if (get('agentStatus')) get('agentStatus').textContent = 'failed';
            showClientNotice(error.message);
        }
    }

    async function cancelAgent() {
        if (!state.agent.runId) return;
        try { await jsonRequest('/api/agents/runs/' + encodeURIComponent(state.agent.runId) + '/cancel', 'POST', {}); } catch (e) { /* already ended */ }
        if (state.agent.reader) {
            try { await state.agent.reader.cancel(); } catch (e) { /* already closed */ }
        }
        if (get('agentStatus')) get('agentStatus').textContent = 'cancelled';
        if (get('agentApproval')) get('agentApproval').hidden = true;
    }

    async function showAgentLogs() {
        var panel = get('agentPanel');
        if (panel) panel.hidden = false;
        if (get('agentStatus')) get('agentStatus').textContent = 'logs';
        try {
            var res = await fetch('/api/agents/runs', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
            if (!res.ok) throw new Error('Sign in to see agent logs.');
            var body = await res.json();
            var latest = (body.runs || [])[0];
            if (!latest) {
                if (get('agentLogBody')) get('agentLogBody').textContent = 'No agent runs yet.';
                if (get('agentLog')) get('agentLog').hidden = false;
                return;
            }
            state.agent.runId = latest.id;
            if (get('agentTitle')) get('agentTitle').textContent = 'Agent: ' + latest.goal.slice(0, 60);
            if (get('agentStatus')) get('agentStatus').textContent = latest.status;
            var detail = await fetch('/api/agents/runs/' + encodeURIComponent(latest.id), { credentials: 'same-origin', headers: { Accept: 'application/json' } });
            var run = await detail.json();
            renderAgentLog(run.steps || []);
            state.agent.steps = (run.steps || []).filter(function (step) { return step.kind === 'tool'; }).map(function (step) {
                return { toolKey: step.tool_key, title: step.title, status: step.status };
            });
            renderAgentPlan();
        } catch (error) {
            if (get('agentLogBody')) get('agentLogBody').textContent = error.message;
            if (get('agentLog')) get('agentLog').hidden = false;
        }
    }

    // -----------------------------------------------------------------------
    // Code interpreter studio
    // -----------------------------------------------------------------------

    function openSandbox() {
        var dialog = get('sandboxStudio');
        if (!dialog) return;
        dialog.hidden = false;
        var title = get('sandboxStudioTitle');
        if (title) title.textContent = 'Code Interpreter';
        loadSandboxRuns();
        var code = get('sandboxCode');
        if (code) code.focus();
    }

    function closeSandbox() {
        var dialog = get('sandboxStudio');
        if (dialog) dialog.hidden = true;
    }

    function renderSandboxArtifacts(runId, artifacts) {
        var container = get('sandboxArtifacts');
        if (!container) return;
        if (!artifacts || artifacts.length === 0) {
            container.innerHTML = '<p class="project-muted">This run produced no files.</p>';
            return;
        }
        container.innerHTML = artifacts.map(function (artifact) {
            return '<a class="btn-link" download href="/api/sandbox/runs/' + encodeURIComponent(runId) +
                '/artifacts/' + encodeURIComponent(artifact.id) + '">' + esc(artifact.filename) +
                ' <small>' + esc(artifact.mime_type) + '</small></a>';
        }).join('') +
            '<a class="btn" download href="/api/sandbox/runs/' + encodeURIComponent(runId) + '/artifacts.zip">Download ZIP</a>';
    }

    async function runSandbox() {
        var code = get('sandboxCode') ? get('sandboxCode').value : '';
        if (code.trim() === '') {
            note('sandboxNote', 'Write some Python first.', 'error');
            return;
        }
        note('sandboxNote', 'Running in the isolated sandbox…', '');
        if (get('sandboxStdout')) get('sandboxStdout').textContent = '';
        if (get('sandboxStderr')) get('sandboxStderr').textContent = '';
        if (get('sandboxArtifacts')) get('sandboxArtifacts').innerHTML = '';

        try {
            var timeout = get('sandboxTimeout') ? Number(get('sandboxTimeout').value) : 5000;
            var body = await jsonRequest('/sandbox/runs', 'POST', {
                code: code,
                timeoutMs: Number.isFinite(timeout) ? timeout : 5000
            });
            if (get('sandboxStdout')) get('sandboxStdout').textContent = body.run.stdout || '(empty)';
            if (get('sandboxStderr')) get('sandboxStderr').textContent = body.run.stderr || '(empty)';
            note('sandboxNote', body.run.status + ' · ' + body.run.duration_ms + ' ms' +
                (body.run.error ? ' · ' + body.run.error : ''), body.run.status === 'completed' ? 'ok' : 'error');
            renderSandboxArtifacts(body.run.id, body.artifacts);
            loadSandboxRuns();
        } catch (error) {
            note('sandboxNote', error.message, 'error');
        }
    }

    async function loadSandboxRuns() {
        var list = get('sandboxRuns');
        if (!list) return;
        try {
            var res = await fetch('/api/sandbox/runs', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
            if (!res.ok) throw new Error('Sign in to keep a run history.');
            var body = await res.json();
            list.innerHTML = (body.runs || []).length === 0
                ? '<li class="project-muted">No runs yet.</li>'
                : body.runs.map(function (run) {
                    return '<li class="project-row"><button class="btn-link" type="button" data-sandbox-run="' + esc(run.id) + '">' +
                        esc(run.status) + ' · ' + esc(run.duration_ms + ' ms') + ' · ' + esc(String(run.created_at).slice(0, 16)) +
                        '</button></li>';
                }).join('');
        } catch (error) {
            list.innerHTML = '<li class="project-muted">' + esc(error.message) + '</li>';
        }
    }

    async function openSandboxRun(id) {
        try {
            var res = await fetch('/api/sandbox/runs/' + encodeURIComponent(id), { credentials: 'same-origin', headers: { Accept: 'application/json' } });
            if (!res.ok) throw await readError(res);
            var body = await res.json();
            if (get('sandboxCode')) get('sandboxCode').value = body.run.code || '';
            if (get('sandboxStdout')) get('sandboxStdout').textContent = body.run.stdout || '(empty)';
            if (get('sandboxStderr')) get('sandboxStderr').textContent = body.run.stderr || '(empty)';
            note('sandboxNote', body.run.status + ' · ' + body.run.duration_ms + ' ms', 'ok');
            renderSandboxArtifacts(body.run.id, body.artifacts);
        } catch (error) {
            note('sandboxNote', error.message, 'error');
        }
    }

    // -----------------------------------------------------------------------
    // Data analysis studio
    // -----------------------------------------------------------------------

    function openDataStudio() {
        var dialog = get('dataStudio');
        if (!dialog) return;
        dialog.hidden = false;
        var title = get('dataStudioTitle');
        if (title) title.textContent = 'Data Analysis';
        var fileInput = get('dataFile');
        if (fileInput) fileInput.setAttribute('accept', '.csv,.xlsx');
    }

    function closeDataStudio() {
        var dialog = get('dataStudio');
        if (dialog) dialog.hidden = true;
    }

    function readFileBase64(file) {
        return new Promise(function (resolve, reject) {
            var reader = new FileReader();
            reader.onload = function () {
                var result = String(reader.result || '');
                resolve(result.slice(result.indexOf(',') + 1));
            };
            reader.onerror = function () { reject(new Error('The file could not be read.')); };
            reader.readAsDataURL(file);
        });
    }

    function profileTable(profile) {
        if (!profile || !profile.profile) return '<p class="project-muted">No columns detected.</p>';
        var rows = profile.profile.map(function (column) {
            return '<tr><td>' + esc(column.name) + '</td><td>' + esc(column.type) + '</td><td>' + column.count +
                '</td><td>' + column.missing + '</td><td>' + column.unique + '</td>' +
                '<td>' + (column.mean != null ? Number(column.mean).toFixed(2) : '—') + '</td>' +
                '<td>' + (column.median != null ? Number(column.median).toFixed(2) : '—') + '</td>' +
                '<td>' + (column.std != null ? Number(column.std).toFixed(2) : '—') + '</td>' +
                '<td>' + (column.min != null ? column.min : '—') + '</td>' +
                '<td>' + (column.max != null ? column.max : '—') + '</td></tr>';
        }).join('');
        return '<table class="data-table"><thead><tr><th>Column</th><th>Type</th><th>Count</th><th>Missing</th><th>Unique</th>' +
            '<th>Mean</th><th>Median</th><th>Std</th><th>Min</th><th>Max</th></tr></thead><tbody>' + rows + '</tbody></table>';
    }

    /** Imports server-produced SVG without letting a label inject markup. */
    function safeSvg(svgText) {
        try {
            var parsed = new DOMParser().parseFromString(svgText, 'image/svg+xml');
            var root = parsed.documentElement;
            var dangerous = root.querySelectorAll('script, foreignObject');
            for (var i = 0; i < dangerous.length; i += 1) dangerous[i].remove();
            var all = root.querySelectorAll('*');
            for (var j = 0; j < all.length; j += 1) {
                var attributes = Array.prototype.slice.call(all[j].attributes);
                attributes.forEach(function (attribute) {
                    if (/^on/i.test(attribute.name)) all[j].removeAttribute(attribute.name);
                });
            }
            return document.importNode(root, true);
        } catch (e) {
            return document.createTextNode('Chart could not be rendered.');
        }
    }

    function renderDataCharts(charts) {
        var container = get('dataCharts');
        if (!container) return;
        container.innerHTML = '';
        (charts || []).forEach(function (chart) {
            var wrapper = document.createElement('div');
            wrapper.className = 'data-chart';
            var head = document.createElement('div');
            head.className = 'data-chart-head';
            var label = document.createElement('strong');
            label.textContent = chart.config.type;
            head.appendChild(label);

            var pngButton = document.createElement('button');
            pngButton.type = 'button';
            pngButton.className = 'btn-link';
            pngButton.textContent = 'PNG';
            pngButton.addEventListener('click', function () { downloadChart(chart.config); });
            head.appendChild(pngButton);

            var csvButton = document.createElement('button');
            csvButton.type = 'button';
            csvButton.className = 'btn-link';
            csvButton.textContent = 'Chart data';
            csvButton.addEventListener('click', function () {
                var rows = [['label'].concat(chart.config.series.map(function (series) { return series.label; }))];
                chart.config.labels.forEach(function (text, index) {
                    rows.push([text].concat(chart.config.series.map(function (series) { return series.values[index] == null ? '' : series.values[index]; })));
                });
                download('chart-data.csv', 'text/csv', btoa(unescape(encodeURIComponent(rows.map(function (row) {
                    return row.map(function (cell) { return '"' + String(cell).replace(/"/g, '""') + '"'; }).join(',');
                }).join('\r\n')))));
            });
            head.appendChild(csvButton);
            wrapper.appendChild(head);

            var mount = document.createElement('div');
            mount.className = 'data-chart-svg';
            mount.appendChild(safeSvg(chart.svg));
            wrapper.appendChild(mount);
            container.appendChild(wrapper);
        });
    }

    async function downloadChart(config) {
        try {
            var body = await jsonRequest('/data-analysis/chart', 'POST', config);
            download(config.type + '-chart.png', body.pngMimeType || 'image/png', body.png);
        } catch (error) {
            note('dataNote', error.message, 'error');
        }
    }

    function renderDataSummary(body) {
        if (get('dataProfile')) get('dataProfile').innerHTML = profileTable(body.profile);
        var parts = [body.profile.rows + ' rows × ' + body.profile.columns + ' columns'];
        if (body.trend) {
            parts.push('trend ' + body.trend.direction + ' (' + Number(body.trend.changePercent).toFixed(1) + '%)');
            if (body.trend.forecast && body.trend.forecast.length > 0) {
                parts.push('forecast ' + body.trend.forecast.map(function (point) { return Number(point.value).toFixed(1); }).join(', '));
            }
        }
        if (body.comparison) parts.push('leader ' + body.comparison.leader);
        note('dataNote', parts.join(' · '), 'ok');
        renderDataCharts(body.charts);
    }

    async function analyseData() {
        note('dataNote', 'Analysing…', '');
        try {
            var payload = {
                title: 'Data analysis',
                charts: [get('dataChartType') ? get('dataChartType').value : 'bar']
            };
            if (state.data.fileBase64) {
                payload.file = state.data.fileBase64;
                payload.filename = state.data.filename;
            } else {
                payload.csv = get('dataCsv') ? get('dataCsv').value : '';
            }
            var body = await jsonRequest('/data-analysis/analyze', 'POST', payload);
            state.data.last = payload;
            renderDataSummary(body);
        } catch (error) {
            note('dataNote', error.message, 'error');
        }
    }

    async function exportData(format) {
        try {
            var payload = Object.assign({ format: format }, state.data.last || {
                csv: get('dataCsv') ? get('dataCsv').value : ''
            });
            var res = await fetch('/api/data-analysis/export', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (!res.ok) throw await readError(res);
            var blob = await res.blob();
            var url = URL.createObjectURL(blob);
            var link = document.createElement('a');
            link.href = url;
            link.download = 'dataset.' + format;
            document.body.appendChild(link);
            link.click();
            link.remove();
            setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
            note('dataNote', 'Exported ' + format.toUpperCase() + '.', 'ok');
        } catch (error) {
            note('dataNote', error.message, 'error');
        }
    }

    // -----------------------------------------------------------------------
    // Wiring
    // -----------------------------------------------------------------------

    function on(id, event, action) {
        var el = get(id);
        if (el) el.addEventListener(event, action);
    }

    function install() {
        on('btnTools', 'click', function (event) {
            event.stopPropagation();
            toggleMenu();
        });
        on('toolSearch', 'input', function () {
            state.filter = get('toolSearch').value;
            renderMenu();
        });
        on('toolRunClose', 'click', function () {
            var card = get('toolRunCard');
            if (card) card.hidden = true;
        });
        on('toolRunCancel', 'click', function () {
            if (state.activeController) state.activeController.abort();
        });
        on('toolRunRetry', 'click', function () {
            if (!state.lastRun) return;
            if (state.lastRun.historyId) {
                jsonRequest('/tools/history/' + encodeURIComponent(state.lastRun.historyId) + '/retry', 'POST', {})
                    .then(function (body) {
                        if (get('toolRunStatus')) get('toolRunStatus').textContent = body.ok ? 'completed' : 'failed';
                        if (get('toolRunOutput')) get('toolRunOutput').textContent = JSON.stringify(body.result || body.error || {}, null, 2);
                    })
                    .catch(function (error) { note('toolRunProgress', error.message, 'error'); });
                return;
            }
            runTool(state.lastRun.key, state.lastRun.input);
        });

        var menu = get('toolsMenu');
        if (menu) {
            menu.addEventListener('click', function (event) {
                var item = event.target.closest('[data-tool-key]');
                if (item) {
                    event.stopPropagation();
                    onToolClick(item.getAttribute('data-tool-key'));
                    return;
                }
                var history = event.target.closest('[data-tool-history]');
                if (history) showHistoryInvocation(history.getAttribute('data-tool-history'));
            });
        }

        var chips = get('toolActiveChips');
        if (chips) {
            chips.addEventListener('click', function (event) {
                var chip = event.target.closest('[data-tool-chip]');
                if (!chip) return;
                var key = chip.getAttribute('data-tool-chip');
                state.selected = state.selected.filter(function (entry) { return entry !== key; });
                renderChips();
            });
        }

        on('agentApprove', 'click', function () { approveAgent('approve'); });
        on('agentReject', 'click', function () { approveAgent('reject'); });
        on('agentStop', 'click', cancelAgent);
        on('agentClose', 'click', function () {
            var panel = get('agentPanel');
            if (panel) panel.hidden = true;
        });
        on('agentLogsToggle', 'click', function () {
            var log = get('agentLog');
            if (!log) return;
            if (!log.hidden) {
                log.hidden = true;
                return;
            }
            if (state.agent.runId) {
                fetch('/api/agents/runs/' + encodeURIComponent(state.agent.runId), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
                    .then(function (res) { return res.ok ? res.json() : Promise.reject(new Error('Log unavailable')); })
                    .then(function (body) { renderAgentLog(body.steps || []); })
                    .catch(function (error) { showClientNotice(error.message); });
            } else {
                showAgentLogs();
            }
        });

        on('sandboxClose', 'click', closeSandbox);
        on('sandboxRun', 'click', runSandbox);
        on('sandboxClear', 'click', function () {
            if (get('sandboxStdout')) get('sandboxStdout').textContent = '';
            if (get('sandboxStderr')) get('sandboxStderr').textContent = '';
            if (get('sandboxArtifacts')) get('sandboxArtifacts').innerHTML = '';
            note('sandboxNote', '', '');
        });
        var runs = get('sandboxRuns');
        if (runs) {
            runs.addEventListener('click', function (event) {
                var button = event.target.closest('[data-sandbox-run]');
                if (button) openSandboxRun(button.getAttribute('data-sandbox-run'));
            });
        }

        on('dataStudioClose', 'click', closeDataStudio);
        on('dataAnalyze', 'click', analyseData);
        on('dataExportCsv', 'click', function () { exportData('csv'); });
        on('dataExportXlsx', 'click', function () { exportData('xlsx'); });
        on('dataExportJson', 'click', function () { exportData('json'); });
        var file = get('dataFile');
        if (file) {
            file.addEventListener('change', function () {
                var selected = file.files && file.files[0];
                if (!selected) {
                    state.data.fileBase64 = '';
                    state.data.filename = '';
                    return;
                }
                readFileBase64(selected).then(function (base64) {
                    state.data.fileBase64 = base64;
                    state.data.filename = selected.name;
                    note('dataNote', 'Loaded ' + selected.name + '.', 'ok');
                }).catch(function (error) {
                    note('dataNote', error.message, 'error');
                });
            });
        }
        var csv = get('dataCsv');
        if (csv) {
            csv.addEventListener('input', function () {
                if (csv.value.trim() !== '') {
                    state.data.fileBase64 = '';
                    state.data.filename = '';
                }
            });
        }

        document.addEventListener('click', function (event) {
            var wrap = event.target.closest ? event.target.closest('.tool-palette-wrap') : null;
            if (!wrap) toggleMenu(false);
        });

        document.addEventListener('keydown', function (event) {
            if (event.key === 'Escape') {
                toggleMenu(false);
                closeSandbox();
                closeDataStudio();
            }
        });

        loadTools();
        renderChips();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', install);
    } else {
        install();
    }

    global.ChatBotTools = {
        runAgent: runAgent,
        openSandbox: openSandbox,
        openDataStudio: openDataStudio,
        showAgentLogs: showAgentLogs,
        tools: function () { return state.tools.slice(); }
    };
})(window);
