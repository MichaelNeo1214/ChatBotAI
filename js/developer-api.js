/**
 * Developer portal (Section 25).
 *
 * Seven tabs: overview, API keys, request logs, custom tools, webhooks, the
 * interactive playground, and docs/SDK snippets. Plaintext keys and webhook
 * signing secrets are shown once, immediately after creation, and never again.
 */
(function (global) {
    'use strict';

    if (typeof document === 'undefined') return;

    var state = { tab: 'overview', models: [] };

    function $(id) {
        return document.getElementById(id);
    }

    function esc(value) {
        return String(value === undefined || value === null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function toast(message, type) {
        if (global.ChatBotUI && global.ChatBotUI.toast) {
            global.ChatBotUI.toast(message, { type: type || 'info' });
        }
    }

    function fail(error) {
        toast(error && error.message ? error.message : 'Something went wrong.', 'error');
    }

    async function api(path, options) {
        var init = Object.assign({ credentials: 'same-origin' }, options || {});
        init.headers = Object.assign({}, init.headers || {});
        if (init.body && typeof init.body !== 'string') {
            init.headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(init.body);
        }
        var response = await fetch('/api' + path, init);
        var text = await response.text();
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (!response.ok) {
            var detail = data && data.error ? data.error : null;
            var error = new Error((detail && detail.message) || ('Request failed (' + response.status + ')'));
            error.status = response.status;
            error.code = detail && detail.code;
            throw error;
        }
        return data;
    }

    function num(value) {
        return Number(value || 0).toLocaleString();
    }

    function when(value) {
        if (!value) return '—';
        var date = new Date(String(value).replace(' ', 'T') + (String(value).indexOf('Z') === -1 ? 'Z' : ''));
        if (isNaN(date.getTime())) return String(value);
        return date.toLocaleString();
    }

    function card(label, value, note) {
        return '<div class="admin-stat"><span class="admin-stat-label">' + esc(label) + '</span>' +
            '<strong class="admin-stat-value">' + esc(value) + '</strong>' +
            (note ? '<span class="admin-stat-note">' + esc(note) + '</span>' : '') + '</div>';
    }

    function empty(message) {
        return '<p class="admin-empty">' + esc(message) + '</p>';
    }

    // -----------------------------------------------------------------------
    // Drawer and tabs
    // -----------------------------------------------------------------------

    function selectTab(name) {
        state.tab = name;
        var buttons = document.querySelectorAll('[data-dev-tab]');
        for (var i = 0; i < buttons.length; i += 1) {
            var active = buttons[i].getAttribute('data-dev-tab') === name;
            buttons[i].classList.toggle('active', active);
            buttons[i].setAttribute('aria-selected', active ? 'true' : 'false');
        }
        var panels = document.querySelectorAll('[data-dev-panel]');
        for (var j = 0; j < panels.length; j += 1) {
            panels[j].classList.toggle('active', panels[j].getAttribute('data-dev-panel') === name);
        }
        loadTab(name);
    }

    function loadTab(name) {
        var loaders = {
            overview: loadOverview,
            keys: loadKeys,
            logs: loadLogs,
            tools: loadTools,
            webhooks: loadWebhooks,
            playground: loadPlayground,
            docs: loadDocs
        };
        var loader = loaders[name];
        if (!loader) return;
        Promise.resolve().then(loader).catch(fail);
    }

    function openPortal() {
        var drawer = $('developerDrawer');
        if (!drawer) return;
        drawer.hidden = false;
        selectTab(state.tab || 'overview');
    }

    function closePortal() {
        var drawer = $('developerDrawer');
        if (drawer) drawer.hidden = true;
    }

    // -----------------------------------------------------------------------
    // Overview
    // -----------------------------------------------------------------------

    async function loadOverview() {
        var data = await api('/developer/');
        var developer = data.developer || {};
        var usage = developer.usage || {};
        var stats = $('devStats');
        if (stats) {
            stats.innerHTML =
                card('Requests', num(usage.requests)) +
                card('Errors', num(usage.errors)) +
                card('Avg latency', num(usage.avg_latency_ms) + ' ms') +
                card('Active keys', num(usage.active_keys), num(usage.total_keys) + ' total') +
                card('Tools', num(developer.tools)) +
                card('Webhooks', num(developer.webhooks));
        }
        var plan = $('devPlan');
        if (plan) {
            var quota = usage.quota || {};
            plan.textContent = num(quota.requests_per_minute || 60) + '/min · ' +
                num(quota.daily_requests || 10000) + '/day';
        }
        var host = $('devUsage');
        if (host) {
            host.innerHTML =
                '<div class="admin-row"><div class="admin-row-main"><strong>Rate limit</strong>' +
                '<span>' + num(usage.quota ? usage.quota.requests_per_minute : 60) +
                ' requests per minute per key, enforced with X-RateLimit headers.</span></div></div>' +
                '<div class="admin-row"><div class="admin-row-main"><strong>Authentication</strong>' +
                '<span>Authorization: Bearer cb_live_… — keys are stored as SHA-256 hashes only.</span></div></div>' +
                '<div class="admin-row"><div class="admin-row-main"><strong>Compatibility</strong>' +
                '<span>OpenAI-style /chat/completions with JSON or SSE, plus /models and /tools/execute.</span></div></div>';
        }
    }

    // -----------------------------------------------------------------------
    // API keys
    // -----------------------------------------------------------------------

    async function loadKeys() {
        var data = await api('/developer/keys');
        var host = $('devKeysList');
        if (!host) return;
        var keys = data.keys || [];
        if (keys.length === 0) {
            host.innerHTML = empty('No API keys yet. Create one to start using the API.');
            return;
        }
        host.innerHTML = keys.map(function (key) {
            var revoked = Boolean(key.revoked_at);
            return '<div class="admin-row" data-key-id="' + esc(key.id) + '">' +
                '<div class="admin-row-main"><strong>' + esc(key.name) + '</strong><span>' +
                esc(key.key_hint) + ' · ' + (key.scopes || []).join(', ') + ' · last used ' +
                esc(when(key.last_used_at)) + '</span></div>' +
                '<div class="admin-row-actions">' +
                (revoked ? '<span class="admin-tag warn">revoked</span>' : '') +
                '<button class="btn btn-quiet danger" type="button" data-key-revoke' +
                (revoked ? ' disabled' : '') + '>Revoke</button></div></div>';
        }).join('');
    }

    function bindKeys() {
        var form = $('devKeyForm');
        if (form) {
            form.addEventListener('submit', async function (event) {
                event.preventDefault();
                var name = $('devKeyName').value.trim() || 'Default key';
                try {
                    var data = await api('/developer/keys', { method: 'POST', body: { name: name } });
                    var secret = $('devNewKey');
                    if (secret) {
                        secret.hidden = false;
                        secret.innerHTML = '<strong>Copy this key now — it is never shown again.</strong>' +
                            '<code>' + esc(data.plaintext_key) + '</code>' +
                            '<button class="btn btn-quiet" type="button" data-copy-key>Copy</button>';
                        var copy = secret.querySelector('[data-copy-key]');
                        if (copy) {
                            copy.addEventListener('click', function () {
                                if (global.navigator && global.navigator.clipboard) {
                                    global.navigator.clipboard.writeText(data.plaintext_key).then(function () {
                                        toast('Key copied.', 'success');
                                    });
                                }
                            });
                        }
                    }
                    form.reset();
                    toast('API key created.', 'success');
                    await loadKeys();
                } catch (error) { fail(error); }
            });
        }
        var host = $('devKeysList');
        if (host) {
            host.addEventListener('click', async function (event) {
                var row = event.target.closest('[data-key-id]');
                var button = event.target.closest('button');
                if (!row || !button || !button.hasAttribute('data-key-revoke')) return;
                if (!global.confirm('Revoke this key? Requests using it will fail immediately.')) return;
                try {
                    await api('/developer/keys/' + encodeURIComponent(row.getAttribute('data-key-id')), { method: 'DELETE' });
                    toast('Key revoked.', 'success');
                    await loadKeys();
                } catch (error) { fail(error); }
            });
        }
    }

    // -----------------------------------------------------------------------
    // Request logs
    // -----------------------------------------------------------------------

    async function loadLogs() {
        var errors = $('devLogsErrors');
        var query = '?limit=60' + (errors && errors.checked ? '&errors=1' : '');
        var data = await api('/developer/logs' + query);
        var host = $('devLogsList');
        if (!host) return;
        var logs = data.logs || [];
        host.innerHTML = logs.length ? logs.map(function (entry) {
            var status = Number(entry.status_code || 0);
            return '<div class="admin-row"><div class="admin-row-main"><strong>' +
                esc(entry.method) + ' ' + esc(entry.path) + '</strong><span>' +
                esc(when(entry.created_at)) + ' · ' + num(entry.latency_ms) + ' ms' +
                (entry.error ? ' · ' + esc(entry.error) : '') + '</span></div>' +
                '<span class="admin-tag ' + (status >= 400 ? 'warn' : 'ok') + '">' +
                esc(status) + '</span></div>';
        }).join('') : empty('No requests logged yet.');
    }

    function bindLogs() {
        var toggle = $('devLogsErrors');
        if (toggle) {
            toggle.addEventListener('change', function () {
                loadLogs().catch(fail);
            });
        }
    }

    // -----------------------------------------------------------------------
    // Custom tools
    // -----------------------------------------------------------------------

    async function loadTools() {
        var data = await api('/developer/tools');
        var host = $('devToolsList');
        if (!host) return;
        var tools = data.tools || [];
        host.innerHTML = tools.length ? tools.map(function (tool) {
            return '<div class="admin-row" data-tool-id="' + esc(tool.id) + '">' +
                '<div class="admin-row-main"><strong>' + esc(tool.name) + '</strong><span>' +
                esc(tool.http_method) + ' ' + esc(tool.endpoint_url) + ' · ' +
                (tool.is_enabled ? 'enabled' : 'disabled') + '</span></div>' +
                '<div class="admin-row-actions">' +
                (tool.has_headers ? '<span class="admin-tag">auth headers</span>' : '') +
                '<button class="btn btn-quiet danger" type="button" data-tool-delete>Delete</button>' +
                '</div></div>';
        }).join('') : empty('No custom tools registered.');
    }

    function bindTools() {
        var form = $('devToolForm');
        if (form) {
            form.addEventListener('submit', async function (event) {
                event.preventDefault();
                var schema = null;
                var raw = $('devToolSchema').value.trim();
                if (raw !== '') {
                    try { schema = JSON.parse(raw); } catch (e) {
                        toast('Parameters schema is not valid JSON.', 'error');
                        return;
                    }
                }
                try {
                    await api('/developer/tools', {
                        method: 'POST',
                        body: {
                            name: $('devToolName').value.trim(),
                            endpointUrl: $('devToolUrl').value.trim(),
                            method: $('devToolMethod').value,
                            description: $('devToolDescription').value.trim(),
                            parametersSchema: schema
                        }
                    });
                    form.reset();
                    toast('Custom tool registered.', 'success');
                    await loadTools();
                } catch (error) { fail(error); }
            });
        }
        var host = $('devToolsList');
        if (host) {
            host.addEventListener('click', async function (event) {
                var row = event.target.closest('[data-tool-id]');
                var button = event.target.closest('button');
                if (!row || !button || !button.hasAttribute('data-tool-delete')) return;
                if (!global.confirm('Delete this custom tool?')) return;
                try {
                    await api('/developer/tools/' + encodeURIComponent(row.getAttribute('data-tool-id')), { method: 'DELETE' });
                    toast('Custom tool deleted.', 'success');
                    await loadTools();
                } catch (error) { fail(error); }
            });
        }
    }

    // -----------------------------------------------------------------------
    // Webhooks
    // -----------------------------------------------------------------------

    async function loadWebhooks() {
        var data = await api('/developer/webhooks');
        var host = $('devWebhooksList');
        if (!host) return;
        var hooks = data.webhooks || [];
        host.innerHTML = hooks.length ? hooks.map(function (hook) {
            return '<div class="admin-row" data-webhook-id="' + esc(hook.id) + '">' +
                '<div class="admin-row-main"><strong>' + esc(hook.url) + '</strong><span>' +
                (hook.events || []).join(', ') + ' · last delivery ' + esc(when(hook.last_delivery_at)) +
                (hook.last_error ? ' · ' + esc(hook.last_error) : '') + '</span></div>' +
                '<div class="admin-row-actions">' +
                (hook.last_status ? '<span class="admin-tag ' + (hook.last_status >= 400 ? 'warn' : 'ok') + '">' +
                    esc(hook.last_status) + '</span>' : '') +
                '<button class="btn btn-quiet danger" type="button" data-webhook-delete>Delete</button>' +
                '</div></div>';
        }).join('') : empty('No webhooks configured.');
    }

    function bindWebhooks() {
        var form = $('devWebhookForm');
        if (form) {
            form.addEventListener('submit', async function (event) {
                event.preventDefault();
                var events = $('devWebhookEvents').value.split(',')
                    .map(function (entry) { return entry.trim(); })
                    .filter(function (entry) { return entry !== ''; });
                try {
                    var data = await api('/developer/webhooks', {
                        method: 'POST',
                        body: {
                            url: $('devWebhookUrl').value.trim(),
                            events: events.length ? events : ['chat.completed']
                        }
                    });
                    var secret = $('devWebhookSecret');
                    if (secret) {
                        secret.hidden = false;
                        secret.innerHTML = '<strong>Signing secret (shown once):</strong>' +
                            '<code>' + esc(data.signing_secret) + '</code>' +
                            '<span>Verify X-Chatbot-Signature as sha256=HMAC-SHA256(secret, raw body).</span>';
                    }
                    form.reset();
                    toast('Webhook created.', 'success');
                    await loadWebhooks();
                } catch (error) { fail(error); }
            });
        }
        var host = $('devWebhooksList');
        if (host) {
            host.addEventListener('click', async function (event) {
                var row = event.target.closest('[data-webhook-id]');
                var button = event.target.closest('button');
                if (!row || !button || !button.hasAttribute('data-webhook-delete')) return;
                if (!global.confirm('Delete this webhook?')) return;
                try {
                    await api('/developer/webhooks/' + encodeURIComponent(row.getAttribute('data-webhook-id')), { method: 'DELETE' });
                    toast('Webhook deleted.', 'success');
                    await loadWebhooks();
                } catch (error) { fail(error); }
            });
        }
    }

    // -----------------------------------------------------------------------
    // Playground
    // -----------------------------------------------------------------------

    async function loadPlayground() {
        if (state.models.length === 0) {
            try {
                var data = await api('/models');
                state.models = data.models || [];
            } catch (e) {
                state.models = [];
            }
        }
        var select = $('devPlaygroundModel');
        if (select && state.models.length > 0) {
            select.innerHTML = state.models.map(function (model) {
                return '<option value="' + esc(model.model_identifier) + '">' +
                    esc(model.display_name) + (model.is_platform_free ? ' (free)' : '') + '</option>';
            }).join('');
        }
    }

    function bindPlayground() {
        var run = $('devPlaygroundRun');
        if (!run) return;
        run.addEventListener('click', async function () {
            var prompt = $('devPlaygroundPrompt').value.trim();
            if (prompt === '') {
                toast('Enter a prompt first.', 'warn');
                return;
            }
            var output = $('devPlaygroundOutput');
            if (output) output.textContent = 'Running…';
            run.disabled = true;
            try {
                var data = await api('/developer/playground', {
                    method: 'POST',
                    body: { model: $('devPlaygroundModel').value, prompt: prompt }
                });
                if (output) {
                    output.textContent = data.content + '\n\n— ' + data.model + ' (' +
                        data.credential_source + '), ' + num(data.usage.prompt_tokens) + ' prompt + ' +
                        num(data.usage.completion_tokens) + ' completion tokens';
                }
            } catch (error) {
                if (output) output.textContent = '';
                fail(error);
            } finally {
                run.disabled = false;
            }
        });
    }

    // -----------------------------------------------------------------------
    // Docs and SDK snippets
    // -----------------------------------------------------------------------

    async function loadSdkPackages() {
        var host = $('devSdkList');
        if (!host) return;
        try {
            var data = await api('/developer/sdk');
            var packages = data.packages || [];
            host.innerHTML = packages.length ? packages.map(function (entry) {
                return '<div class="admin-row"><div class="admin-row-main"><strong>' +
                    esc(entry.language) + ' SDK</strong><span>' + entry.files.length +
                    ' files · zero dependencies</span></div>' +
                    '<div class="admin-row-actions"><a class="btn" href="' + esc(entry.download_path) +
                    '" download>Download .zip</a></div></div>';
            }).join('') : '<p class="admin-empty">No SDK packages are bundled in this build.</p>';
        } catch (error) {
            host.innerHTML = '<p class="admin-empty">SDK packages unavailable: ' + esc(error.message) + '</p>';
        }
    }

    async function loadDocs() {
        await loadSdkPackages();
        var data = await api('/developer/docs');
        var host = $('devDocs');
        if (!host) return;
        var snippets = data.sdk || {};
        host.innerHTML =
            '<div class="admin-row"><div class="admin-row-main"><strong>OpenAPI 3.1</strong>' +
            '<span><a href="/api/v1/openapi.json" target="_blank" rel="noopener">/api/v1/openapi.json</a>' +
            ' — import into Postman, Insomnia or an SDK generator.</span></div></div>' +
            Object.keys(snippets).map(function (language) {
                return '<div class="admin-row"><div class="admin-row-main"><strong>' + esc(language) +
                    '</strong><pre class="dev-output">' + esc(snippets[language]) + '</pre></div></div>';
            }).join('');
    }

    // -----------------------------------------------------------------------
    // Boot
    // -----------------------------------------------------------------------

    function bind() {
        var tabs = document.querySelectorAll('[data-dev-tab]');
        for (var i = 0; i < tabs.length; i += 1) {
            tabs[i].addEventListener('click', function (event) {
                selectTab(event.currentTarget.getAttribute('data-dev-tab'));
            });
        }
        var close = $('devClose');
        if (close) close.addEventListener('click', closePortal);
        var drawer = $('developerDrawer');
        if (drawer) {
            drawer.addEventListener('click', function (event) {
                if (event.target === drawer) closePortal();
            });
        }
        var menu = $('menuDeveloper');
        if (menu) {
            menu.addEventListener('click', function () {
                var userMenu = $('userMenu');
                if (userMenu) userMenu.hidden = true;
                openPortal();
            });
        }

        bindKeys();
        bindLogs();
        bindTools();
        bindWebhooks();
        bindPlayground();
    }

    global.ChatBotDeveloper = {
        open: openPortal,
        close: closePortal
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bind);
    } else {
        bind();
    }
})(window);
