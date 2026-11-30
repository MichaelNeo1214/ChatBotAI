/**
 * Custom AI assistants client (Sections 9.1–9.3, 26.1 "My Assistants").
 *
 * The drawer has three layers:
 *
 * - the library, with My Assistants / Featured / Recently Used views, search,
 *   category filter, favorites and star ratings;
 * - the detail panel, which shows the resolved prompt, greeting, starters and
 *   tool switches, and can start a chat or an agent run;
 * - the builder, which creates and edits an assistant with a live preview.
 *
 * The server owns visibility and tool availability. This module hides controls
 * it knows the account cannot use, but every action is still decided by the API.
 */

(function (global) {
    'use strict';

    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    var state = {
        view: 'mine',
        category: 'all',
        query: '',
        favoritesOnly: false,
        assistants: [],
        activeId: null,
        detail: null,
        editing: false,
        signedOut: false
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

    async function request(path, options) {
        var init = Object.assign({
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        }, options || {});
        var res = await fetch('/api' + path, init);
        if (res.status === 401) {
            state.signedOut = true;
            throw Object.assign(new Error('Sign in required'), { status: 401 });
        }
        if (!res.ok) throw await readError(res);
        return res.status === 204 ? null : res.json();
    }

    function jsonRequest(path, method, body) {
        return request(path, {
            method: method,
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(body || {})
        });
    }

    function note(message, kind) {
        var el = get('assistantNote');
        if (!el) return;
        el.textContent = message || '';
        el.setAttribute('data-kind', kind || '');
    }

    // -----------------------------------------------------------------------
    // Marketplace (Phase 4)
    // -----------------------------------------------------------------------

    async function loadMarketplace() {
        var panel = get('assistantMarketplacePanel');
        var list = get('marketplaceList');
        var empty = get('marketplaceEmpty');
        if (!panel || !list) return;
        panel.hidden = false;

        var search = get('marketplaceSearch');
        var category = get('marketplaceCategory');
        var params = new URLSearchParams();
        if (search && search.value.trim() !== '') params.set('q', search.value.trim());
        if (category && category.value && category.value !== 'all') params.set('category', category.value);

        list.innerHTML = '<li class="project-item is-static">Loading the marketplace…</li>';
        try {
            var body = await request('/assistants/marketplace' + (params.toString() ? '?' + params.toString() : ''));
            var items = body.items || [];
            if (empty) empty.hidden = items.length > 0;
            list.innerHTML = items.length ? items.map(function (item) {
                var icon = item.icon
                    ? '<span class="project-badge" style="--project-color:#8b5cf6">' + esc(String(item.icon).charAt(0).toUpperCase()) + '</span>'
                    : '<span class="project-badge" style="--project-color:#8b5cf6">' + esc(String(item.name || '?').charAt(0).toUpperCase()) + '</span>';
                return '<li class="project-item" data-marketplace-id="' + esc(item.id) + '">' + icon +
                    '<span class="project-item-text"><strong>' + esc(item.name) + '</strong>' +
                    '<small>' + esc(item.description || '') + '</small>' +
                    '<small>' + esc(item.category) + ' · ' + esc(item.author) + ' · ' + Number(item.installs || 0) + ' installs</small></span>' +
                    '<button class="btn" type="button" data-marketplace-install>Install</button></li>';
            }).join('') : '';
        } catch (error) {
            list.innerHTML = '<li class="project-item is-static">' + esc(error.message) + '</li>';
            if (empty) empty.hidden = true;
        }
    }

    async function installMarketplace(id) {
        try {
            var body = await request('/assistants/' + encodeURIComponent(id) + '/install', { method: 'POST' });
            note(body.created === false ? 'Already in your library.' : 'Installed into your library.', 'success');
            await loadLibrary();
        } catch (error) {
            note(error.message, 'error');
        }
    }

    // -----------------------------------------------------------------------
    // Library
    // -----------------------------------------------------------------------

    function queryString() {
        var params = new URLSearchParams();
        params.set('view', state.view);
        if (state.category && state.category !== 'all') params.set('category', state.category);
        if (state.query) params.set('q', state.query);
        if (state.favoritesOnly) params.set('favorites', '1');
        return params.toString();
    }

    async function loadLibrary() {
        try {
            var body = await request('/assistants?' + queryString());
            state.assistants = body.assistants || [];
        } catch (error) {
            state.assistants = [];
            if (error.status !== 401) note(error.message, 'error');
        }
        renderLibrary();
    }

    function stars(value) {
        var rounded = Math.round(Number(value) || 0);
        return '★★★★★'.slice(0, rounded) + '☆☆☆☆☆'.slice(0, 5 - rounded);
    }

    function renderLibrary() {
        var list = get('assistantsList');
        var empty = get('assistantsEmpty');
        if (!list) return;

        if (state.signedOut) {
            list.innerHTML = '<li class="project-item is-static">Sign in to use assistants.</li>';
            if (empty) empty.hidden = true;
            return;
        }
        if (state.assistants.length === 0) {
            list.innerHTML = '';
            if (empty) empty.hidden = false;
            return;
        }
        if (empty) empty.hidden = true;

        list.innerHTML = state.assistants.map(function (assistant) {
            var avatar = assistant.avatar_url
                ? '<img class="project-badge assistant-avatar" src="' + esc(assistant.avatar_url) + '" alt="">'
                : '<span class="project-badge" style="--project-color:#6366f1">' + esc(String(assistant.name || '?').charAt(0).toUpperCase()) + '</span>';
            var rating = Number(assistant.rating_count || 0) > 0
                ? '<small>' + stars(assistant.rating_avg) + ' · ' + Number(assistant.rating_count) + '</small>'
                : '<small>No ratings yet</small>';
            return '<li class="project-item' + (assistant.id === state.activeId ? ' active' : '') + '" data-assistant-id="' + esc(assistant.id) + '">' +
                avatar +
                '<span class="project-item-text">' +
                '<strong>' + esc(assistant.name) + (assistant.is_favorite ? ' ★' : '') + '</strong>' +
                '<small>' + esc(assistant.category) + ' · ' + esc(assistant.visibility) + ' · ' + Number(assistant.conversation_count || 0) + ' chats</small>' +
                rating +
                '</span>' +
                (assistant.can_edit ? '' : '<span class="task-badge">read-only</span>') +
                '</li>';
        }).join('');
    }

    async function openAssistant(id) {
        try {
            var body = await request('/assistants/' + encodeURIComponent(id));
            state.activeId = id;
            state.detail = body;
            renderDetail();
            renderLibrary();
        } catch (error) {
            note(error.message, 'error');
        }
    }

    function renderDetail() {
        var panel = get('assistantDetail');
        if (!panel || !state.detail) return;
        panel.hidden = false;

        var assistant = state.detail.assistant;
        if (get('assistantDetailName')) get('assistantDetailName').textContent = assistant.name;
        if (get('assistantDetailMeta')) {
            get('assistantDetailMeta').textContent = assistant.category + ' · ' + assistant.visibility +
                (assistant.is_builtin ? ' · built-in' : '');
        }
        if (get('assistantFavorite')) {
            get('assistantFavorite').textContent = assistant.is_favorite ? '★ Favorited' : '☆ Favorite';
        }
        if (get('assistantEdit')) get('assistantEdit').hidden = !assistant.can_edit;
        if (get('assistantDelete')) get('assistantDelete').hidden = !assistant.can_edit;

        var context = state.detail.context;
        var tools = (assistant.tools || []).filter(function (tool) { return tool.enabled; });
        var starters = (context && context.starters) || [];
        var body = get('assistantDetailBody');
        if (!body) return;

        body.innerHTML =
            (context && context.greeting ? '<p class="assistant-greeting">' + esc(context.greeting) + '</p>' : '') +
            (starters.length > 0
                ? '<div class="assistant-starters">' + starters.map(function (starter) {
                    return '<button class="assistant-starter" type="button" data-assistant-starter="' + esc(starter) + '">' + esc(starter) + '</button>';
                }).join('') + '</div>'
                : '') +
            '<h3 class="project-subhead">Instructions</h3>' +
            '<p class="project-instructions">' + esc(assistant.system_instruction || 'None set.') + '</p>' +
            '<h3 class="project-subhead">Tools</h3>' +
            (tools.length === 0
                ? '<p class="project-muted">No tools enabled; this assistant answers from its own knowledge.</p>'
                : '<div class="assistant-tool-pills">' + tools.map(function (tool) {
                    return '<span class="assistant-tool-pill" title="' + esc(tool.key) + '">' + esc(tool.name) +
                        (tool.requiresApproval ? ' · approval' : '') + '</span>';
                }).join('') + '</div>') +
            (assistant.knowledgeFiles && assistant.knowledgeFiles.length > 0
                ? '<h3 class="project-subhead">Knowledge base</h3><ul class="project-list">' +
                  assistant.knowledgeFiles.map(function (file) { return '<li class="project-row"><span>' + esc(file) + '</span></li>'; }).join('') + '</ul>'
                : '') +
            '<h3 class="project-subhead">Rate this assistant</h3>' +
            '<div class="assistant-rating" role="group" aria-label="Assistant rating">' +
            [1, 2, 3, 4, 5].map(function (value) {
                return '<button class="btn-link" type="button" data-assistant-rate="' + value + '" aria-label="Rate ' + value + ' of 5">' +
                    (assistant.my_rating >= value ? '★' : '☆') + '</button>';
            }).join('') +
            '</div>';

        var goal = get('assistantAgentGoal');
        if (goal && goal.value === '' && context) {
            goal.placeholder = 'e.g. ' + (starters[0] || 'Summarise this report and draw the process');
        }
    }

    function startFromStarter(text) {
        var input = get('chatInput');
        if (!input) return;
        input.value = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
    }

    // -----------------------------------------------------------------------
    // Builder
    // -----------------------------------------------------------------------

    function categoryOptions(selected) {
        return ['general', 'coding', 'study', 'writing', 'data_analyst', 'research', 'business']
            .map(function (value) {
                return '<option value="' + value + '"' + (value === selected ? ' selected' : '') + '>' + value + '</option>';
            }).join('');
    }

    function renderToolSwitches(selectedKeys) {
        var container = get('assistantTools');
        if (!container) return;
        var tools = (state.detail && state.detail.assistant && state.detail.assistant.tools) || [];
        if (tools.length === 0) {
            container.innerHTML = '<p class="project-muted">Tool list unavailable.</p>';
            return;
        }
        var selected = new Set(selectedKeys || []);
        container.innerHTML = tools.map(function (tool) {
            return '<label class="task-check assistant-tool-check">' +
                '<input type="checkbox" data-assistant-tool="' + esc(tool.key) + '"' +
                (selected.has(tool.key) ? ' checked' : '') +
                (tool.available ? '' : ' disabled') + '> ' + esc(tool.name) +
                (tool.available ? '' : ' <small>unavailable</small>') +
                '</label>';
        }).join('');
    }

    async function loadKnowledgeBases(selectedIds) {
        var select = get('assistantKnowledge');
        if (!select) return;
        var selected = new Set(selectedIds || []);
        try {
            var body = await request('/knowledge/bases');
            var bases = body.bases || body.knowledgeBases || [];
            select.innerHTML = bases.length === 0
                ? '<option value="" disabled>No knowledge bases yet</option>'
                : bases.map(function (base) {
                    return '<option value="' + esc(base.id) + '"' + (selected.has(base.id) ? ' selected' : '') + '>' + esc(base.name) + '</option>';
                }).join('');
        } catch (e) {
            select.innerHTML = '<option value="" disabled>Knowledge bases unavailable</option>';
        }
    }

    function showBuilder(assistant) {
        var form = get('assistantBuilder');
        if (!form) return;
        state.editing = !!assistant;
        form.hidden = false;

        var enabled = assistant ? (assistant.tools || []).filter(function (tool) { return tool.enabled; }).map(function (tool) { return tool.key; }) : [];
        if (get('assistantName')) get('assistantName').value = assistant ? assistant.name : '';
        if (get('assistantDescription')) get('assistantDescription').value = assistant ? (assistant.description || '') : '';
        if (get('assistantAvatar')) get('assistantAvatar').value = assistant ? (assistant.avatar_url || '') : '';
        if (get('assistantInstruction')) get('assistantInstruction').value = assistant ? (assistant.system_instruction || '') : '';
        if (get('assistantStyle')) get('assistantStyle').value = assistant ? (assistant.response_style || 'balanced') : 'balanced';
        if (get('assistantBuilderCategory')) {
            get('assistantBuilderCategory').innerHTML = categoryOptions(assistant ? assistant.category : 'general');
        }
        if (get('assistantPreferredModel')) get('assistantPreferredModel').value = assistant ? (assistant.preferred_model_id || '') : '';
        if (get('assistantGreeting')) get('assistantGreeting').value = assistant ? (assistant.greeting_message || '') : '';
        if (get('assistantStarters')) get('assistantStarters').value = assistant ? (assistant.conversation_starters || []).join('\n') : '';
        if (get('assistantVisibility')) get('assistantVisibility').value = assistant && assistant.visibility !== 'featured' ? assistant.visibility : 'private';
        if (get('assistantSave')) get('assistantSave').textContent = assistant ? 'Save changes' : 'Create assistant';

        if (state.detail && state.detail.assistant && state.detail.assistant.tools) {
            renderToolSwitches(enabled);
        } else {
            // The builder can be opened before any assistant was loaded; fetch
            // the registry payload once so the switches still appear.
            request('/tools').then(function (body) {
                state.builderTools = body.tools || [];
                var container = get('assistantTools');
                if (!container) return;
                container.innerHTML = state.builderTools.map(function (tool) {
                    return '<label class="task-check assistant-tool-check">' +
                        '<input type="checkbox" data-assistant-tool="' + esc(tool.key) + '"' +
                        (tool.available ? '' : ' disabled') + '> ' + esc(tool.name) + '</label>';
                }).join('');
            }).catch(function () { /* the note explains a failed save */ });
        }

        loadKnowledgeBases(assistant ? (assistant.knowledgeBaseIds || []) : []);
        updatePreview();
        note('', '');
    }

    function hideBuilder() {
        var form = get('assistantBuilder');
        if (form) form.hidden = true;
        state.editing = false;
    }

    function selectedToolKeys() {
        var inputs = document.querySelectorAll('[data-assistant-tool]');
        var keys = [];
        for (var i = 0; i < inputs.length; i += 1) {
            if (inputs[i].checked) keys.push(inputs[i].getAttribute('data-assistant-tool'));
        }
        return keys;
    }

    function updatePreview() {
        var el = get('assistantPreview');
        if (!el) return;
        var name = get('assistantName') ? get('assistantName').value.trim() : '';
        var greeting = get('assistantGreeting') ? get('assistantGreeting').value.trim() : '';
        var starters = get('assistantStarters') ? get('assistantStarters').value.split('\n').filter(Boolean).length : 0;
        var tools = selectedToolKeys();
        el.textContent = 'Preview: ' + (name || 'Untitled assistant') +
            ' · ' + tools.length + ' tools' +
            ' · ' + starters + ' starters' +
            (greeting ? ' · “' + greeting.slice(0, 80) + '”' : '');
    }

    async function saveAssistant(event) {
        if (event) event.preventDefault();
        var name = get('assistantName') ? get('assistantName').value.trim() : '';
        if (name === '') {
            note('An assistant name is required.', 'error');
            return;
        }

        var knowledgeSelect = get('assistantKnowledge');
        var knowledgeIds = [];
        if (knowledgeSelect) {
            for (var i = 0; i < knowledgeSelect.options.length; i += 1) {
                if (knowledgeSelect.options[i].selected && knowledgeSelect.options[i].value) {
                    knowledgeIds.push(knowledgeSelect.options[i].value);
                }
            }
        }

        var payload = {
            name: name,
            description: get('assistantDescription') ? get('assistantDescription').value.trim() : '',
            avatarUrl: get('assistantAvatar') ? get('assistantAvatar').value.trim() : '',
            systemInstruction: get('assistantInstruction') ? get('assistantInstruction').value.trim() : '',
            responseStyle: get('assistantStyle') ? get('assistantStyle').value : 'balanced',
            category: get('assistantBuilderCategory') ? get('assistantBuilderCategory').value : 'general',
            preferredModelId: get('assistantPreferredModel') ? get('assistantPreferredModel').value.trim() : '',
            greetingMessage: get('assistantGreeting') ? get('assistantGreeting').value.trim() : '',
            conversationStarters: get('assistantStarters')
                ? get('assistantStarters').value.split('\n').map(function (line) { return line.trim(); }).filter(Boolean)
                : [],
            visibility: get('assistantVisibility') ? get('assistantVisibility').value : 'private',
            tools: selectedToolKeys(),
            knowledgeBaseIds: knowledgeIds
        };

        try {
            var body;
            if (state.editing && state.activeId) {
                body = await jsonRequest('/assistants/' + encodeURIComponent(state.activeId), 'PATCH', payload);
            } else {
                body = await jsonRequest('/assistants', 'POST', payload);
                state.activeId = body.assistant.id;
            }
            hideBuilder();
            await loadLibrary();
            await openAssistant(state.activeId);
            note('Assistant saved.', 'ok');
        } catch (error) {
            note(error.message, 'error');
        }
    }

    // -----------------------------------------------------------------------
    // Actions
    // -----------------------------------------------------------------------

    async function startChat() {
        if (!state.activeId) return;
        try {
            var body = await jsonRequest('/assistants/' + encodeURIComponent(state.activeId) + '/chat', 'POST', {});
            var conversation = body.conversation;
            if (global.ChatBotChats && typeof global.ChatBotChats.setThread === 'function') {
                global.ChatBotChats.setThread(conversation.id);
            }
            close();
            if (global.ChatBotChat && typeof global.ChatBotChat.loadConversation === 'function') {
                await global.ChatBotChat.loadConversation(conversation.id);
            } else {
                global.location.assign('/c/' + encodeURIComponent(conversation.id));
                return;
            }
            showBanner(body);
        } catch (error) {
            note(error.message, 'error');
        }
    }

    function showBanner(payload) {
        var banner = get('assistantBanner');
        if (!banner || !payload.assistant) return;
        banner.hidden = false;
        if (get('assistantBannerName')) get('assistantBannerName').textContent = payload.assistant.name;
        if (get('assistantBannerText')) {
            get('assistantBannerText').textContent = payload.greeting || 'This chat follows the assistant’s instructions.';
        }
        var starters = get('assistantBannerStarters');
        if (starters) {
            starters.innerHTML = (payload.starters || []).map(function (starter) {
                return '<button class="assistant-starter" type="button" data-assistant-starter="' + esc(starter) + '">' + esc(starter) + '</button>';
            }).join('');
        }
    }

    async function duplicate() {
        if (!state.activeId) return;
        try {
            var body = await jsonRequest('/assistants/' + encodeURIComponent(state.activeId) + '/duplicate', 'POST', {});
            state.activeId = body.assistant.id;
            await loadLibrary();
            await openAssistant(state.activeId);
            note('A private copy was created.', 'ok');
        } catch (error) {
            note(error.message, 'error');
        }
    }

    async function remove() {
        if (!state.activeId) return;
        if (global.confirm && !global.confirm('Delete this assistant? Conversations it started are kept.')) return;
        try {
            await request('/assistants/' + encodeURIComponent(state.activeId), { method: 'DELETE' });
            state.activeId = null;
            state.detail = null;
            if (get('assistantDetail')) get('assistantDetail').hidden = true;
            await loadLibrary();
            note('Assistant deleted.', 'ok');
        } catch (error) {
            note(error.message, 'error');
        }
    }

    async function toggleFavorite() {
        if (!state.activeId || !state.detail) return;
        try {
            await jsonRequest('/assistants/' + encodeURIComponent(state.activeId) + '/favorite', 'POST', {
                favorite: !state.detail.assistant.is_favorite
            });
            await openAssistant(state.activeId);
        } catch (error) {
            note(error.message, 'error');
        }
    }

    async function rate(value) {
        if (!state.activeId) return;
        try {
            await jsonRequest('/assistants/' + encodeURIComponent(state.activeId) + '/rate', 'POST', { rating: value });
            await openAssistant(state.activeId);
            note('Thanks for the rating.', 'ok');
        } catch (error) {
            note(error.message, 'error');
        }
    }

    function runAgent() {
        var goal = get('assistantAgentGoal') ? get('assistantAgentGoal').value.trim() : '';
        if (goal === '') {
            note('Describe the task for the agent first.', 'error');
            return;
        }
        var tools = [];
        if (state.detail && state.detail.assistant) {
            tools = (state.detail.assistant.tools || []).filter(function (tool) {
                return tool.enabled && tool.available;
            }).map(function (tool) { return tool.key; });
        }
        close();
        if (global.ChatBotTools && typeof global.ChatBotTools.runAgent === 'function') {
            global.ChatBotTools.runAgent(goal, { assistantId: state.activeId, tools: tools });
        }
    }

    // -----------------------------------------------------------------------
    // Wiring
    // -----------------------------------------------------------------------

    function open() {
        var drawer = get('assistantsDrawer');
        if (!drawer) return;
        drawer.hidden = false;
        var title = get('assistantsDrawerTitle');
        if (title) title.textContent = 'My Assistants';
        loadLibrary();
        if (state.activeId) openAssistant(state.activeId);
    }

    function close() {
        var drawer = get('assistantsDrawer');
        if (drawer) drawer.hidden = true;
    }

    function on(id, event, action) {
        var el = get(id);
        if (el) el.addEventListener(event, action);
    }

    function install() {
        on('wsAssistants', 'click', function () {
            var drawer = get('assistantsDrawer');
            if (drawer && !drawer.hidden) close();
            else open();
        });
        on('assistantsClose', 'click', close);
        on('assistantNew', 'click', function () { showBuilder(null); });
        on('assistantCancel', 'click', function () { hideBuilder(); });
        on('assistantFavorite', 'click', toggleFavorite);
        on('assistantDuplicate', 'click', duplicate);
        on('assistantStart', 'click', startChat);
        on('assistantDelete', 'click', remove);
        on('assistantEdit', 'click', function () { if (state.detail) showBuilder(state.detail.assistant); });
        on('assistantRunAgent', 'click', runAgent);
        on('assistantAgentHistory', 'click', function () {
            close();
            if (global.ChatBotTools && typeof global.ChatBotTools.showAgentLogs === 'function') {
                global.ChatBotTools.showAgentLogs();
            }
        });
        on('assistantBannerClose', 'click', function () {
            var banner = get('assistantBanner');
            if (banner) banner.hidden = true;
        });

        var form = get('assistantBuilder');
        if (form) form.addEventListener('submit', saveAssistant);

        on('assistantMarketplace', 'click', loadMarketplace);
        on('marketplaceClose', 'click', function () {
            var panel = get('assistantMarketplacePanel');
            if (panel) panel.hidden = true;
        });

        var marketplaceSearch = get('marketplaceSearch');
        if (marketplaceSearch) {
            var marketplaceTimer = null;
            marketplaceSearch.addEventListener('input', function () {
                clearTimeout(marketplaceTimer);
                marketplaceTimer = setTimeout(loadMarketplace, 200);
            });
        }
        var marketplaceCategory = get('marketplaceCategory');
        if (marketplaceCategory) marketplaceCategory.addEventListener('change', loadMarketplace);

        var marketplaceList = get('marketplaceList');
        if (marketplaceList) {
            marketplaceList.addEventListener('click', function (event) {
                var button = event.target.closest('[data-marketplace-install]');
                var item = event.target.closest('[data-marketplace-id]');
                if (!button || !item) return;
                installMarketplace(item.getAttribute('data-marketplace-id'));
            });
        }

        var search = get('assistantSearch');
        if (search) {
            var timer = null;
            search.addEventListener('input', function () {
                state.query = search.value.trim();
                clearTimeout(timer);
                timer = setTimeout(loadLibrary, 200);
            });
        }

        var category = get('assistantCategory');
        if (category) {
            category.addEventListener('change', function () {
                state.category = category.value;
                loadLibrary();
            });
        }

        var favorites = get('assistantFavoritesOnly');
        if (favorites) {
            favorites.addEventListener('change', function () {
                state.favoritesOnly = favorites.checked;
                loadLibrary();
            });
        }

        var tabs = document.querySelectorAll('[data-assistant-view]');
        for (var i = 0; i < tabs.length; i += 1) {
            tabs[i].addEventListener('click', function (event) {
                state.view = event.currentTarget.getAttribute('data-assistant-view') || 'mine';
                for (var j = 0; j < tabs.length; j += 1) {
                    var active = tabs[j].getAttribute('data-assistant-view') === state.view;
                    tabs[j].classList.toggle('active', active);
                    tabs[j].setAttribute('aria-selected', active ? 'true' : 'false');
                }
                loadLibrary();
            });
        }

        var list = get('assistantsList');
        if (list) {
            list.addEventListener('click', function (event) {
                var item = event.target.closest('[data-assistant-id]');
                if (item) openAssistant(item.getAttribute('data-assistant-id'));
            });
        }

        var detail = get('assistantDetail');
        if (detail) {
            detail.addEventListener('click', function (event) {
                var starter = event.target.closest('[data-assistant-starter]');
                if (starter) {
                    startFromStarter(starter.getAttribute('data-assistant-starter') || '');
                    return;
                }
                var rating = event.target.closest('[data-assistant-rate]');
                if (rating) rate(Number(rating.getAttribute('data-assistant-rate')));
            });
        }

        var banner = get('assistantBanner');
        if (banner) {
            banner.addEventListener('click', function (event) {
                var starter = event.target.closest('[data-assistant-starter]');
                if (starter) startFromStarter(starter.getAttribute('data-assistant-starter') || '');
            });
        }

        var builder = get('assistantBuilder');
        if (builder) {
            builder.addEventListener('input', updatePreview);
            builder.addEventListener('change', updatePreview);
        }

        document.addEventListener('keydown', function (event) {
            if (event.key === 'Escape') close();
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', install);
    } else {
        install();
    }

    global.ChatBotAssistants = {
        open: open,
        close: close,
        refresh: loadLibrary,
        currentId: function () { return state.activeId; },
        showBanner: showBanner
    };
})(window);
