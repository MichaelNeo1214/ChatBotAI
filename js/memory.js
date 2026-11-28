/**
 * Persistent Memory System client (Section 8).
 *
 * Two layers:
 * - a thin `ChatBotMemory.*` API over `/api/memories` and
 *   `/api/settings/personalization`, used by script.js and testable in isolation;
 * - the Memory drawer plus the Personalization form, installed lazily so a page
 *   without the markup still loads this file harmlessly.
 *
 * Nothing here decides whether memory may be used: the server gates every read
 * and write (account switch, per-conversation switch, Temporary Chat isolation).
 * The drawer only reflects and edits what the server already allowed.
 */

(function (global) {
    'use strict';

    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    var API = '/api';
    var CATEGORIES = ['preferences', 'projects', 'learning', 'work', 'instructions', 'general'];
    var state = {
        available: null,
        signedOut: false,
        status: 'approved',
        category: '',
        search: '',
        memories: [],
        pending: 0,
        conflicts: [],
        personalization: null,
        installed: false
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

    function setNote(message, kind) {
        var note = get('memoryNote');
        if (!note) return;
        note.textContent = message || '';
        note.setAttribute('data-kind', kind || '');
    }

    // -----------------------------------------------------------------------
    // Availability
    // -----------------------------------------------------------------------

    async function probe() {
        if (state.available !== null) return state.available;
        try {
            var res = await fetch(API + '/memories?limit=1', {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' }
            });
            state.signedOut = res.status === 401;
            state.available = res.ok;
        } catch (e) {
            state.available = false;
        }
        return state.available;
    }

    function isAvailable() {
        return state.available === true;
    }

    // -----------------------------------------------------------------------
    // Memory CRUD
    // -----------------------------------------------------------------------

    async function listMemories(filters) {
        filters = filters || {};
        var params = new URLSearchParams();
        if (filters.category) params.append('category', filters.category);
        if (filters.approvalStatus) params.append('approvalStatus', filters.approvalStatus);
        if (filters.search) params.append('search', filters.search);
        if (filters.includeExpired) params.append('includeExpired', 'true');

        var res = await fetch(API + '/memories?' + params.toString(), {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    /** Creates a memory. Manual saves default to approved. */
    async function createMemory(input) {
        var body = Object.assign({ approvalStatus: 'approved' }, input || {});
        var res = await fetch(API + '/memories', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(body)
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    async function updateMemory(id, input) {
        var res = await fetch(API + '/memories/' + encodeURIComponent(id), {
            method: 'PATCH',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(input)
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    async function deleteMemory(id) {
        var res = await fetch(API + '/memories/' + encodeURIComponent(id), {
            method: 'DELETE',
            credentials: 'same-origin'
        });
        if (!res.ok) throw await readError(res);
    }

    async function approveMemory(id) {
        var res = await fetch(API + '/memories/' + encodeURIComponent(id) + '/approve', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    async function rejectMemory(id) {
        var res = await fetch(API + '/memories/' + encodeURIComponent(id) + '/reject', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    /** strategy: keep_existing | replace | merge */
    async function resolveConflict(id, strategy, conflictId, content) {
        var body = { strategy: strategy, conflictId: conflictId };
        if (content) body.content = content;
        var res = await fetch(API + '/memories/' + encodeURIComponent(id) + '/resolve', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(body)
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    async function listConflicts() {
        var res = await fetch(API + '/memories/conflicts', {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    /** Auto-detects candidate memories in a piece of text. */
    async function extract(text, options) {
        var res = await fetch(API + '/memories/extract', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(Object.assign({ text: text }, options || {}))
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    async function clearAllMemories() {
        var res = await fetch(API + '/memories', {
            method: 'DELETE',
            credentials: 'same-origin'
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    async function purgeExpiredMemories() {
        var res = await fetch(API + '/memories/purge-expired', {
            method: 'POST',
            credentials: 'same-origin'
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    // -----------------------------------------------------------------------
    // Personalization
    // -----------------------------------------------------------------------

    async function getSettings() {
        var res = await fetch(API + '/settings', {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    async function getPersonalization() {
        var res = await fetch(API + '/settings/personalization', {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    async function updatePersonalization(input) {
        var res = await fetch(API + '/settings/personalization', {
            method: 'PATCH',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(input || {})
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    // -----------------------------------------------------------------------
    // Message badge: "Used memory" with clickable details
    // -----------------------------------------------------------------------

    function badgeHtml(memories) {
        if (!Array.isArray(memories) || memories.length === 0) return '';
        var items = memories.map(function (memory) {
            return '<li><span class="memory-badge-cat">' + esc(memory.category) + '</span>'
                + esc(memory.content) + '</li>';
        }).join('');
        return '<button class="memory-badge" type="button" data-memory-badge aria-expanded="false"'
            + ' aria-label="Used memory: ' + memories.length + ' item(s)">'
            + '<i class="fa-solid fa-brain" aria-hidden="true"></i> Used memory (' + memories.length + ')'
            + '</button>'
            + '<div class="memory-badge-pop" data-memory-badge-pop hidden><ul>' + items + '</ul></div>';
    }

    function attachBadge(root, memories) {
        if (!root || !Array.isArray(memories) || memories.length === 0) return;
        var btn = root.querySelector('[data-memory-badge]');
        var pop = root.querySelector('[data-memory-badge-pop]');
        if (!btn || !pop) return;
        btn.addEventListener('click', function (event) {
            event.stopPropagation();
            var open = pop.hidden;
            pop.hidden = !open;
            btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
        root.addEventListener('click', function (event) {
            if (pop.hidden) return;
            if (pop.contains(event.target) || btn.contains(event.target)) return;
            pop.hidden = true;
            btn.setAttribute('aria-expanded', 'false');
        });
    }

    // -----------------------------------------------------------------------
    // Drawer
    // -----------------------------------------------------------------------

    function render() {
        var list = get('memoryList');
        if (!list) return;

        if (state.status === 'conflicts') {
            renderConflicts(list);
            return;
        }

        if (state.memories.length === 0) {
            list.innerHTML = '';
            var empty = get('memoryEmpty');
            if (empty) {
                empty.hidden = false;
                empty.textContent = state.status === 'pending'
                    ? 'No suggested memories waiting for review.'
                    : 'Nothing saved yet. Approved memories shape future answers.';
            }
            return;
        }
        var emptyEl = get('memoryEmpty');
        if (emptyEl) emptyEl.hidden = true;

        list.innerHTML = state.memories.map(function (memory) {
            var actions = memory.approval_status === 'pending'
                ? '<button class="memory-action primary" type="button" data-memory-approve="' + esc(memory.id) + '">Approve</button>'
                    + '<button class="memory-action" type="button" data-memory-reject="' + esc(memory.id) + '">Reject</button>'
                : '<button class="memory-action" type="button" data-memory-delete="' + esc(memory.id) + '">Delete</button>';
            var expiry = memory.expires_at
                ? '<span class="memory-meta">expires ' + esc(String(memory.expires_at).slice(0, 10)) + '</span>'
                : '';
            return '<li class="memory-item" data-memory-id="' + esc(memory.id) + '">'
                + '<div class="memory-item-top">'
                + '<span class="memory-cat" data-cat="' + esc(memory.category) + '">' + esc(memory.category) + '</span>'
                + '<span class="memory-meta">' + esc(String(memory.created_at || '').slice(0, 10)) + '</span>'
                + expiry
                + '</div>'
                + '<p class="memory-text">' + esc(memory.content) + '</p>'
                + '<div class="memory-item-actions">' + actions + '</div>'
                + '</li>';
        }).join('');
    }

    function renderConflicts(list) {
        if (state.conflicts.length === 0) {
            list.innerHTML = '';
            var empty = get('memoryEmpty');
            if (empty) {
                empty.hidden = false;
                empty.textContent = 'No conflicting memories.';
            }
            return;
        }
        var emptyEl = get('memoryEmpty');
        if (emptyEl) emptyEl.hidden = true;

        list.innerHTML = state.conflicts.map(function (pair, index) {
            var a = pair.memory;
            var b = pair.conflict;
            return '<li class="memory-conflict" data-conflict-index="' + index + '">'
                + '<div class="memory-conflict-pair">'
                + '<div class="memory-conflict-side"><span class="memory-cat">' + esc(a.category) + '</span>'
                + '<p class="memory-text">' + esc(a.content) + '</p></div>'
                + '<div class="memory-conflict-side"><span class="memory-cat">' + esc(b.category) + '</span>'
                + '<p class="memory-text">' + esc(b.content) + '</p></div>'
                + '</div>'
                + '<div class="memory-item-actions">'
                + '<button class="memory-action" type="button" data-conflict-keep="' + esc(a.id) + '" data-conflict-other="' + esc(b.id) + '">Keep first</button>'
                + '<button class="memory-action" type="button" data-conflict-keep="' + esc(b.id) + '" data-conflict-other="' + esc(a.id) + '">Keep second</button>'
                + '<button class="memory-action" type="button" data-conflict-merge="' + esc(b.id) + '" data-conflict-other="' + esc(a.id) + '">Merge</button>'
                + '</div></li>';
        }).join('');
    }

    function syncCounts() {
        var pending = get('memoryPendingCount');
        if (pending) pending.textContent = String(state.pending || 0);
        var conflicts = get('memoryConflictCount');
        if (conflicts) conflicts.textContent = String(state.conflicts.length || 0);
    }

    async function refresh() {
        if (!isAvailable()) return;
        try {
            if (state.status === 'conflicts') {
                var c = await listConflicts();
                state.conflicts = c.conflicts || [];
                var pending = await listMemories({ approvalStatus: 'pending' });
                state.pending = pending.pending || (pending.memories || []).length;
                syncCounts();
                render();
                return;
            }
            var result = await listMemories({
                approvalStatus: state.status,
                ...(state.category ? { category: state.category } : {}),
                ...(state.search ? { search: state.search } : {})
            });
            state.memories = result.memories || [];
            state.pending = result.pending || 0;
            var conflictsResult = await listConflicts();
            state.conflicts = conflictsResult.conflicts || [];
            syncCounts();
            render();
        } catch (error) {
            setNote(error.message || 'Could not load memories.', 'error');
        }
    }

    async function loadPersonalization() {
        if (!isAvailable()) return;
        try {
            var result = await getPersonalization();
            state.personalization = result.personalization || null;
            applyPersonalization(state.personalization);
        } catch (error) {
            setNote(error.message || 'Could not load personalization.', 'error');
        }
    }

    function fill(id, value) {
        var el = get(id);
        if (!el) return;
        if (el.type === 'checkbox') el.checked = value === true;
        else el.value = value == null ? '' : String(value);
    }

    function applyPersonalization(p) {
        if (!p) return;
        fill('prefLanguage', p.preferredLanguage);
        fill('prefResponseLength', p.responseLength);
        fill('prefResponseStyle', p.responseStyle);
        fill('prefTone', p.tone);
        fill('prefCodingLanguage', p.codingLanguage);
        fill('prefFormatting', p.formatting);
        fill('prefCustomInstructions', p.customInstructions);
        fill('prefDefaultModel', p.defaultModel);
        fill('prefDefaultMode', p.defaultMode);
        fill('prefMemoryEnabled', p.memoryEnabled !== false);
        fill('prefTemporaryMemory', p.temporaryChatMemoryRead === true);
        if (p.profile) {
            fill('prefDisplayName', p.profile.displayName);
            fill('prefOccupation', p.profile.occupation);
            fill('prefLocation', p.profile.location);
            fill('prefAbout', p.profile.about);
        }
        var toggle = get('memoryEnabled');
        if (toggle) toggle.checked = p.memoryEnabled !== false;
    }

    async function savePersonalization() {
        var payload = {};
        var map = {
            prefLanguage: 'preferredLanguage',
            prefResponseLength: 'responseLength',
            prefResponseStyle: 'responseStyle',
            prefTone: 'tone',
            prefCodingLanguage: 'codingLanguage',
            prefFormatting: 'formatting',
            prefCustomInstructions: 'customInstructions',
            prefDefaultModel: 'defaultModel',
            prefDefaultMode: 'defaultMode'
        };
        Object.keys(map).forEach(function (id) {
            var el = get(id);
            if (el) payload[map[id]] = el.value;
        });
        var memoryToggle = get('prefMemoryEnabled');
        if (memoryToggle) payload.memoryEnabled = memoryToggle.checked;
        var tempToggle = get('prefTemporaryMemory');
        if (tempToggle) payload.temporaryChatMemoryRead = tempToggle.checked;
        payload.profile = {
            displayName: valueOf('prefDisplayName'),
            occupation: valueOf('prefOccupation'),
            location: valueOf('prefLocation'),
            about: valueOf('prefAbout')
        };

        var status = get('prefStatus');
        try {
            var result = await updatePersonalization(payload);
            state.personalization = result.personalization || state.personalization;
            applyPersonalization(state.personalization);
            if (status) status.textContent = 'Saved.';
            if (memoryToggle) {
                var drawerToggle = get('memoryEnabled');
                if (drawerToggle) drawerToggle.checked = memoryToggle.checked;
            }
        } catch (error) {
            if (status) status.textContent = error.message || 'Could not save.';
        }
    }

    function valueOf(id) {
        var el = get(id);
        return el ? el.value : '';
    }

    async function openDrawer() {
        var drawer = get('memoryDrawer');
        if (!drawer) return;
        drawer.hidden = false;
        await probe();
        if (!isAvailable()) {
            setNote(
                state.signedOut ? 'Sign in to keep memories across conversations.' : 'Memory is unavailable on this deployment.',
                state.signedOut ? '' : 'error'
            );
            return;
        }
        await loadPersonalization();
        await refresh();
    }

    function closeDrawer() {
        var drawer = get('memoryDrawer');
        if (drawer) drawer.hidden = true;
    }

    async function submitMemory(event) {
        if (event) event.preventDefault();
        var input = get('memoryInput');
        if (!input) return;
        var content = input.value.trim();
        if (content === '') {
            setNote('Write something to remember first.');
            return;
        }
        var category = valueOf('memoryCategory') || 'general';
        var expiry = valueOf('memoryExpiresAt');
        try {
            var created = await createMemory({
                category: category,
                content: content,
                ...(expiry ? { expiresAt: expiry } : {})
            });
            input.value = '';
            setNote(
                created.conflicts && created.conflicts.length > 0
                    ? 'Saved, but it conflicts with an existing memory.'
                    : 'Saved.',
                'ok'
            );
            state.status = 'approved';
            markTabs();
            await refresh();
        } catch (error) {
            setNote(error.message || 'Could not save that memory.', 'error');
        }
    }

    function markTabs() {
        ['memoryTabApproved', 'memoryTabPending', 'memoryTabConflicts'].forEach(function (id) {
            var el = get(id);
            if (!el) return;
            var value = el.getAttribute('data-memory-status');
            var active = value === state.status;
            el.classList.toggle('active', active);
            el.setAttribute('aria-selected', active ? 'true' : 'false');
        });
    }

    function bind() {
        if (state.installed) return;
        state.installed = true;

        var close = get('memoryClose');
        if (close) close.addEventListener('click', closeDrawer);

        var form = get('memoryForm');
        if (form) form.addEventListener('submit', submitMemory);

        var clear = get('memoryClearAll');
        if (clear) clear.addEventListener('click', function () {
            if (!global.confirm('Delete every memory? Conversations stay untouched.')) return;
            clearAllMemories().then(function (result) {
                setNote('Cleared ' + (result.cleared || 0) + ' memories.', 'ok');
                return refresh();
            }).catch(function (error) {
                setNote(error.message || 'Could not clear memories.', 'error');
            });
        });

        ['memoryTabApproved', 'memoryTabPending', 'memoryTabConflicts'].forEach(function (id) {
            var tab = get(id);
            if (!tab) return;
            tab.addEventListener('click', function () {
                state.status = tab.getAttribute('data-memory-status') || 'approved';
                markTabs();
                refresh();
            });
        });

        var search = get('memorySearch');
        if (search) {
            var timer = null;
            search.addEventListener('input', function () {
                if (timer) clearTimeout(timer);
                timer = setTimeout(function () {
                    state.search = search.value.trim();
                    refresh();
                }, 250);
            });
        }

        var filters = get('memoryCategoryFilters');
        if (filters) filters.addEventListener('click', function (event) {
            var chip = event.target.closest('[data-memory-category]');
            if (!chip) return;
            state.category = chip.getAttribute('data-memory-category') || '';
            filters.querySelectorAll('.memory-chip').forEach(function (el) {
                el.classList.toggle('active', el === chip);
            });
            refresh();
        });

        var list = get('memoryList');
        if (list) list.addEventListener('click', function (event) {
            var target = event.target;
            var approve = target.closest('[data-memory-approve]');
            if (approve) {
                approveMemory(approve.getAttribute('data-memory-approve')).then(function () {
                    return refresh();
                }).catch(function (error) { setNote(error.message, 'error'); });
                return;
            }
            var reject = target.closest('[data-memory-reject]');
            if (reject) {
                rejectMemory(reject.getAttribute('data-memory-reject')).then(function () {
                    return refresh();
                }).catch(function (error) { setNote(error.message, 'error'); });
                return;
            }
            var remove = target.closest('[data-memory-delete]');
            if (remove) {
                deleteMemory(remove.getAttribute('data-memory-delete')).then(function () {
                    return refresh();
                }).catch(function (error) { setNote(error.message, 'error'); });
                return;
            }
            var keep = target.closest('[data-conflict-keep]');
            if (keep) {
                var keepId = keep.getAttribute('data-conflict-keep');
                var removeId = keep.getAttribute('data-conflict-other');
                // "keep_existing" removes the memory named by :id and keeps the
                // conflictId, so the chosen side is passed as the survivor.
                resolveConflict(removeId, 'keep_existing', keepId).then(function () {
                    return refresh();
                }).catch(function (error) { setNote(error.message, 'error'); });
                return;
            }
            var merge = target.closest('[data-conflict-merge]');
            if (merge) {
                resolveConflict(
                    merge.getAttribute('data-conflict-merge'),
                    'merge',
                    merge.getAttribute('data-conflict-other')
                ).then(function () { return refresh(); })
                    .catch(function (error) { setNote(error.message, 'error'); });
            }
        });

        var toggle = get('memoryEnabled');
        if (toggle) toggle.addEventListener('change', function () {
            updatePersonalization({ memoryEnabled: toggle.checked }).then(function () {
                setNote(toggle.checked ? 'Memory is on.' : 'Memory is off for every chat.', 'ok');
            }).catch(function (error) {
                toggle.checked = !toggle.checked;
                setNote(error.message || 'Could not change that setting.', 'error');
            });
        });

        var openFromSettings = get('prefOpenMemory');
        if (openFromSettings) openFromSettings.addEventListener('click', openDrawer);

        var savePrefs = get('prefSave');
        if (savePrefs) savePrefs.addEventListener('click', savePersonalization);
    }

    /** Called by script.js once the DOM is ready. Idempotent. */
    function attach() {
        bind();
    }

    global.ChatBotMemory = {
        probe: probe,
        isAvailable: isAvailable,
        list: listMemories,
        create: createMemory,
        update: updateMemory,
        delete: deleteMemory,
        approve: approveMemory,
        reject: rejectMemory,
        resolve: resolveConflict,
        conflicts: listConflicts,
        extract: extract,
        clearAll: clearAllMemories,
        purgeExpired: purgeExpiredMemories,
        getSettings: getSettings,
        getPersonalization: getPersonalization,
        updatePersonalization: updatePersonalization,
        savePersonalization: savePersonalization,
        loadPersonalization: loadPersonalization,
        openDrawer: openDrawer,
        closeDrawer: closeDrawer,
        refresh: refresh,
        badgeHtml: badgeHtml,
        attachBadge: attachBadge,
        attach: attach,
        CATEGORIES: CATEGORIES
    };
})(window);
