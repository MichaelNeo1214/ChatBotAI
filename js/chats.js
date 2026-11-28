/**
 * Message-tree chat engine client.
 *
 * Talks to the `/api/chats` and `/api/models` routes when this origin serves
 * them (the Express app does; the serverless deployment may not), and degrades
 * to a no-op otherwise so the rest of the app keeps working unchanged.
 *
 * Everything here is additive: markup lives in index.html, styling in
 * css/style.css, and `js/script.js` opts in by calling `canStream()` before it
 * falls back to the legacy `POST /api/chat` transport.
 */
(function () {
    'use strict';

    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    var API = '/api';

    var state = {
        available: null, // null = not probed yet
        models: [],
        selection: null,
        threadId: null,
        temporary: false,
        lastTurn: null
    };

    function get(id) {
        return document.getElementById(id);
    }

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    async function readError(res) {
        var message = 'Request failed (' + res.status + ')';
        var code = '';
        try {
            var body = await res.json();
            if (body && body.error) {
                message = body.error.message || message;
                code = body.error.code || '';
            }
        } catch (e) { /* a non-JSON error body */ }
        var error = new Error(message);
        if (code) error.code = code;
        error.status = res.status;
        return error;
    }

    // ---------------------------------------------------------------------
    // Availability
    // ---------------------------------------------------------------------

    /** True when this origin serves the tree engine. Probed once. */
    async function probe() {
        if (state.available !== null) return state.available;
        try {
            var res = await fetch(API + '/chats?limit=1', {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' }
            });
            state.available = res.ok;
        } catch (e) {
            state.available = false;
        }
        return state.available;
    }

    function isAvailable() {
        return state.available === true;
    }

    /** True when a catalog model is selected, so turns must use the new engine. */
    function canStream() {
        return isAvailable() && state.selection !== null;
    }

    function selection() {
        return state.selection;
    }

    function threadId() {
        return state.threadId;
    }

    // ---------------------------------------------------------------------
    // Model catalog
    // ---------------------------------------------------------------------

    async function loadModels() {
        if (!(await probe())) return [];
        try {
            var res = await fetch(API + '/models', {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' }
            });
            if (!res.ok) return [];
            var data = await res.json();
            state.models = Array.isArray(data.models) ? data.models : [];
        } catch (e) {
            state.models = [];
        }
        renderModelMenu();
        return state.models;
    }

    function badgeFor(model) {
        return model.credential_source === 'platform_free'
            ? '<span class="model-badge free">Free</span>'
            : '<span class="model-badge byok" title="Uses your own stored key">BYOK</span>';
    }

    function optionMarkup(model) {
        var disabled = model.key_enabled === false;
        var desc = model.credential_source === 'platform_free'
            ? 'Platform key · daily limit'
            : (model.provider_slug || 'your provider') + (model.key_hint ? ' · ' + model.key_hint : '');
        return '<button class="model-option catalog-option' + (disabled ? ' disabled' : '') + '"'
            + ' type="button" data-catalog="' + esc(model.id) + '"'
            + (disabled ? ' disabled aria-disabled="true"' : '')
            + '>'
            + '<span class="model-check"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>'
            + '<span class="model-name">' + esc(model.display_name) + badgeFor(model) + '</span>'
            + '<span class="model-desc">' + esc(desc) + '</span>'
            + '</button>';
    }

    function renderModelMenu() {
        var menu = get('modelDropdown');
        if (!menu || state.models.length === 0) return;

        var existing = menu.querySelector('.catalog-group');
        if (existing) existing.remove();

        var platform = state.models.filter(function (m) { return m.credential_source === 'platform_free'; });
        var byok = state.models.filter(function (m) { return m.credential_source === 'user_byok'; });

        var group = document.createElement('div');
        group.className = 'catalog-group';

        if (platform.length > 0) {
            group.insertAdjacentHTML('beforeend', '<div class="model-group-label">Platform free</div>');
            platform.forEach(function (model) {
                group.insertAdjacentHTML('beforeend', optionMarkup(model));
            });
        }
        if (byok.length > 0) {
            group.insertAdjacentHTML('beforeend', '<div class="model-group-label">Your keys</div>');
            byok.forEach(function (model) {
                group.insertAdjacentHTML('beforeend', optionMarkup(model));
            });
        }

        // Catalog entries come first: they are the models the new engine can run.
        menu.insertBefore(group, menu.firstChild);

        group.addEventListener('click', function (event) {
            var button = event.target.closest('[data-catalog]');
            if (!button || button.disabled) return;
            var model = state.models.filter(function (m) { return m.id === button.getAttribute('data-catalog'); })[0];
            if (!model) return;
            selectModel(model);
        });
    }

    function selectModel(model) {
        state.selection = model;
        var label = get('currentModel');
        if (label) label.textContent = model.display_name;

        var menu = get('modelDropdown');
        if (menu) {
            menu.querySelectorAll('.model-option').forEach(function (option) {
                option.classList.toggle('active', option.getAttribute('data-catalog') === model.id);
            });
            menu.hidden = true;
        }
        var wrap = get('btnModelDropdown');
        if (wrap && wrap.parentElement) wrap.parentElement.classList.remove('open');

        document.dispatchEvent(new CustomEvent('chatbot:catalog-model', {
            detail: {
                catalogId: model.id,
                label: model.display_name,
                credentialSource: model.credential_source
            }
        }));
    }

    /** Clears the catalog selection when a legacy picker option is chosen. */
    function clearSelection() {
        if (state.selection === null) return;
        state.selection = null;
        var menu = get('modelDropdown');
        if (menu) {
            menu.querySelectorAll('.catalog-option').forEach(function (option) {
                option.classList.remove('active');
            });
        }
    }

    // ---------------------------------------------------------------------
    // Streaming
    // ---------------------------------------------------------------------

    async function ensureThread(payload) {
        if (state.threadId) return state.threadId;
        var res = await fetch(API + '/chats', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        if (!res.ok) throw await readError(res);
        var data = await res.json();
        state.threadId = data.conversation.id;
        return state.threadId;
    }

    function parseSseFrame(event, data, sink) {
        if (!data || data === '[DONE]') return;
        var parsed;
        try {
            parsed = JSON.parse(data);
        } catch (e) {
            return;
        }
        if (event === 'meta') {
            if (parsed.conversationId) sink.conversationId = parsed.conversationId;
            if (parsed.messageId) sink.messageId = parsed.messageId;
            if (parsed.userMessageId) sink.userMessageId = parsed.userMessageId;
        } else if (event === 'delta') {
            if (typeof parsed.text === 'string' && parsed.text !== '') {
                sink.content += parsed.text;
                sink.onDelta(parsed.text);
            }
        } else if (event === 'done') {
            if (typeof parsed.content === 'string') sink.content = parsed.content;
            sink.status = parsed.status || 'completed';
        } else if (event === 'error') {
            var error = new Error(parsed.message || 'The assistant failed to finish this response.');
            error.code = parsed.code || 'upstream_error';
            sink.error = error;
        }
    }

    async function readStream(res, onDelta) {
        if (!res.body) throw new Error('Streaming is not supported by this browser.');
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var sink = { conversationId: null, messageId: null, userMessageId: null, content: '', status: 'completed', error: null, onDelta: onDelta };
        var buffer = '';
        var event = '';
        var data = [];

        function dispatch() {
            if (data.length === 0 && event === '') return;
            parseSseFrame(event, data.join('\n'), sink);
            event = '';
            data = [];
        }

        function feed(line) {
            if (line === '') { dispatch(); return; }
            if (line.charAt(0) === ':') return;
            var colon = line.indexOf(':');
            var field = colon === -1 ? line : line.slice(0, colon);
            var value = colon === -1 ? '' : line.slice(colon + 1);
            if (value.charAt(0) === ' ') value = value.slice(1);
            if (field === 'event') event = value;
            else if (field === 'data') data.push(value);
        }

        try {
            for (;;) {
                var step = await reader.read();
                if (step.done) break;
                buffer += decoder.decode(step.value, { stream: true });
                var newline;
                while ((newline = buffer.indexOf('\n')) !== -1) {
                    var line = buffer.slice(0, newline);
                    buffer = buffer.slice(newline + 1);
                    if (line.charAt(line.length - 1) === '\r') line = line.slice(0, -1);
                    feed(line);
                }
            }
            buffer += decoder.decode();
            if (buffer !== '') feed(buffer.replace(/\r$/, ''));
            feed('');
        } finally {
            if (typeof reader.releaseLock === 'function') reader.releaseLock();
        }

        if (sink.error) {
            sink.error.partial = sink.content;
            sink.error.messageId = sink.messageId;
            throw sink.error;
        }
        return sink;
    }

    /**
     * Sends one turn through the tree engine.
     *
     * `intent` selects the endpoint: a normal turn, a regenerate of a specific
     * answer, a continuation, or an edit-and-resend.
     */
    async function streamTurn(options) {
        var intent = options.intent || 'send';
        var thread = options.conversationId || state.threadId;

        if (!thread) {
            thread = await ensureThread({
                ...(options.title ? { title: String(options.title).slice(0, 120) } : {}),
                ...(state.temporary ? { temporary: true } : {})
            });
        }
        state.threadId = thread;

        var path = '/chats/' + encodeURIComponent(thread);
        var body = {};

        if (intent === 'send') {
            path += '/messages';
            body.message = options.message;
            if (options.parentMessageId) body.parentMessageId = options.parentMessageId;
        } else if (intent === 'regenerate') {
            path += '/regenerate';
            if (options.messageId) body.messageId = options.messageId;
        } else if (intent === 'continue') {
            path += '/continue';
            if (options.messageId) body.messageId = options.messageId;
        } else if (intent === 'resend') {
            path += '/messages/' + encodeURIComponent(options.messageId) + '/resend';
            body.message = options.message;
        }

        if (state.selection) body.model = state.selection.id;
        if (options.parameters && Object.keys(options.parameters).length > 0) {
            body.parameters = options.parameters;
        }
        if (options.attachments) body.attachments = options.attachments;

        var res;
        try {
            res = await fetch(API + path, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: options.signal
            });
        } catch (e) {
            if (e && e.name === 'AbortError') throw e;
            throw new Error('Cannot reach the server (' + ((e && e.message) || 'network error') + ').');
        }

        if (!res.ok) throw await readError(res);

        var sink = await readStream(res, options.onDelta || function () {});
        var turn = {
            conversationId: sink.conversationId || thread,
            messageId: sink.messageId,
            userMessageId: sink.userMessageId,
            content: sink.content,
            status: sink.status
        };
        state.lastTurn = turn;
        return turn;
    }

    async function regenerate(options) {
        var messageId = options && options.messageId ? options.messageId : (state.lastTurn && state.lastTurn.messageId);
        return streamTurn({
            intent: 'regenerate',
            conversationId: options && options.conversationId,
            messageId: messageId,
            onDelta: options && options.onDelta,
            signal: options && options.signal
        });
    }

    async function continueAnswer(options) {
        return streamTurn({
            intent: 'continue',
            conversationId: options && options.conversationId,
            messageId: options && options.messageId,
            onDelta: options && options.onDelta,
            signal: options && options.signal
        });
    }

    // ---------------------------------------------------------------------
    // Branch switcher
    // ---------------------------------------------------------------------

    async function branchInfo(thread, messageId) {
        var res = await fetch(API + '/chats/' + encodeURIComponent(thread) + '/branches/' + encodeURIComponent(messageId), {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    async function switchBranch(thread, messageId) {
        var res = await fetch(API + '/chats/' + encodeURIComponent(thread) + '/branch', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messageId: messageId })
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    /**
     * Adds the `< 1/N >` switcher and Continue control to an assistant bubble.
     *
     * Switching shows the sibling's answer in place and drops any bubbles that
     * followed it, because they belong to the branch that was left behind.
     */
    async function decorate(bubble, turn) {
        if (!bubble || !turn || !turn.messageId || !isAvailable()) return;
        var thread = turn.conversationId || state.threadId;
        if (!thread) return;

        var body = bubble.querySelector('.message-body');
        if (!body || body.querySelector('.branch-switcher')) return;

        var info;
        try {
            info = await branchInfo(thread, turn.messageId);
        } catch (e) {
            return;
        }
        if (!info || !info.count || info.count < 2) return;

        var bar = document.createElement('div');
        bar.className = 'branch-switcher';
        bar.setAttribute('role', 'group');
        bar.setAttribute('aria-label', 'Response branch');
        bar.innerHTML = '<button class="branch-btn" type="button" data-branch="prev" aria-label="Previous response">\u2039</button>'
            + '<span class="branch-count">' + info.index + '/' + info.count + '</span>'
            + '<button class="branch-btn" type="button" data-branch="next" aria-label="Next response">\u203a</button>';

        var actions = body.querySelector('.message-actions');
        body.insertBefore(bar, actions || null);

        var index = info.index - 1;
        var siblings = info.siblings || [];

        async function move(delta) {
            var next = index + delta;
            if (next < 0 || next >= siblings.length) return;
            var sibling = siblings[next];
            try {
                await switchBranch(thread, sibling.id);
            } catch (e) {
                return;
            }
            index = next;
            var count = bar.querySelector('.branch-count');
            if (count) count.textContent = (index + 1) + '/' + info.count;

            var text = bubble.querySelector('.message-text');
            if (text) text.textContent = sibling.content;
            bubble.__sourceText = sibling.content;
            turn.messageId = sibling.id;

            // Everything after this answer belonged to the branch just left.
            var wrapper = get('messagesWrapper');
            if (wrapper) {
                var children = Array.prototype.slice.call(wrapper.children);
                var position = children.indexOf(bubble);
                if (position !== -1) {
                    children.slice(position + 1).forEach(function (node) { node.remove(); });
                }
            }
        }

        bar.addEventListener('click', function (event) {
            var button = event.target.closest('[data-branch]');
            if (!button) return;
            move(button.getAttribute('data-branch') === 'next' ? 1 : -1);
        });
    }

    // ---------------------------------------------------------------------
    // Temporary chat
    // ---------------------------------------------------------------------

    function setTemporary(on) {
        state.temporary = !!on;
        var banner = get('tempBanner');
        if (banner) banner.hidden = !state.temporary;
        var button = get('btnTempChat');
        if (button) button.setAttribute('aria-pressed', state.temporary ? 'true' : 'false');
        document.body.classList.toggle('temporary-chat', state.temporary);
    }

    // ---------------------------------------------------------------------
    // Share and export
    // ---------------------------------------------------------------------

    function openDialog() {
        var dialog = get('shareDialog');
        if (!dialog) return;
        dialog.hidden = false;
        var result = get('shareResult');
        if (result) result.hidden = true;
        var picker = get('shareMessagePicker');
        if (picker) {
            picker.hidden = true;
            picker.innerHTML = '';
        }
        loadShareLinks();
    }

    // ---------------------------------------------------------------------
    // Share links: create, list, revoke (Section 16)
    // ---------------------------------------------------------------------

    function shareStatus(message, kind) {
        var status = get('shareStatus');
        if (!status) return;
        status.textContent = message || '';
        status.setAttribute('data-kind', kind || '');
    }

    async function loadShareLinks() {
        var list = get('shareLinks');
        var empty = get('shareLinksEmpty');
        if (!list) return;
        try {
            var res = await fetch(API + '/shares', {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' }
            });
            if (!res.ok) throw await readError(res);
            var body = await res.json();
            var shares = (body.shares || []).filter(function (share) {
                return !state.threadId || share.conversation_id === state.threadId;
            });
            if (shares.length === 0) {
                list.innerHTML = '';
                if (empty) empty.hidden = false;
                return;
            }
            if (empty) empty.hidden = true;
            list.innerHTML = shares.map(function (share) {
                return '<li class="share-link-item">' +
                    '<span class="share-link-type">' + share.type + '</span>' +
                    '<span class="share-link-token">' + share.token.slice(0, 8) + '…</span>' +
                    (share.expires_at ? '<span class="share-link-expiry">expires ' + share.expires_at + '</span>' : '') +
                    '<button class="btn-link danger" type="button" data-revoke-token="' + share.token + '">Revoke</button>' +
                    '</li>';
            }).join('');
        } catch (e) {
            if (empty) empty.hidden = false;
        }
    }

    async function revokeLink(token) {
        try {
            var res = await fetch(API + '/shares/' + encodeURIComponent(token), {
                method: 'DELETE',
                credentials: 'same-origin'
            });
            if (!res.ok && res.status !== 404) throw await readError(res);
            await loadShareLinks();
            shareStatus('Link revoked.', 'ok');
        } catch (error) {
            shareStatus(error.message, 'error');
        }
    }

    /** Loads the thread's messages so a selection can be shared on its own. */
    async function loadShareMessagePicker() {
        var picker = get('shareMessagePicker');
        if (!picker) return;
        if (!state.threadId) {
            picker.hidden = true;
            return;
        }
        try {
            var res = await fetch(API + '/chats/' + encodeURIComponent(state.threadId), {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' }
            });
            if (!res.ok) throw await readError(res);
            var body = await res.json();
            var messages = (body.messages || []).slice(-30);
            picker.innerHTML = messages.map(function (message) {
                var snippet = String(message.content || '').replace(/\s+/g, ' ').slice(0, 70);
                return '<label class="share-message-option"><input type="checkbox" value="' +
                    message.id + '"> <strong>' + message.role + '</strong>: ' + snippet + '</label>';
            }).join('') || '<p class="setting-desc">This conversation has no messages yet.</p>';
            picker.hidden = false;
        } catch (error) {
            picker.hidden = true;
            shareStatus(error.message, 'error');
        }
    }

    function selectedMessageIds() {
        var picker = get('shareMessagePicker');
        if (!picker) return [];
        return Array.prototype.slice.call(picker.querySelectorAll('input[type="checkbox"]:checked'))
            .map(function (input) { return input.value; });
    }

    function closeDialog() {
        var dialog = get('shareDialog');
        if (dialog) dialog.hidden = true;
    }

    async function createShare() {
        var thread = state.threadId;
        if (!thread) {
            shareStatus('Open a conversation first.', 'error');
            return;
        }

        var visibility = get('shareVisibility');
        var password = get('sharePassword');
        var selectedOnly = get('shareSelectedOnly');
        var payload = {
            type: selectedOnly && selectedOnly.checked ? 'messages' : 'conversation',
            conversationId: thread,
            visibility: visibility && visibility.value === 'password_protected'
                ? 'password_protected'
                : 'public',
            redactPii: get('shareRedactPii') ? get('shareRedactPii').checked : true
        };

        if (payload.visibility === 'password_protected') {
            var value = password ? String(password.value || '') : '';
            if (value.length < 4) {
                shareStatus('A password of at least 4 characters is required.', 'error');
                return;
            }
            payload.password = value;
        }

        var expiry = get('shareExpiry');
        if (expiry && expiry.value !== '') payload.expiresInHours = Number(expiry.value);

        if (payload.type === 'messages') {
            var ids = selectedMessageIds();
            if (ids.length === 0) {
                shareStatus('Tick at least one message below.', 'error');
                return;
            }
            payload.messageIds = ids;
        }

        try {
            var res = await fetch(API + '/shares', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify(payload)
            });
            if (!res.ok) throw await readError(res);
            var data = await res.json();
            var url = window.location.origin + (data.url || '/share/' + data.share.token);
            var link = get('shareLink');
            if (link) link.value = url;
            var result = get('shareResult');
            if (result) result.hidden = false;
            shareStatus(
                payload.type === 'messages'
                    ? 'Link created for the selected messages.'
                    : 'Link created. Anyone with it can read this conversation.',
                'ok'
            );
            await loadShareLinks();
        } catch (error) {
            shareStatus(error.message, 'error');
        }
    }

    async function forkThread(conversationId) {
        var thread = conversationId || state.threadId;
        if (!thread) return null;
        var res = await fetch(API + '/chats/' + encodeURIComponent(thread) + '/fork', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        var data = await res.json();
        return data.conversation;
    }

    function exportUrl(format, conversationId) {
        var thread = conversationId || state.threadId;
        if (!thread) return '';
        if (format === 'attachments') {
            return API + '/chats/' + encodeURIComponent(thread) + '/attachments';
        }
        return API + '/chats/' + encodeURIComponent(thread) + '/export?format=' + encodeURIComponent(format);
    }

    // ---------------------------------------------------------------------
    // Wiring
    // ---------------------------------------------------------------------

    function init() {
        probe().then(function (ok) {
            if (ok) loadModels();
        });

        var collapse = get('btnCollapseSidebar');
        if (collapse) {
            collapse.addEventListener('click', function () {
                var sidebar = get('sidebar');
                if (!sidebar) return;
                // Reuses the existing collapsed state, so the fixed toggle at the
                // top-left (and the mobile drawer) keep working unchanged.
                var collapsed = sidebar.classList.toggle('collapsed');
                collapse.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
            });
        }

        var temp = get('btnTempChat');
        if (temp) {
            temp.addEventListener('click', function () {
                setTemporary(!state.temporary);
                if (state.temporary) state.threadId = null;
            });
        }

        var exitTemp = get('btnExitTemp');
        if (exitTemp) {
            exitTemp.addEventListener('click', function () {
                setTemporary(false);
            });
        }

        var shareBtn = get('btnShareChat');
        if (shareBtn) {
            shareBtn.addEventListener('click', function (event) {
                event.stopPropagation();
                openDialog();
            });
        }

        var closeShare = get('shareDialogClose');
        if (closeShare) closeShare.addEventListener('click', closeDialog);

        var createBtn = get('shareCreate');
        if (createBtn) {
            createBtn.addEventListener('click', function (event) {
                event.preventDefault();
                createShare();
            });
        }

        var selectedOnly = get('shareSelectedOnly');
        if (selectedOnly) {
            selectedOnly.addEventListener('change', function () {
                if (selectedOnly.checked) loadShareMessagePicker();
                else {
                    var picker = get('shareMessagePicker');
                    if (picker) picker.hidden = true;
                }
            });
        }

        var linksList = get('shareLinks');
        if (linksList) {
            linksList.addEventListener('click', function (event) {
                var button = event.target.closest('[data-revoke-token]');
                if (button) revokeLink(button.getAttribute('data-revoke-token'));
            });
        }

        var copyBtn = get('shareCopy');
        if (copyBtn) {
            copyBtn.addEventListener('click', function () {
                var link = get('shareLink');
                if (!link || !link.value) return;
                navigator.clipboard.writeText(link.value).then(function () {
                    copyBtn.textContent = 'Copied';
                    setTimeout(function () { copyBtn.textContent = 'Copy link'; }, 1500);
                });
            });
        }

        var exportBtn = get('btnExportMenu');
        if (exportBtn) {
            exportBtn.addEventListener('click', function (event) {
                event.stopPropagation();
                var menu = get('exportMenu');
                if (menu) menu.hidden = !menu.hidden;
            });
        }

        var exportMenu = get('exportMenu');
        if (exportMenu) {
            exportMenu.addEventListener('click', function (event) {
                var button = event.target.closest('[data-export]');
                if (!button) return;
                var url = exportUrl(button.getAttribute('data-export'));
                if (url) window.location.href = url;
                exportMenu.hidden = true;
            });
        }

        var forkBtn = get('btnForkChat');
        if (forkBtn) {
            forkBtn.addEventListener('click', function () {
                forkThread().catch(function () { /* nothing to fork yet */ });
            });
        }

        // Picking a legacy picker option clears the catalog selection, so the
        // legacy transport is used again.
        var menu = get('modelDropdown');
        if (menu) {
            menu.addEventListener('click', function (event) {
                var option = event.target.closest('.model-option');
                if (!option || option.hasAttribute('data-catalog')) return;
                clearSelection();
            });
        }

        document.addEventListener('click', function (event) {
            var exportMenuEl = get('exportMenu');
            if (exportMenuEl && !exportMenuEl.hidden) {
                if (!event.target.closest('#exportMenu') && !event.target.closest('#btnExportMenu')) {
                    exportMenuEl.hidden = true;
                }
            }
            var dialog = get('shareDialog');
            if (dialog && !dialog.hidden && event.target === dialog) closeDialog();
        });
    }

    window.ChatBotChats = {
        probe: probe,
        isAvailable: isAvailable,
        canStream: canStream,
        loadModels: loadModels,
        models: function () { return state.models; },
        selection: selection,
        selectModel: selectModel,
        clearSelection: clearSelection,
        streamTurn: streamTurn,
        regenerate: regenerate,
        continueAnswer: continueAnswer,
        decorate: decorate,
        branchInfo: branchInfo,
        switchBranch: switchBranch,
        setTemporary: setTemporary,
        isTemporary: function () { return state.temporary; },
        openShareDialog: openDialog,
        closeShareDialog: closeDialog,
        forkThread: forkThread,
        exportUrl: exportUrl,
        setThread: function (id) { state.threadId = id || null; },
        threadId: threadId,
        init: init
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
