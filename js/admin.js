/**
 * Admin dashboard (Sections 22.1–22.5, 26.4).
 *
 * Five tabs: users and quotas, providers and models, monitoring and logs, CMS,
 * and dynamic feature flags. The server decides every permission; this module
 * only hides what it knows the caller cannot use. It also hydrates the Home
 * screen from the public CMS endpoint, so announcements and suggestions can be
 * changed in the dashboard without a redeploy.
 */
(function (global) {
    'use strict';

    if (typeof document === 'undefined') return;

    var state = {
        tab: 'users',
        loaded: {},
        flags: [],
        providers: [],
        models: [],
        adminRole: 'admin',
        isAdmin: null
    };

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

    function bytes(value) {
        var size = Number(value || 0);
        if (size >= 1073741824) return (size / 1073741824).toFixed(1) + ' GB';
        if (size >= 1048576) return (size / 1048576).toFixed(1) + ' MB';
        if (size >= 1024) return Math.round(size / 1024) + ' KB';
        return size + ' B';
    }

    function duration(seconds) {
        var total = Math.max(0, Math.round(Number(seconds) || 0));
        var days = Math.floor(total / 86400);
        var hours = Math.floor((total % 86400) / 3600);
        var minutes = Math.floor((total % 3600) / 60);
        if (days > 0) return days + 'd ' + hours + 'h';
        if (hours > 0) return hours + 'h ' + minutes + 'm';
        return minutes + 'm';
    }

    function card(label, value, note) {
        return '<div class="admin-stat"><span class="admin-stat-label">' + esc(label) + '</span>' +
            '<strong class="admin-stat-value">' + esc(value) + '</strong>' +
            (note ? '<span class="admin-stat-note">' + esc(note) + '</span>' : '') + '</div>';
    }

    function empty(message) {
        return '<p class="admin-empty">' + esc(message) + '</p>';
    }

    function when(value) {
        if (!value) return '—';
        var date = new Date(String(value).replace(' ', 'T') + (String(value).indexOf('Z') === -1 ? 'Z' : ''));
        if (isNaN(date.getTime())) return String(value);
        return date.toLocaleString();
    }

    // -----------------------------------------------------------------------
    // Drawer and tabs
    // -----------------------------------------------------------------------

    function selectTab(name) {
        state.tab = name;
        var buttons = document.querySelectorAll('[data-admin-tab]');
        for (var i = 0; i < buttons.length; i += 1) {
            var active = buttons[i].getAttribute('data-admin-tab') === name;
            buttons[i].classList.toggle('active', active);
            buttons[i].setAttribute('aria-selected', active ? 'true' : 'false');
        }
        var panels = document.querySelectorAll('[data-admin-panel]');
        for (var j = 0; j < panels.length; j += 1) {
            panels[j].classList.toggle('active', panels[j].getAttribute('data-admin-panel') === name);
        }
        loadTab(name);
    }

    function loadTab(name) {
        var loaders = {
            users: loadUsers,
            providers: loadProviders,
            analytics: loadAnalytics,
            monitoring: loadMonitoring,
            cms: loadCms,
            flags: loadFlags
        };
        var loader = loaders[name];
        if (!loader) return;
        Promise.resolve()
            .then(loader)
            .catch(fail);
    }

    function openAdmin() {
        var drawer = $('adminDrawer');
        if (!drawer) return;
        drawer.hidden = false;
        var role = $('adminRole');
        if (role) role.textContent = state.adminRole === 'superadmin' ? 'Superadmin' : 'Administrator';
        selectTab(state.tab || 'users');
    }

    function closeAdmin() {
        var drawer = $('adminDrawer');
        if (drawer) drawer.hidden = true;
    }

    // -----------------------------------------------------------------------
    // 22.1 Users and quotas
    // -----------------------------------------------------------------------

    async function loadUsers() {
        var params = ['limit=50'];
        var search = $('adminUserSearch');
        var role = $('adminUserRole');
        if (search && search.value.trim() !== '') {
            params.push('search=' + encodeURIComponent(search.value.trim()));
        }
        if (role && role.value && role.value !== 'all') {
            params.push('role=' + encodeURIComponent(role.value));
        }
        var data = await api('/admin/users?' + params.join('&'));
        var stats = $('adminUserStats');
        if (stats) {
            stats.innerHTML = card('Users', num(data.total)) +
                card('Page', num(data.page) + ' / ' + num(data.pages)) +
                card('Showing', num((data.users || []).length));
        }
        var host = $('adminUsersList');
        if (!host) return;
        if (!data.users || data.users.length === 0) {
            host.innerHTML = empty('No users match this filter.');
            return;
        }
        host.innerHTML = data.users.map(function (user) {
            var roles = ['user', 'admin', 'superadmin'].map(function (value) {
                return '<option value="' + value + '"' + (user.role === value ? ' selected' : '') + '>' +
                    value + '</option>';
            }).join('');
            return '<div class="admin-row" data-user-id="' + esc(user.id) + '">' +
                '<div class="admin-row-main"><strong>' + esc(user.name || user.email) + '</strong>' +
                '<span>' + esc(user.email) + ' · created ' + esc(when(user.created_at)) + '</span></div>' +
                '<div class="admin-row-actions">' +
                '<span class="admin-tag ' + (user.status === 'active' ? 'ok' : 'warn') + '">' + esc(user.status) + '</span>' +
                '<select class="custom-select admin-mini" data-user-role aria-label="Role for ' + esc(user.email) + '">' + roles + '</select>' +
                '<button class="btn btn-quiet" type="button" data-user-status="' + (user.status === 'active' ? 'suspend' : 'reactivate') + '">' +
                (user.status === 'active' ? 'Suspend' : 'Reactivate') + '</button>' +
                '<button class="btn btn-quiet danger" type="button" data-user-delete>Delete</button>' +
                '</div></div>';
        }).join('');
    }

    function bindUsers() {
        var host = $('adminUsersList');
        if (host) {
            host.addEventListener('click', async function (event) {
                var row = event.target.closest('[data-user-id]');
                if (!row) return;
                var id = row.getAttribute('data-user-id');
                var button = event.target.closest('button');
                if (button && button.hasAttribute('data-user-delete')) {
                    if (!global.confirm('Delete this account and its data? This cannot be undone.')) return;
                    try {
                        await api('/admin/users/' + encodeURIComponent(id), { method: 'DELETE' });
                        toast('User deleted.', 'success');
                        await loadUsers();
                    } catch (error) { fail(error); }
                    return;
                }
                if (button && button.hasAttribute('data-user-status')) {
                    var action = button.getAttribute('data-user-status');
                    try {
                        await api('/admin/users/' + encodeURIComponent(id) + '/' + action, { method: 'POST' });
                        toast(action === 'suspend' ? 'User suspended.' : 'User reactivated.', 'success');
                        await loadUsers();
                    } catch (error) { fail(error); }
                }
            });
            host.addEventListener('change', async function (event) {
                var select = event.target.closest('[data-user-role]');
                var row = event.target.closest('[data-user-id]');
                if (!select || !row) return;
                try {
                    await api('/admin/users/' + encodeURIComponent(row.getAttribute('data-user-id')), {
                        method: 'PATCH',
                        body: { role: select.value }
                    });
                    toast('Role updated.', 'success');
                    await loadUsers();
                } catch (error) {
                    fail(error);
                    await loadUsers();
                }
            });
        }
        var apply = $('adminUserApply');
        if (apply) apply.addEventListener('click', function () { loadUsers().catch(fail); });
        var search = $('adminUserSearch');
        if (search) {
            search.addEventListener('keydown', function (event) {
                if (event.key === 'Enter') { event.preventDefault(); loadUsers().catch(fail); }
            });
        }
    }

    // -----------------------------------------------------------------------
    // 22.2 Providers and models
    // -----------------------------------------------------------------------

    async function loadProviders() {
        var results = await Promise.all([api('/admin/providers'), api('/admin/models')]);
        state.providers = results[0].providers || [];
        state.models = results[1].models || [];

        var select = $('adminModelProvider');
        if (select) {
            select.innerHTML = state.providers.length
                ? state.providers.map(function (provider) {
                    return '<option value="' + esc(provider.id) + '">' + esc(provider.name) + '</option>';
                }).join('')
                : '<option value="">Add a provider first</option>';
        }

        var list = $('adminProvidersList');
        if (list) {
            list.innerHTML = state.providers.length ? state.providers.map(function (provider) {
                return '<div class="admin-row" data-provider-id="' + esc(provider.id) + '">' +
                    '<div class="admin-row-main"><strong>' + esc(provider.name) + '</strong>' +
                    '<span>' + esc(provider.base_url) + ' · ' + esc(provider.health_status || 'unknown') + '</span></div>' +
                    '<div class="admin-row-actions">' +
                    '<span class="admin-tag ' + (provider.has_api_key ? 'ok' : 'warn') + '">' +
                    (provider.has_api_key ? 'key set' : 'no key') + '</span>' +
                    '<button class="btn btn-quiet" type="button" data-provider-test>Test</button>' +
                    '<button class="btn btn-quiet danger" type="button" data-provider-delete>Delete</button>' +
                    '</div></div>';
            }).join('') : empty('No providers configured.');
        }

        var models = $('adminModelsList');
        if (models) {
            models.innerHTML = state.models.length ? state.models.map(function (model) {
                var provider = state.providers.filter(function (entry) {
                    return entry.id === model.provider_id;
                })[0];
                return '<div class="admin-row" data-model-id="' + esc(model.id) + '">' +
                    '<div class="admin-row-main"><strong>' + esc(model.display_name) + '</strong>' +
                    '<span>' + esc(model.model_identifier) + ' · ' + esc(provider ? provider.name : 'unknown provider') + '</span></div>' +
                    '<div class="admin-row-actions">' +
                    (model.is_default ? '<span class="admin-tag ok">default</span>' : '') +
                    (model.is_enabled ? '' : '<span class="admin-tag warn">disabled</span>') +
                    '<button class="btn btn-quiet danger" type="button" data-model-delete>Delete</button>' +
                    '</div></div>';
            }).join('') : empty('No models configured.');
        }
    }

    function bindProviders() {
        var providerForm = $('adminProviderForm');
        if (providerForm) {
            providerForm.addEventListener('submit', async function (event) {
                event.preventDefault();
                try {
                    await api('/admin/providers', {
                        method: 'POST',
                        body: {
                            name: $('adminProviderName').value.trim(),
                            slug: $('adminProviderSlug').value.trim(),
                            baseUrl: $('adminProviderBaseUrl').value.trim(),
                            apiKey: $('adminProviderKey').value.trim(),
                            isPlatformFreePool: $('adminProviderFreePool').checked
                        }
                    });
                    providerForm.reset();
                    toast('Provider saved.', 'success');
                    await loadProviders();
                } catch (error) { fail(error); }
            });
        }

        var modelForm = $('adminModelForm');
        if (modelForm) {
            modelForm.addEventListener('submit', async function (event) {
                event.preventDefault();
                try {
                    await api('/admin/models', {
                        method: 'POST',
                        body: {
                            providerId: $('adminModelProvider').value,
                            modelIdentifier: $('adminModelIdentifier').value.trim(),
                            displayName: $('adminModelName').value.trim(),
                            contextWindow: Number($('adminModelContext').value) || 128000,
                            isDefault: $('adminModelDefault').checked
                        }
                    });
                    modelForm.reset();
                    toast('Model saved.', 'success');
                    await loadProviders();
                } catch (error) { fail(error); }
            });
        }

        var providers = $('adminProvidersList');
        if (providers) {
            providers.addEventListener('click', async function (event) {
                var row = event.target.closest('[data-provider-id]');
                var button = event.target.closest('button');
                if (!row || !button) return;
                var id = row.getAttribute('data-provider-id');
                try {
                    if (button.hasAttribute('data-provider-test')) {
                        button.disabled = true;
                        var result = await api('/admin/providers/' + encodeURIComponent(id) + '/test', { method: 'POST' });
                        toast(result.message || 'Provider answered.', result.ok ? 'success' : 'warn');
                        button.disabled = false;
                        await loadProviders();
                    } else if (button.hasAttribute('data-provider-delete')) {
                        if (!global.confirm('Delete this provider?')) return;
                        await api('/admin/providers/' + encodeURIComponent(id), { method: 'DELETE' });
                        toast('Provider deleted.', 'success');
                        await loadProviders();
                    }
                } catch (error) { fail(error); }
            });
        }

        var models = $('adminModelsList');
        if (models) {
            models.addEventListener('click', async function (event) {
                var row = event.target.closest('[data-model-id]');
                var button = event.target.closest('button');
                if (!row || !button || !button.hasAttribute('data-model-delete')) return;
                if (!global.confirm('Delete this model?')) return;
                try {
                    await api('/admin/models/' + encodeURIComponent(row.getAttribute('data-model-id')), { method: 'DELETE' });
                    toast('Model deleted.', 'success');
                    await loadProviders();
                } catch (error) { fail(error); }
            });
        }
    }

    // -----------------------------------------------------------------------
    // 22.3 Monitoring and logs
    // -----------------------------------------------------------------------

    async function loadMonitoring() {
        var results = await Promise.all([
            api('/admin/monitoring/overview'),
            api('/admin/monitoring/logs?limit=25')
        ]);
        var metrics = results[0];
        var logs = results[1];
        var stats = $('adminMonitorStats');
        if (stats) {
            stats.innerHTML =
                card('Uptime', duration(metrics.server.uptime_seconds), 'Node ' + metrics.server.node_version) +
                card('CPU', metrics.host.cpu_usage_percent + '%', metrics.host.cpu_count + ' cores') +
                card('Memory', metrics.host.memory_used_percent + '%', bytes(metrics.host.memory_free_bytes) + ' free') +
                card('Database', metrics.database.status, bytes(metrics.database.size_bytes) + ' · ' + metrics.database.journal_mode) +
                card('Users', num(metrics.totals.users), num(metrics.totals.active_users) + ' active') +
                card('Requests', num(metrics.totals.requests), num(metrics.totals.tokens) + ' tokens') +
                card('Errors (24h)', num(metrics.totals.api_errors_last_24h)) +
                card('Pending tasks', num(metrics.scheduler.pending_tasks), num(metrics.scheduler.due_tasks) + ' due') +
                card('Network in', bytes((metrics.host.network || {}).bytes_in),
                    num((metrics.host.network || {}).requests_per_minute) + ' req/min') +
                card('Network out', bytes((metrics.host.network || {}).bytes_out),
                    bytes((metrics.host.network || {}).bytes_out_per_minute) + '/min');
        }

        var network = $('adminNetworkUsage');
        if (network) {
            var traffic = metrics.traffic || {};
            var host = metrics.host.network || {};
            network.innerHTML =
                '<div class="admin-row"><div class="admin-row-main"><strong>Measured at the HTTP boundary</strong>' +
                '<span>' + bytes(host.bytes_in) + ' in · ' + bytes(host.bytes_out) + ' out · ' +
                num(host.active_connections) + ' active · source ' + esc(host.measurement || 'process_http') +
                '</span></div><span class="admin-tag">' + num(traffic.requests) + ' requests</span></div>' +
                '<div class="admin-row"><div class="admin-row-main"><strong>Last minute</strong><span>' +
                num(host.requests_per_minute) + ' requests · ' + bytes(host.bytes_in_per_minute) + ' in · ' +
                bytes(host.bytes_out_per_minute) + ' out</span></div><span class="admin-tag">live</span></div>';
        }

        var backupHost = $('adminBackupsList');
        if (backupHost) {
            try {
                var backupData = await api('/admin/monitoring/backups');
                var backups = backupData.backups || [];
                backupHost.innerHTML = backups.length ? backups.map(function (entry) {
                    return '<div class="admin-row"><div class="admin-row-main"><strong>' + esc(entry.filename) +
                        '</strong><span>' + bytes(entry.size_bytes) + ' · ' + when(entry.created_at) +
                        '</span></div><span class="admin-tag">backup</span></div>';
                }).join('') : empty('No backups yet.');
                var retention = $('adminBackupRetention');
                if (retention) retention.textContent = 'Keeping ' + backupData.retention_count + ' backups.';
            } catch (error) {
                backupHost.innerHTML = empty('Backups unavailable: ' + error.message);
            }
        }

        var backupButton = $('adminBackupNow');
        if (backupButton && !backupButton.getAttribute('data-bound')) {
            backupButton.setAttribute('data-bound', '1');
            backupButton.addEventListener('click', async function () {
                backupButton.disabled = true;
                try {
                    var created = await api('/admin/monitoring/backup', { method: 'POST' });
                    toast('Backup created: ' + created.backup.filename, 'success');
                    await loadMonitoring();
                } catch (error) {
                    fail(error);
                } finally {
                    backupButton.disabled = false;
                }
            });
        }

        var alerts = $('adminAlertsList');
        if (alerts) {
            var rows = (metrics.alerts && metrics.alerts.active ? metrics.alerts.active : []).concat(logs.alerts || []);
            alerts.innerHTML = rows.length ? rows.slice(0, 12).map(function (alert) {
                return '<div class="admin-row"><div class="admin-row-main"><strong>' +
                    esc(alert.message) + '</strong><span>' + esc(alert.type) + ' · ' + esc(when(alert.created_at)) +
                    '</span></div><span class="admin-tag ' + (alert.severity === 'critical' ? 'warn' : '') + '">' +
                    esc(alert.severity || 'warning') + '</span></div>';
            }).join('') : empty('No active alerts.');
        }

        var logHost = $('adminLogsList');
        if (logHost) {
            var audit = (logs.audit || []).slice(0, 10).map(function (row) {
                return '<div class="admin-row"><div class="admin-row-main"><strong>' + esc(row.action) +
                    '</strong><span>' + esc(row.actor_email || row.actor_user_id || 'system') + ' · ' +
                    esc(when(row.created_at)) + '</span></div><span class="admin-tag">audit</span></div>';
            });
            var application = (logs.application || []).slice(0, 10).map(function (row) {
                return '<div class="admin-row"><div class="admin-row-main"><strong>' + esc(row.scope) + ': ' +
                    esc(row.message) + '</strong><span>' + esc(when(row.created_at)) + '</span></div>' +
                    '<span class="admin-tag ' + (row.level === 'error' ? 'warn' : '') + '">' + esc(row.level) + '</span></div>';
            });
            var combined = audit.concat(application);
            logHost.innerHTML = combined.length ? combined.join('') : empty('No log entries yet.');
        }
    }

    /**
     * Advanced analytics: retention, latency percentiles, error trends and
     * BYOK versus Platform Free adoption (Phase 4).
     */
    async function loadAnalytics() {
        var data = await api('/admin/analytics/advanced?days=14');
        var analytics = data.analytics || {};
        var retention = analytics.retention || {};
        var latency = analytics.latency || {};
        var adoption = analytics.adoption || {};

        var stats = $('adminAdvancedStats');
        if (stats) {
            stats.innerHTML =
                card('7-day active', num(retention.active_7d), retention.retention_7d_percent + '% of ' + num(retention.total_users)) +
                card('30-day active', num(retention.active_30d), num(retention.new_30d) + ' new in 30d') +
                card('Latency p50', latency.p50_ms + ' ms', num(latency.samples) + ' samples') +
                card('Latency p95', latency.p95_ms + ' ms', 'max ' + latency.p99_ms + ' ms p99') +
                card('Platform Free', adoption.platform_free_percent + '%', num(adoption.platform_free_requests) + ' requests') +
                card('BYOK', adoption.byok_percent + '%', num(adoption.byok_users) + ' users · ' + num(adoption.stored_provider_keys) + ' keys') +
                card('Request mix', num(analytics.totals && analytics.totals.requests), 'in the selected window');
        }

        var thresholdHost = $('adminAdvancedThresholds');
        if (thresholdHost) {
            var anomalies = analytics.anomalies || {};
            var limits = anomalies.thresholds || {};
            thresholdHost.innerHTML =
                '<div class="admin-row"><div class="admin-row-main"><strong>Anomaly thresholds</strong><span>' +
                num(limits.requests) + ' requests/user/min · ' + num(limits.ip_requests) + ' requests/IP/min · ' +
                num(limits.tokens) + ' tokens/user/min</span></div><span class="admin-tag">live</span></div>';
        }

        var anomalyHost = $('adminAdvancedAnomalies');
        if (anomalyHost) {
            var anomalies = analytics.anomalies || {};
            anomalyHost.innerHTML = (anomalies.active || []).length
                ? (anomalies.active || []).slice(0, 5).map(function (entry) {
                    return '<div class="admin-row"><div class="admin-row-main"><strong>' + esc(entry.key) +
                        '</strong><span>' + num(entry.requests_last_minute) + ' requests · ' +
                        num(entry.tokens_last_minute) + ' tokens in the last minute</span></div>' +
                        '<span class="admin-tag warn">watch</span></div>';
                }).join('')
                : empty('No active anomaly windows.');
        }

        var trendHost = $('adminAdvancedTrends');
        if (trendHost) {
            var trends = (analytics.trends || []).slice(-14);
            trendHost.innerHTML = trends.length ? trends.map(function (day) {
                return '<div class="admin-row"><div class="admin-row-main"><strong>' + esc(day.day) +
                    '</strong><span>' + num(day.requests) + ' requests · ' + num(day.tokens) + ' tokens · ' +
                    num(day.api_errors) + ' API errors · ' + num(day.app_errors) + ' app errors</span></div>' +
                    '<span class="admin-tag ' + (Number(day.error_rate) > 5 ? 'warn' : '') + '">' +
                    Number(day.error_rate || 0) + '%</span></div>';
            }).join('') : empty('No usage in this window yet.');
        }

        var modelHost = $('adminAdvancedModels');
        if (modelHost) {
            var models = analytics.models || [];
            modelHost.innerHTML = models.length ? models.map(function (entry) {
                return '<div class="admin-row"><div class="admin-row-main"><strong>' + esc(entry.model) +
                    '</strong><span>' + num(entry.requests) + ' requests · ' + num(entry.tokens) +
                    ' tokens · ' + esc(entry.source) + '</span></div><span class="admin-tag">' +
                    esc(entry.source === 'user_byok' ? 'BYOK' : 'free') + '</span></div>';
            }).join('') : empty('No model usage in this window.');
        }
    }

    // -----------------------------------------------------------------------
    // 22.4 CMS
    // -----------------------------------------------------------------------

    async function loadCms() {
        var data = await api('/admin/cms');
        var content = data.content || [];
        var host = $('adminCmsList');
        if (host) {
            host.innerHTML = content.length ? content.map(function (entry) {
                return '<div class="admin-row" data-cms-id="' + esc(entry.id) + '">' +
                    '<div class="admin-row-main"><strong>' + esc(entry.title) + '</strong><span>' +
                    esc(entry.kind) + ' · /' + esc(entry.slug) + ' · ' + esc(entry.status) + '</span></div>' +
                    '<div class="admin-row-actions"><button class="btn btn-quiet danger" type="button" data-cms-delete>Delete</button></div>' +
                    '</div>';
            }).join('') : empty('No CMS content yet.');
        }

        var featured = $('adminFeaturedList');
        if (featured) {
            var rows = data.featuredAssistants || [];
            featured.innerHTML = rows.length ? rows.map(function (entry) {
                return '<div class="admin-row" data-featured-id="' + esc(entry.assistant_id) + '">' +
                    '<div class="admin-row-main"><strong>' + esc(entry.name || entry.assistant_id) + '</strong><span>' +
                    esc(entry.category || 'uncategorised') + ' · position ' + esc(entry.position) + '</span></div>' +
                    '<div class="admin-row-actions"><button class="btn btn-quiet" type="button" data-featured-remove>Remove</button></div>' +
                    '</div>';
            }).join('') : empty('No featured assistants.');
        }
    }

    function bindCms() {
        var form = $('adminCmsForm');
        if (form) {
            form.addEventListener('submit', async function (event) {
                event.preventDefault();
                try {
                    await api('/admin/cms', {
                        method: 'POST',
                        body: {
                            kind: $('adminCmsKind').value,
                            slug: $('adminCmsSlug').value.trim(),
                            title: $('adminCmsTitle').value.trim(),
                            body: $('adminCmsBody').value,
                            status: $('adminCmsStatus').value
                        }
                    });
                    form.reset();
                    toast('Content saved.', 'success');
                    await loadCms();
                } catch (error) { fail(error); }
            });
        }

        var featureForm = $('adminFeatureForm');
        if (featureForm) {
            featureForm.addEventListener('submit', async function (event) {
                event.preventDefault();
                var id = $('adminFeatureAssistantId').value.trim();
                if (id === '') return;
                try {
                    await api('/admin/cms/assistants/' + encodeURIComponent(id) + '/feature', {
                        method: 'POST',
                        body: { category: $('adminFeatureCategory').value.trim() || 'general' }
                    });
                    featureForm.reset();
                    toast('Assistant featured.', 'success');
                    await loadCms();
                } catch (error) { fail(error); }
            });
        }

        var host = $('adminCmsList');
        if (host) {
            host.addEventListener('click', async function (event) {
                var row = event.target.closest('[data-cms-id]');
                var button = event.target.closest('button');
                if (!row || !button || !button.hasAttribute('data-cms-delete')) return;
                if (!global.confirm('Delete this content?')) return;
                try {
                    await api('/admin/cms/' + encodeURIComponent(row.getAttribute('data-cms-id')), { method: 'DELETE' });
                    toast('Content deleted.', 'success');
                    await loadCms();
                } catch (error) { fail(error); }
            });
        }

        var featured = $('adminFeaturedList');
        if (featured) {
            featured.addEventListener('click', async function (event) {
                var row = event.target.closest('[data-featured-id]');
                var button = event.target.closest('button');
                if (!row || !button || !button.hasAttribute('data-featured-remove')) return;
                try {
                    await api('/admin/cms/assistants/' + encodeURIComponent(row.getAttribute('data-featured-id')) + '/feature', {
                        method: 'DELETE'
                    });
                    toast('Assistant unfeatured.', 'success');
                    await loadCms();
                } catch (error) { fail(error); }
            });
        }
    }

    // -----------------------------------------------------------------------
    // 22.5 Feature flags
    // -----------------------------------------------------------------------

    async function loadFlags() {
        var data = await api('/admin/feature-flags');
        state.flags = data.flags || [];
        var host = $('adminFlagsList');
        if (host) {
            host.innerHTML = state.flags.length ? state.flags.map(function (flag) {
                var overrides = flag.overrides || [];
                return '<div class="admin-row" data-flag-key="' + esc(flag.key) + '">' +
                    '<div class="admin-row-main"><strong>' + esc(flag.key) + '</strong><span>' +
                    esc(flag.description) + ' · ' + overrides.length + ' override' +
                    (overrides.length === 1 ? '' : 's') + '</span></div>' +
                    '<div class="admin-row-actions">' +
                    '<label class="admin-check"><input type="checkbox" data-flag-toggle' +
                    (flag.enabled ? ' checked' : '') + '> On</label>' +
                    '<label class="admin-check">Rollout <input type="number" min="0" max="100" class="admin-mini" data-flag-rollout value="' +
                    esc(flag.rollout_percentage) + '">%</label>' +
                    '<button class="btn btn-quiet" type="button" data-flag-save>Save</button>' +
                    '</div></div>';
            }).join('') : empty('No feature flags seeded.');
        }

        var select = $('adminOverrideFlag');
        if (select) {
            select.innerHTML = state.flags.map(function (flag) {
                return '<option value="' + esc(flag.key) + '">' + esc(flag.key) + '</option>';
            }).join('');
        }

        var all = [];
        state.flags.forEach(function (flag) {
            (flag.overrides || []).forEach(function (override) {
                all.push({ flag: flag.key, override: override });
            });
        });
        var list = $('adminOverridesList');
        if (list) {
            list.innerHTML = all.length ? all.map(function (entry) {
                var override = entry.override;
                return '<div class="admin-row" data-override-id="' + esc(override.id) + '">' +
                    '<div class="admin-row-main"><strong>' + esc(entry.flag) + '</strong><span>' +
                    esc(override.scope) + ' · ' + esc(override.scope_id) + ' · ' +
                    (override.enabled ? 'on' : 'off') + '</span></div>' +
                    '<div class="admin-row-actions"><button class="btn btn-quiet danger" type="button" data-override-delete>Delete</button></div>' +
                    '</div>';
            }).join('') : empty('No plan or user overrides.');
        }
    }

    function bindFlags() {
        var host = $('adminFlagsList');
        if (host) {
            host.addEventListener('click', async function (event) {
                var button = event.target.closest('[data-flag-save]');
                var row = event.target.closest('[data-flag-key]');
                if (!button || !row) return;
                var key = row.getAttribute('data-flag-key');
                var toggle = row.querySelector('[data-flag-toggle]');
                var rollout = row.querySelector('[data-flag-rollout]');
                try {
                    await api('/admin/feature-flags/' + encodeURIComponent(key), {
                        method: 'PATCH',
                        body: {
                            enabled: Boolean(toggle && toggle.checked),
                            rolloutPercentage: Number(rollout ? rollout.value : 100)
                        }
                    });
                    toast('Feature flag updated.', 'success');
                    await loadFlags();
                } catch (error) { fail(error); }
            });
        }

        var form = $('adminOverrideForm');
        if (form) {
            form.addEventListener('submit', async function (event) {
                event.preventDefault();
                var key = $('adminOverrideFlag').value;
                try {
                    await api('/admin/feature-flags/' + encodeURIComponent(key) + '/overrides', {
                        method: 'POST',
                        body: {
                            scope: $('adminOverrideScope').value,
                            scopeId: $('adminOverrideScopeId').value.trim(),
                            enabled: $('adminOverrideEnabled').value === 'true'
                        }
                    });
                    form.reset();
                    toast('Override saved.', 'success');
                    await loadFlags();
                } catch (error) { fail(error); }
            });
        }

        var list = $('adminOverridesList');
        if (list) {
            list.addEventListener('click', async function (event) {
                var row = event.target.closest('[data-override-id]');
                var button = event.target.closest('button');
                if (!row || !button || !button.hasAttribute('data-override-delete')) return;
                try {
                    await api('/admin/feature-flags/overrides/' + encodeURIComponent(row.getAttribute('data-override-id')), {
                        method: 'DELETE'
                    });
                    toast('Override deleted.', 'success');
                    await loadFlags();
                } catch (error) { fail(error); }
            });
        }
    }

    // -----------------------------------------------------------------------
    // Home content from the public CMS
    // -----------------------------------------------------------------------

    async function loadHomeContent() {
        var data = null;
        try {
            data = await api('/cms/public');
        } catch (e) {
            return;
        }
        var content = data && data.content ? data.content : [];
        var banner = $('homeAnnouncement');
        var announcements = content.filter(function (entry) { return entry.kind === 'announcement'; });
        if (banner && announcements.length > 0) {
            var announcement = announcements[0];
            var dismissed = false;
            try {
                dismissed = global.localStorage.getItem('cbai.cms.dismissed.' + announcement.id) === '1';
            } catch (e) { dismissed = false; }
            if (!dismissed) {
                banner.innerHTML = '<div><strong>' + esc(announcement.title) + '</strong>' +
                    (announcement.body ? '<p>' + esc(announcement.body) + '</p>' : '') + '</div>' +
                    '<button class="btn btn-quiet" type="button" data-cms-dismiss aria-label="Dismiss announcement">' +
                    '<i class="fa-solid fa-xmark" aria-hidden="true"></i></button>';
                banner.hidden = false;
                var dismiss = banner.querySelector('[data-cms-dismiss]');
                if (dismiss) {
                    dismiss.addEventListener('click', function () {
                        banner.hidden = true;
                        try { global.localStorage.setItem('cbai.cms.dismissed.' + announcement.id, '1'); } catch (e) { /* ignore */ }
                    });
                }
            }
        }

        var suggestions = content.filter(function (entry) { return entry.kind === 'suggested_prompt'; }).slice(0, 4);
        var host = $('homeSuggestions');
        if (host && suggestions.length > 0) {
            host.innerHTML = suggestions.map(function (entry) {
                return '<button class="quick-action cms-suggestion" type="button" data-suggestion="' +
                    esc(entry.title) + '">' + esc(entry.title) + '</button>';
            }).join('');
            host.addEventListener('click', function (event) {
                var button = event.target.closest('[data-suggestion]');
                if (!button) return;
                var input = $('chatInput');
                if (!input) return;
                input.value = button.getAttribute('data-suggestion');
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.focus();
            });
        }
    }

    // -----------------------------------------------------------------------
    // Menu integration and boot
    // -----------------------------------------------------------------------

    function refreshMenu() {
        var user = null;
        try {
            user = global.ChatBotAuth && global.ChatBotAuth.getUser ? global.ChatBotAuth.getUser() : null;
        } catch (e) { user = null; }
        var developer = $('menuDeveloper');
        if (developer) developer.hidden = !user;
        var admin = $('menuAdmin');
        if (!admin) return;
        if (!user) {
            admin.hidden = true;
            return;
        }
        if (state.isAdmin === true) {
            admin.hidden = false;
        } else if (state.isAdmin === false) {
            admin.hidden = true;
        } else {
            api('/admin/').then(function (data) {
                state.isAdmin = true;
                state.adminRole = data && data.role ? data.role : 'admin';
                admin.hidden = false;
            }).catch(function () {
                state.isAdmin = false;
                admin.hidden = true;
            });
        }
    }

    function bind() {
        var tabs = document.querySelectorAll('[data-admin-tab]');
        for (var i = 0; i < tabs.length; i += 1) {
            tabs[i].addEventListener('click', function (event) {
                selectTab(event.currentTarget.getAttribute('data-admin-tab'));
            });
        }
        var close = $('adminClose');
        if (close) close.addEventListener('click', closeAdmin);
        var refresh = $('adminRefresh');
        if (refresh) {
            refresh.addEventListener('click', function () {
                state.loaded = {};
                loadTab(state.tab);
            });
        }
        var drawer = $('adminDrawer');
        if (drawer) {
            drawer.addEventListener('click', function (event) {
                if (event.target === drawer) closeAdmin();
            });
        }
        var menu = $('menuAdmin');
        if (menu) {
            menu.addEventListener('click', function () {
                var userMenu = $('userMenu');
                if (userMenu) userMenu.hidden = true;
                openAdmin();
            });
        }
        var userBtn = $('userBtn');
        if (userBtn) userBtn.addEventListener('click', refreshMenu);

        bindUsers();
        bindProviders();
        bindCms();
        bindFlags();

        loadHomeContent();
        global.setTimeout(refreshMenu, 900);
        global.setTimeout(refreshMenu, 2600);
    }

    global.ChatBotAdmin = {
        open: openAdmin,
        close: closeAdmin,
        refresh: function () { loadTab(state.tab); }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bind);
    } else {
        bind();
    }
})(window);
