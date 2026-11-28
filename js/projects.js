/**
 * Projects, workspaces and collaboration client (Sections 10.1–10.3).
 *
 * One drawer with three layers:
 *
 * - the workspace switcher, which scopes the project list;
 * - the project list, with search, favourites and the archive filter;
 * - the project detail, tabbed into Chats, Files, Instructions & Memory,
 *   Members & Permissions and Activity.
 *
 * The server owns every permission decision. This module hides controls a
 * read_only member may not use, but a hidden button is not the guard: the API
 * answers 403 regardless, and that response is shown.
 */

(function (global) {
    'use strict';

    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    var API = '/api';
    var COLORS = ['#e5484d', '#f5a524', '#22a060', '#3b82f6', '#8b5cf6', '#ec4899'];

    var state = {
        workspaces: [],
        workspaceId: '',
        projects: [],
        activeId: null,
        detail: null,
        role: null,
        tab: 'chats',
        editing: false,
        query: '',
        favoritesOnly: false,
        includeArchived: false,
        sort: 'newest',
        collections: [],
        collectionId: null,
        collectionItems: [],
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
        var res = await fetch(API + path, init);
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
        var el = get('projectNote');
        if (!el) return;
        el.textContent = message || '';
        el.setAttribute('data-kind', kind || '');
    }

    // -----------------------------------------------------------------------
    // Workspaces
    // -----------------------------------------------------------------------

    async function loadWorkspaces() {
        try {
            var body = await request('/workspaces');
            state.workspaces = body.workspaces || [];
            if (state.workspaceId === '' && state.workspaces.length > 0) {
                var preferred = state.workspaces.filter(function (workspace) { return workspace.is_default; })[0];
                state.workspaceId = (preferred || state.workspaces[0]).id;
            }
        } catch (e) {
            state.workspaces = [];
        }
        renderWorkspaces();
    }

    function renderWorkspaces() {
        var select = get('workspaceSelect');
        if (!select) return;
        select.innerHTML = state.workspaces.map(function (workspace) {
            return '<option value="' + esc(workspace.id) + '">' + esc(workspace.name) + '</option>';
        }).join('');
        if (state.workspaceId) select.value = state.workspaceId;
    }

    async function createWorkspace() {
        var name = global.prompt ? global.prompt('Workspace name') : '';
        if (!name || name.trim() === '') return;
        try {
            var body = await jsonRequest('/workspaces', 'POST', { name: name.trim() });
            state.workspaceId = body.workspace.id;
            await loadWorkspaces();
            await loadProjects();
            note('Workspace created.', 'ok');
        } catch (error) {
            note(error.message, 'error');
        }
    }

    // -----------------------------------------------------------------------
    // Project list
    // -----------------------------------------------------------------------

    function projectQuery() {
        var params = new URLSearchParams();
        if (state.workspaceId) params.set('workspaceId', state.workspaceId);
        if (state.query) params.set('q', state.query);
        if (state.favoritesOnly) params.set('favorites', '1');
        if (state.includeArchived) params.set('archived', '1');
        if (state.sort) params.set('sort', state.sort);
        return params.toString();
    }

    async function loadProjects() {
        try {
            var body = await request('/projects?' + projectQuery());
            state.projects = body.projects || [];
        } catch (error) {
            state.projects = [];
            if (error.status !== 401) note(error.message, 'error');
        }
        renderProjects();
    }

    function colorOf(project) {
        return project.color || COLORS[0];
    }

    function renderProjects() {
        var list = get('projectsList');
        var empty = get('projectsEmpty');
        if (!list) return;
        if (state.signedOut) {
            list.innerHTML = '<li class="project-item is-static">Sign in to use projects.</li>';
            if (empty) empty.hidden = true;
            return;
        }
        if (state.projects.length === 0) {
            list.innerHTML = '';
            if (empty) empty.hidden = false;
            return;
        }
        if (empty) empty.hidden = true;
        list.innerHTML = state.projects.map(function (project) {
            var badge = project.icon ? esc(project.icon) : esc(String(project.name || '?').charAt(0).toUpperCase());
            return '' +
                '<li class="project-item' + (project.id === state.activeId ? ' active' : '') + '" data-project-id="' + esc(project.id) + '">' +
                '<span class="project-badge" style="--project-color:' + esc(colorOf(project)) + '">' + badge + '</span>' +
                '<span class="project-item-text">' +
                '<strong>' + esc(project.name) + '</strong>' +
                '<small>' + Number(project.conversation_count || 0) + ' chats · ' +
                Number(project.file_count || 0) + ' files' +
                (project.is_archived ? ' · archived' : '') + '</small>' +
                '</span>' +
                (project.is_favorite ? '<span class="project-star" aria-label="Favorite">★</span>' : '') +
                '</li>';
        }).join('');
    }

    // -----------------------------------------------------------------------
    // Collections (Section 10.2 / 15.2)
    // -----------------------------------------------------------------------

    function renderCollections() {
        var list = get('collectionsList');
        var items = get('collectionItems');
        if (!list) return;
        var section = get('collectionsSection');
        if (section) section.hidden = state.signedOut;
        if (state.signedOut) {
            list.innerHTML = '<li class="project-item is-static">Sign in to use collections.</li>';
            if (items) items.innerHTML = '';
            return;
        }
        if (state.collections.length === 0) {
            list.innerHTML = '<li class="project-item is-static">No collections yet. Group chats and documents to find them later.</li>';
            if (items) items.innerHTML = '';
            return;
        }
        list.innerHTML = state.collections.map(function (collection) {
            return '<li class="project-item' + (collection.id === state.collectionId ? ' active' : '') + '" data-collection-id="' + esc(collection.id) + '">' +
                '<span class="project-item-text"><strong>' + esc(collection.name) + '</strong><small>' +
                esc(collection.kind) + ' · ' + Number(collection.item_count || 0) + ' items</small></span>' +
                '<button class="btn-link danger" type="button" data-collection-delete="' + esc(collection.id) + '">Delete</button>' +
                '</li>';
        }).join('');

        if (!items) return;
        var active = state.collections.filter(function (collection) { return collection.id === state.collectionId; })[0];
        if (!active) {
            items.innerHTML = '';
            return;
        }
        items.innerHTML = (active.items || []).length === 0
            ? '<p class="project-muted">This collection is empty.</p>'
            : '<ul class="project-list">' + active.items.map(function (item) {
                return '<li class="project-row"><span>' + esc(item.title) + ' <small>' + esc(item.subtitle) + '</small></span>' +
                    '<button class="btn-link danger" type="button" data-collection-remove-item="' + esc(item.item_id) + '" data-item-type="' + esc(item.item_type) + '">Remove</button></li>';
            }).join('') + '</ul>';
    }

    async function loadCollections() {
        try {
            var body = await request('/collections');
            state.collections = body.collections || [];
        } catch (error) {
            state.collections = [];
            if (error.status !== 401) note(error.message, 'error');
        }
        renderCollections();
    }

    async function createCollection() {
        var input = get('collectionName');
        var name = input ? input.value.trim() : '';
        if (name === '') {
            collectionNote('A collection name is required.', 'error');
            return;
        }
        var kind = get('collectionKind') ? get('collectionKind').value : 'chat';
        try {
            var body = await jsonRequest('/collections', 'POST', { name: name, kind: kind });
            state.collectionId = body.collection.id;
            if (input) input.value = '';
            await loadCollections();
            collectionNote('Collection created.', 'ok');
        } catch (error) {
            collectionNote(error.message, 'error');
        }
    }

    async function addToCollection(itemId, itemType) {
        if (!state.collectionId) {
            collectionNote('Pick a collection first.', 'error');
            return;
        }
        try {
            await jsonRequest('/collections/' + encodeURIComponent(state.collectionId) + '/items', 'POST', {
                itemId: itemId,
                itemType: itemType
            });
            await loadCollections();
            collectionNote('Added to the collection.', 'ok');
        } catch (error) {
            collectionNote(error.message, 'error');
        }
    }

    function collectionNote(message, kind) {
        var el = get('collectionNote');
        if (!el) return;
        el.textContent = message || '';
        el.setAttribute('data-kind', kind || '');
    }

    function addCurrentChatToCollection() {
        var conversationId = currentConversationId();
        if (!conversationId) {
            collectionNote('Open a conversation first.', 'error');
            return;
        }
        addToCollection(conversationId, 'conversation');
    }

    function addFileToCollection() {
        var input = get('collectionFileId');
        var fileId = input ? input.value.trim() : '';
        if (fileId === '') {
            collectionNote('Enter the id of an uploaded file or canvas document.', 'error');
            return;
        }
        addToCollection(fileId, 'file');
    }

    async function removeCollectionItem(collectionId, itemId, itemType) {
        try {
            await request('/collections/' + encodeURIComponent(collectionId) + '/items/' +
                encodeURIComponent(itemId) + '?itemType=' + encodeURIComponent(itemType), { method: 'DELETE' });
            await loadCollections();
        } catch (error) {
            collectionNote(error.message, 'error');
        }
    }

    async function deleteCollection(collectionId) {
        if (global.confirm && !global.confirm('Delete this collection? Its chats and files stay.')) return;
        try {
            await request('/collections/' + encodeURIComponent(collectionId), { method: 'DELETE' });
            if (state.collectionId === collectionId) state.collectionId = null;
            await loadCollections();
            collectionNote('Collection deleted.', 'ok');
        } catch (error) {
            collectionNote(error.message, 'error');
        }
    }

    // -----------------------------------------------------------------------
    // Project detail
    // -----------------------------------------------------------------------

    function canEdit() {
        return state.role === 'owner' || state.role === 'editor';
    }

    async function openProject(projectId) {
        try {
            var body = await request('/projects/' + encodeURIComponent(projectId));
            state.activeId = projectId;
            state.detail = body;
            state.role = body.project.role;
            state.tab = 'chats';
            renderProjects();
            renderDetail();
        } catch (error) {
            note(error.message, 'error');
        }
    }

    function renderDetail() {
        var panel = get('projectDetail');
        if (!panel || !state.detail) return;
        panel.hidden = false;

        var project = state.detail.project;
        if (get('projectDetailName')) get('projectDetailName').textContent = project.name;
        if (get('projectDetailRole')) {
            get('projectDetailRole').textContent = state.role + (project.is_archived ? ' · archived' : '');
        }
        if (get('projectFavorite')) get('projectFavorite').textContent = project.is_favorite ? '★ Favorited' : '☆ Favorite';
        if (get('projectDelete')) get('projectDelete').hidden = state.role !== 'owner';
        if (get('projectEdit')) get('projectEdit').hidden = !canEdit();
        if (get('projectMoveCurrent')) get('projectMoveCurrent').hidden = !canEdit();

        var tabs = document.querySelectorAll('[data-project-tab]');
        for (var i = 0; i < tabs.length; i += 1) {
            tabs[i].classList.toggle('active', tabs[i].getAttribute('data-project-tab') === state.tab);
        }
        renderTab();
    }

    function renderTab() {
        var body = get('projectDetailBody');
        if (!body || !state.detail) return;
        var detail = state.detail;
        var writable = canEdit();

        if (state.tab === 'chats') {
            body.innerHTML = detail.chats.length === 0
                ? '<p class="project-muted">No chats in this project yet.</p>'
                : '<ul class="project-list">' + detail.chats.map(function (chat) {
                    return '<li class="project-row"><span>' + esc(chat.title) + '</span>' +
                        (writable ? '<button class="btn-link danger" type="button" data-chat-remove="' + esc(chat.id) + '">Remove</button>' : '') +
                        '</li>';
                }).join('') + '</ul>';
            return;
        }

        if (state.tab === 'files') {
            body.innerHTML = (detail.files.length === 0
                ? '<p class="project-muted">No files attached.</p>'
                : '<ul class="project-list">' + detail.files.map(function (file) {
                    return '<li class="project-row"><span>' + esc(file.original_filename) +
                        ' <small>' + esc(file.mime_type) + '</small></span>' +
                        (writable ? '<button class="btn-link danger" type="button" data-file-remove="' + esc(file.file_id) + '">Remove</button>' : '') +
                        '</li>';
                }).join('') + '</ul>') +
                (writable
                    ? '<div class="project-inline"><input class="memory-select" data-file-id placeholder="Upload file id" aria-label="File id">' +
                      '<button class="btn" type="button" data-file-add>Attach</button></div>'
                    : '');
            return;
        }

        if (state.tab === 'memory') {
            body.innerHTML =
                '<h3 class="project-subhead">Instructions</h3>' +
                '<p class="project-instructions">' + esc(detail.project.custom_instructions || 'None set.') + '</p>' +
                '<h3 class="project-subhead">Project memory</h3>' +
                (detail.memories.length === 0
                    ? '<p class="project-muted">Nothing saved for this project.</p>'
                    : '<ul class="project-list">' + detail.memories.map(function (memory) {
                        return '<li class="project-row"><span>' + esc(memory.content) + '</span>' +
                            (writable ? '<button class="btn-link danger" type="button" data-memory-remove="' + esc(memory.id) + '">Delete</button>' : '') +
                            '</li>';
                    }).join('') + '</ul>') +
                (writable
                    ? '<div class="project-inline"><input class="memory-select" data-memory-input placeholder="Add project memory" aria-label="Project memory">' +
                      '<button class="btn" type="button" data-memory-add>Save</button></div>'
                    : '');
            return;
        }

        if (state.tab === 'members') {
            body.innerHTML = '<ul class="project-list">' + detail.members.map(function (member) {
                var control = state.role === 'owner' && member.role !== 'owner'
                    ? '<select class="memory-select" data-member-role="' + esc(member.user_id) + '" aria-label="Role">' +
                      ['editor', 'read_only'].map(function (role) {
                          return '<option value="' + role + '"' + (member.role === role ? ' selected' : '') + '>' + role + '</option>';
                      }).join('') + '</select>' +
                      '<button class="btn-link danger" type="button" data-member-remove="' + esc(member.user_id) + '">Revoke</button>'
                    : '<span class="project-muted">' + esc(member.role) + '</span>';
                return '<li class="project-row"><span>' + esc(member.name) + ' <small>' + esc(member.email) + '</small></span>' +
                    '<span class="project-member-controls">' + control + '</span></li>';
            }).join('') + '</ul>' +
                (state.role === 'owner'
                    ? '<div class="project-inline"><input class="memory-select" data-invite-email type="email" placeholder="member@example.com" aria-label="Invite by email">' +
                      '<select class="memory-select" data-invite-role aria-label="Invite role"><option value="read_only">read_only</option><option value="editor">editor</option></select>' +
                      '<button class="btn" type="button" data-invite-add>Invite</button></div>'
                    : '');
            return;
        }

        body.innerHTML = detail.activity.length === 0
            ? '<p class="project-muted">No activity yet.</p>'
            : '<ul class="project-list">' + detail.activity.map(function (entry) {
                return '<li class="project-row"><span>' + esc(entry.action) +
                    ' <small>' + esc(entry.created_at) + '</small></span></li>';
            }).join('') + '</ul>';
    }

    // -----------------------------------------------------------------------
    // Forms
    // -----------------------------------------------------------------------

    function showForm(project) {
        var form = get('projectForm');
        if (!form) return;
        state.editing = !!project;
        form.hidden = false;
        if (get('projectName')) get('projectName').value = project ? project.name : '';
        if (get('projectDescription')) get('projectDescription').value = project ? project.description || '' : '';
        if (get('projectColor')) get('projectColor').value = project ? project.color || COLORS[0] : COLORS[0];
        if (get('projectInstructions')) get('projectInstructions').value = project ? project.custom_instructions || '' : '';
        if (get('projectSave')) get('projectSave').textContent = project ? 'Save changes' : 'Create project';
        note('', '');
    }

    function hideForm() {
        var form = get('projectForm');
        if (form) form.hidden = true;
        state.editing = false;
    }

    async function saveProject(event) {
        if (event) event.preventDefault();
        var name = get('projectName') ? get('projectName').value.trim() : '';
        if (name === '') {
            note('A project name is required.', 'error');
            return;
        }
        var payload = {
            name: name,
            description: get('projectDescription') ? get('projectDescription').value.trim() : '',
            color: get('projectColor') ? get('projectColor').value : COLORS[0],
            customInstructions: get('projectInstructions') ? get('projectInstructions').value.trim() : ''
        };
        try {
            if (state.editing && state.activeId) {
                await jsonRequest('/projects/' + encodeURIComponent(state.activeId), 'PATCH', payload);
            } else {
                payload.workspaceId = state.workspaceId;
                var created = await jsonRequest('/projects', 'POST', payload);
                state.activeId = created.project.id;
            }
            hideForm();
            await loadProjects();
            if (state.activeId) await openProject(state.activeId);
            note('Project saved.', 'ok');
        } catch (error) {
            note(error.message, 'error');
        }
    }

    async function deleteProject() {
        if (!state.activeId) return;
        if (global.confirm && !global.confirm('Delete this project? Its chats are kept, just unassigned.')) return;
        try {
            await request('/projects/' + encodeURIComponent(state.activeId), { method: 'DELETE' });
            state.activeId = null;
            state.detail = null;
            if (get('projectDetail')) get('projectDetail').hidden = true;
            await loadProjects();
            note('Project deleted.', 'ok');
        } catch (error) {
            note(error.message, 'error');
        }
    }

    async function toggleFavorite() {
        if (!state.activeId || !state.detail) return;
        try {
            await jsonRequest('/projects/' + encodeURIComponent(state.activeId), 'PATCH', {
                isFavorite: !state.detail.project.is_favorite
            });
            await openProject(state.activeId);
        } catch (error) {
            note(error.message, 'error');
        }
    }

    function currentConversationId() {
        if (global.ChatBotChats && typeof global.ChatBotChats.threadId === 'function') {
            return global.ChatBotChats.threadId();
        }
        return null;
    }

    async function moveCurrentChat() {
        if (!state.activeId) return;
        var conversationId = currentConversationId();
        if (!conversationId) {
            note('Open a conversation first.', 'error');
            return;
        }
        try {
            await jsonRequest('/projects/' + encodeURIComponent(state.activeId) + '/chats', 'POST', {
                conversationId: conversationId
            });
            await openProject(state.activeId);
            note('Chat moved into this project.', 'ok');
        } catch (error) {
            note(error.message, 'error');
        }
    }

    // -----------------------------------------------------------------------
    // Delegated actions inside the detail body
    // -----------------------------------------------------------------------

    async function onDetailClick(event) {
        var target = event.target;
        if (!target || !state.activeId) return;
        var projectPath = '/projects/' + encodeURIComponent(state.activeId);

        try {
            if (target.closest('[data-chat-remove]')) {
                var chatId = target.closest('[data-chat-remove]').getAttribute('data-chat-remove');
                await request(projectPath + '/chats/' + encodeURIComponent(chatId), { method: 'DELETE' });
                await openProject(state.activeId);
                return;
            }
            if (target.closest('[data-file-add]')) {
                var fileInput = document.querySelector('[data-file-id]');
                var fileId = fileInput ? fileInput.value.trim() : '';
                if (fileId === '') { note('Enter an uploaded file id.', 'error'); return; }
                await jsonRequest(projectPath + '/files', 'POST', { fileId: fileId });
                await openProject(state.activeId);
                return;
            }
            if (target.closest('[data-file-remove]')) {
                var removeId = target.closest('[data-file-remove]').getAttribute('data-file-remove');
                await request(projectPath + '/files/' + encodeURIComponent(removeId), { method: 'DELETE' });
                await openProject(state.activeId);
                return;
            }
            if (target.closest('[data-memory-add]')) {
                var memoryInput = document.querySelector('[data-memory-input]');
                var content = memoryInput ? memoryInput.value.trim() : '';
                if (content === '') { note('Write the memory first.', 'error'); return; }
                await jsonRequest(projectPath + '/memory', 'POST', { content: content, category: 'projects' });
                await openProject(state.activeId);
                return;
            }
            if (target.closest('[data-memory-remove]')) {
                var memoryId = target.closest('[data-memory-remove]').getAttribute('data-memory-remove');
                await request(projectPath + '/memory/' + encodeURIComponent(memoryId), { method: 'DELETE' });
                await openProject(state.activeId);
                return;
            }
            if (target.closest('[data-invite-add]')) {
                var emailInput = document.querySelector('[data-invite-email]');
                var roleSelect = document.querySelector('[data-invite-role]');
                var email = emailInput ? emailInput.value.trim() : '';
                if (email === '') { note('Enter the member’s email.', 'error'); return; }
                await jsonRequest(projectPath + '/members', 'POST', {
                    email: email,
                    role: roleSelect ? roleSelect.value : 'read_only'
                });
                await openProject(state.activeId);
                note('Member invited.', 'ok');
                return;
            }
            if (target.closest('[data-member-remove]')) {
                var memberId = target.closest('[data-member-remove]').getAttribute('data-member-remove');
                await request(projectPath + '/members/' + encodeURIComponent(memberId), { method: 'DELETE' });
                await openProject(state.activeId);
                return;
            }
        } catch (error) {
            note(error.message, 'error');
        }
    }

    async function onDetailChange(event) {
        var select = event.target.closest ? event.target.closest('[data-member-role]') : null;
        if (!select || !state.activeId) return;
        try {
            await jsonRequest(
                '/projects/' + encodeURIComponent(state.activeId) + '/members/' +
                    encodeURIComponent(select.getAttribute('data-member-role')),
                'PATCH',
                { role: select.value }
            );
            await openProject(state.activeId);
        } catch (error) {
            note(error.message, 'error');
        }
    }

    // -----------------------------------------------------------------------
    // Wiring
    // -----------------------------------------------------------------------

    function open() {
        var drawer = get('projectsDrawer');
        if (!drawer) return;
        drawer.hidden = false;
        loadWorkspaces().then(loadProjects);
        loadCollections();
        if (state.activeId) openProject(state.activeId);
    }

    function close() {
        var drawer = get('projectsDrawer');
        if (drawer) drawer.hidden = true;
    }

    function on(id, action) {
        var el = get(id);
        if (!el) return;
        el.addEventListener('click', action);
    }

    function install() {
        on('projectNew', function () { showForm(null); });
        on('projectNewWorkspace', createWorkspace);
        on('projectsClose', close);
        on('projectSave', saveProject);
        on('projectEdit', function () { if (state.detail) showForm(state.detail.project); });
        on('projectCancel', function () { hideForm(); });
        on('projectDelete', deleteProject);
        on('projectFavorite', toggleFavorite);
        on('projectMoveCurrent', moveCurrentChat);
        on('collectionCreate', createCollection);
        on('collectionAddChat', addCurrentChatToCollection);
        on('collectionAddFile', addFileToCollection);

        var form = get('projectForm');
        if (form) form.addEventListener('submit', saveProject);

        on('wsProjects', function () {
            var drawer = get('projectsDrawer');
            if (drawer && !drawer.hidden) close();
            else open();
        });

        var select = get('workspaceSelect');
        if (select) {
            select.addEventListener('change', function () {
                state.workspaceId = select.value;
                state.activeId = null;
                if (get('projectDetail')) get('projectDetail').hidden = true;
                loadProjects();
            });
        }

        var search = get('projectSearch');
        if (search) {
            search.addEventListener('input', function () {
                state.query = search.value.trim();
                loadProjects();
            });
        }

        var favorites = get('projectFavoritesOnly');
        if (favorites) {
            favorites.addEventListener('change', function () {
                state.favoritesOnly = favorites.checked;
                loadProjects();
            });
        }

        var archived = get('projectArchiveToggle');
        if (archived) {
            archived.addEventListener('change', function () {
                state.includeArchived = archived.checked;
                loadProjects();
            });
        }

        var sort = get('projectSort');
        if (sort) {
            sort.addEventListener('change', function () {
                state.sort = sort.value;
                loadProjects();
            });
        }

        var collections = get('collectionsList');
        if (collections) {
            collections.addEventListener('click', function (event) {
                var remove = event.target.closest('[data-collection-delete]');
                if (remove) {
                    event.stopPropagation();
                    deleteCollection(remove.getAttribute('data-collection-delete'));
                    return;
                }
                var item = event.target.closest('[data-collection-id]');
                if (item) {
                    state.collectionId = item.getAttribute('data-collection-id');
                    renderCollections();
                }
            });
        }

        var collectionItems = get('collectionItems');
        if (collectionItems) {
            collectionItems.addEventListener('click', function (event) {
                var remove = event.target.closest('[data-collection-remove-item]');
                if (!remove || !state.collectionId) return;
                removeCollectionItem(
                    state.collectionId,
                    remove.getAttribute('data-collection-remove-item'),
                    remove.getAttribute('data-item-type') || 'conversation'
                );
            });
        }

        var list = get('projectsList');
        if (list) {
            list.addEventListener('click', function (event) {
                var item = event.target.closest('[data-project-id]');
                if (item) openProject(item.getAttribute('data-project-id'));
            });
        }

        var tabs = document.querySelectorAll('[data-project-tab]');
        for (var i = 0; i < tabs.length; i += 1) {
            tabs[i].addEventListener('click', function (event) {
                state.tab = event.currentTarget.getAttribute('data-project-tab') || 'chats';
                renderDetail();
            });
        }

        var detailBody = get('projectDetailBody');
        if (detailBody) {
            detailBody.addEventListener('click', onDetailClick);
            detailBody.addEventListener('change', onDetailChange);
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

    global.ChatBotProjects = {
        open: open,
        close: close,
        refresh: loadProjects,
        moveChat: function (conversationId) {
            open();
            if (!state.activeId) {
                note('Pick a project, then use “Move current chat here”.', '');
                return;
            }
            var payload = { conversationId: conversationId };
            jsonRequest('/projects/' + encodeURIComponent(state.activeId) + '/chats', 'POST', payload)
                .then(function () { return openProject(state.activeId); })
                .catch(function (error) { note(error.message, 'error'); });
        },
        projects: function () { return state.projects.slice(); }
    };
})(window);
