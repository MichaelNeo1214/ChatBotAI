/* ChatBot AI — Integrations manager (Section 18)
 *
 * The server owns the connector catalogue, the scopes and every credential.
 * This module only renders what `GET /api/integrations` returns and posts the
 * choices the account makes: connect, approve resources, refresh, disconnect.
 *
 * It never receives a token or a secret. The connect form sends a credential
 * once; after that the card shows only "credentials saved" and the audited
 * metadata (status, last sync, last refresh, last error).
 */
(function () {
    'use strict';

    var API = '/api/integrations';
    var state = { providers: [], loading: false, permissionsId: null };

    function $(id) { return document.getElementById(id); }

    function esc(value) {
        return String(value === undefined || value === null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function iconFor(category) {
        var icons = {
            storage: 'fa-folder-open',
            calendar: 'fa-calendar-days',
            email: 'fa-envelope',
            code: 'fa-code-branch',
            notes: 'fa-note-sticky',
            messaging: 'fa-comments',
            custom: 'fa-plug'
        };
        return icons[category] || 'fa-plug';
    }

    async function request(path, options) {
        var init = Object.assign({ credentials: 'same-origin' }, options || {});
        if (init.body && typeof init.body !== 'string') {
            init.headers = Object.assign({ 'Content-Type': 'application/json' }, init.headers || {});
            init.body = JSON.stringify(init.body);
        }
        var response = await fetch(API + path, init);
        var text = await response.text();
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (!response.ok) {
            var message = (data && data.message) || ('Request failed (' + response.status + ')');
            var error = new Error(message);
            error.code = data && data.code;
            throw error;
        }
        return data;
    }

    function setStatus(text, tone) {
        var node = $('integrationsStatus');
        if (!node) return;
        node.textContent = text || '';
        node.dataset.tone = tone || '';
    }

    function dateLabel(value) {
        if (!value) return 'never';
        var date = new Date(String(value).replace(' ', 'T') + (String(value).indexOf('Z') === -1 ? 'Z' : ''));
        if (isNaN(date.getTime())) return String(value);
        return date.toLocaleString();
    }

    function cardFor(provider) {
        var connection = provider.connection;
        var connected = provider.connected && connection;
        var status = connected ? connection.status : 'not connected';
        var badgeClass = connected ? ('status-' + esc(connection.status)) : 'status-off';

        var meta = '';
        if (connected) {
            var scopes = Array.isArray(connection.scopes) ? connection.scopes.length : 0;
            var resources = Array.isArray(connection.allowed_resources) ? connection.allowed_resources.length : 0;
            meta = '<dl class="integration-meta">'
                + '<div><dt>Scopes</dt><dd>' + esc(scopes) + ' granted</dd></div>'
                + '<div><dt>Approved data</dt><dd>' + esc(resources) + ' resource' + (resources === 1 ? '' : 's') + '</dd></div>'
                + '<div><dt>Last sync</dt><dd>' + esc(dateLabel(connection.last_sync_at)) + '</dd></div>'
                + '<div><dt>Token refresh</dt><dd>' + esc(dateLabel(connection.last_refresh_at)) + '</dd></div>'
                + '</dl>'
                + (connection.last_error
                    ? '<p class="integration-error" role="alert">' + esc(connection.last_error) + '</p>'
                    : '');
        } else {
            meta = '<p class="integration-hint">' + esc(provider.resource_label) + ' are chosen after connecting.</p>';
        }

        var actions = connected
            ? '<button class="btn" type="button" data-int-action="permissions" data-id="' + esc(connection.id) + '">Approve data</button>'
                + (connection.auth_type === 'oauth2'
                    ? '<button class="btn" type="button" data-int-action="refresh" data-id="' + esc(connection.id) + '">Refresh token</button>'
                    : '')
                + '<button class="btn" type="button" data-int-action="logs" data-id="' + esc(connection.id) + '">Logs</button>'
                + '<button class="btn btn-danger" type="button" data-int-action="disconnect" data-id="' + esc(connection.id) + '">Disconnect</button>'
            : '<button class="btn primary" type="button" data-int-action="connect" data-provider="' + esc(provider.id) + '">'
                + (provider.auth_type === 'oauth2' ? 'Sign in with ' : 'Connect ') + esc(provider.name) + '</button>';

        return '<article class="integration-card" data-provider="' + esc(provider.id) + '" role="listitem">'
            + '<div class="integration-card-head">'
            + '<span class="integration-icon" aria-hidden="true"><i class="fa-solid ' + iconFor(provider.category) + '"></i></span>'
            + '<div><h3>' + esc(provider.name) + '</h3><p>' + esc(provider.description) + '</p></div>'
            + '<span class="integration-badge ' + badgeClass + '">' + esc(status) + '</span>'
            + '</div>'
            + meta
            + '<div class="integration-actions">' + actions + '</div>'
            + '</article>';
    }

    function render() {
        var grid = $('integrationsGrid');
        if (!grid) return;
        grid.innerHTML = state.providers.map(cardFor).join('');
    }

    async function load() {
        if (state.loading) return;
        state.loading = true;
        setStatus('Loading connections…');
        try {
            var data = await request('');
            state.providers = (data && data.providers) || [];
            render();
            var connected = state.providers.filter(function (p) { return p.connected; }).length;
            setStatus(connected + ' of ' + state.providers.length + ' connected', 'ok');
        } catch (error) {
            setStatus(error.message, 'error');
        } finally {
            state.loading = false;
        }
    }

    function closeModal() {
        var modal = $('integrationModal');
        if (modal) modal.hidden = true;
        state.permissionsId = null;
        var error = $('integrationError');
        if (error) error.textContent = '';
    }

    function openModal(title, description, fieldsHtml, submitLabel, errorText) {
        $('integrationModalTitle').textContent = title;
        $('integrationModalDescription').textContent = description;
        $('integrationFields').innerHTML = fieldsHtml || '';
        $('integrationConnectSubmit').textContent = submitLabel;
        var error = $('integrationError');
        error.textContent = errorText && errorText.message ? errorText.message : (errorText || '');
        $('integrationModal').hidden = false;
        var first = $('integrationFields').querySelector('input, textarea');
        if (first) first.focus();
    }

    function oauthConnect(provider) {
        setStatus('Opening ' + provider.name + '…');
        request('/' + encodeURIComponent(provider.id) + '/oauth/start', { method: 'POST', body: {} })
            .then(function (data) {
                if (!data || !data.authorizationUrl) throw new Error('The server did not return an authorization URL.');
                var popup = window.open(data.authorizationUrl, 'chatbotai-oauth', 'width=620,height=760');
                if (!popup) {
                    window.location.assign(data.authorizationUrl);
                    return;
                }
                setStatus('Waiting for ' + provider.name + ' authorization…');
            })
            .catch(function (error) { setStatus(error.message, 'error'); });
    }

    function connect(providerId) {
        var provider = state.providers.find(function (p) { return p.id === providerId; });
        if (!provider) return;
        if (provider.auth_type === 'oauth2') {
            oauthConnect(provider);
            return;
        }
        if (provider.connection && provider.connection.status !== 'revoked') {
            openPermissions(provider);
            return;
        }
        var fields = (provider.credential_fields || []).map(function (field) {
            return '<label class="feedback-label" for="int-field-' + esc(field.key) + '">' + esc(field.label)
                + (field.required ? ' *' : '') + '</label>'
                + '<input class="settings-input" id="int-field-' + esc(field.key) + '" data-field="' + esc(field.key) + '"'
                + ' type="' + (field.type === 'secret' ? 'password' : field.type === 'url' ? 'url' : 'text') + '"'
                + ' autocomplete="off" placeholder="' + esc(field.placeholder || '') + '"'
                + (field.required ? ' required' : '') + '>';
        }).join('');
        state.permissionsId = null;
        var hidden = $('integrationProvider');
        if (hidden) hidden.value = provider.id;
        $('integrationResources').value = '';
        $('integrationAllowAll').checked = false;
        openModal('Connect ' + provider.name, provider.description, fields, 'Connect');
    }

    function openPermissions(provider) {
        if (!provider.connection) return;
        state.permissionsId = provider.connection.id;
        var resources = (provider.connection.allowed_resources || []).join('\n');
        $('integrationResources').value = resources;
        $('integrationAllowAll').checked = (provider.connection.allowed_resources || []).indexOf('*') !== -1;
        openModal(
            'Approve data for ' + provider.name,
            'List the exact ' + provider.resource_label + ' the assistant may use, one per line.',
            '',
            'Save permissions'
        );
    }

    async function submitForm(event) {
        event.preventDefault();
        var errorNode = $('integrationError');
        errorNode.textContent = '';
        var resources = $('integrationResources').value.split('\n').map(function (line) { return line.trim(); }).filter(Boolean);
        var allowAll = $('integrationAllowAll').checked;
        var submit = $('integrationConnectSubmit');
        submit.disabled = true;
        try {
            if (state.permissionsId) {
                await request('/' + encodeURIComponent(state.permissionsId) + '/permissions', {
                    method: 'PATCH',
                    body: { allowed_resources: resources, allow_all: allowAll }
                });
                closeModal();
                await load();
                setStatus('Permissions saved.', 'ok');
                return;
            }

            var providerId = $('integrationProvider').value;
            var provider = state.providers.find(function (p) { return p.id === providerId; });
            if (!provider) throw new Error('Choose an integration first.');
            var body = { allowed_resources: resources, allow_all: allowAll };
            var missing = null;
            Array.prototype.forEach.call($('integrationFields').querySelectorAll('[data-field]'), function (input) {
                var value = input.value.trim();
                if (input.required && value === '') missing = input;
                if (value !== '') body[input.getAttribute('data-field')] = value;
            });
            if (missing) {
                missing.focus();
                throw new Error('Fill in ' + (missing.previousElementSibling ? missing.previousElementSibling.textContent : 'the required field') + '.');
            }
            await request('/' + encodeURIComponent(providerId) + '/connect', { method: 'POST', body: body });
            closeModal();
            await load();
            setStatus(provider.name + ' connected.', 'ok');
        } catch (error) {
            errorNode.textContent = error.message;
        } finally {
            submit.disabled = false;
        }
    }

    async function refreshToken(id) {
        try {
            await request('/' + encodeURIComponent(id) + '/refresh', { method: 'POST', body: {} });
            await load();
            setStatus('Token refreshed.', 'ok');
        } catch (error) {
            setStatus(error.message, 'error');
        }
    }

    async function disconnect(id) {
        if (!window.confirm('Disconnect this integration and purge its stored credentials?')) return;
        try {
            await request('/' + encodeURIComponent(id) + '/disconnect', { method: 'POST', body: {} });
            await load();
            setStatus('Disconnected and credentials purged.', 'ok');
        } catch (error) {
            setStatus(error.message, 'error');
        }
    }

    async function showLogs(id) {
        var panel = $('integrationLogsPanel');
        var list = $('integrationLogsList');
        if (!panel || !list) return;
        panel.hidden = false;
        list.innerHTML = '<li>Loading…</li>';
        try {
            var data = await request('/' + encodeURIComponent(id) + '/logs');
            var logs = (data && data.logs) || [];
            if (logs.length === 0) {
                list.innerHTML = '<li>No activity yet.</li>';
                return;
            }
            list.innerHTML = logs.map(function (log) {
                return '<li class="integration-log ' + (log.status === 'error' ? 'is-error' : '') + '">'
                    + '<span class="integration-log-action">' + esc(log.action) + '</span>'
                    + '<span class="integration-log-time">' + esc(dateLabel(log.created_at)) + '</span>'
                    + '<span class="integration-log-status">' + esc(log.status) + '</span>'
                    + '</li>';
            }).join('');
        } catch (error) {
            list.innerHTML = '<li role="alert">' + esc(error.message) + '</li>';
        }
    }

    function bind() {
        var grid = $('integrationsGrid');
        if (grid) {
            grid.addEventListener('click', function (event) {
                var button = event.target.closest('[data-int-action]');
                if (!button) return;
                var action = button.getAttribute('data-int-action');
                if (action === 'connect') connect(button.getAttribute('data-provider'));
                else if (action === 'permissions') {
                    var provider = state.providers.find(function (p) {
                        return p.connection && p.connection.id === button.getAttribute('data-id');
                    });
                    if (provider) openPermissions(provider);
                } else if (action === 'refresh') refreshToken(button.getAttribute('data-id'));
                else if (action === 'logs') showLogs(button.getAttribute('data-id'));
                else if (action === 'disconnect') disconnect(button.getAttribute('data-id'));
            });
        }

        var refresh = $('integrationsRefresh');
        if (refresh) refresh.addEventListener('click', load);

        var close = $('integrationModalClose');
        var cancel = $('integrationCancel');
        if (close) close.addEventListener('click', closeModal);
        if (cancel) cancel.addEventListener('click', closeModal);

        var form = $('integrationForm');
        if (form) form.addEventListener('submit', submitForm);

        var logsClose = $('integrationLogsClose');
        if (logsClose) {
            logsClose.addEventListener('click', function () {
                var panel = $('integrationLogsPanel');
                if (panel) panel.hidden = true;
            });
        }

        var hiddenProvider = $('integrationProvider');
        if (hiddenProvider) hiddenProvider.value = '';

        window.addEventListener('message', function (event) {
            if (event.origin !== window.location.origin) return;
            var data = event.data;
            if (!data || data.source !== 'chatbotai-integration') return;
            if (data.ok) {
                setStatus(data.message || 'Connected.', 'ok');
                load();
            } else {
                setStatus(data.message || 'Connection failed.', 'error');
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bind);
    } else {
        bind();
    }

    window.ChatBotIntegrations = { load: load, refresh: load };
})();
