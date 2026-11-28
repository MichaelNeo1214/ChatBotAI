/**
 * Global command palette (Section 15.1 + Section 26.1 “Search Chats”).
 *
 * One search box over seven owned stores, with type tabs, date / model /
 * file-type / tag filters, recent searches with one-click re-run, and quick
 * navigation shortcuts. Fully keyboard-driven: Cmd/Ctrl+K opens it,
 * ArrowUp/ArrowDown move, Enter opens, Escape closes.
 *
 * The palette supersedes the old in-memory conversation popup for the sidebar
 * button: it listens first and stops propagation, so the older popup (still
 * present for direct #searchPopup users) does not open on top of it.
 */

(function (global) {
    'use strict';

    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    var API = '/api/search/global';
    var TYPES = [
        ['all', 'All'],
        ['conversations', 'Chats'],
        ['messages', 'Messages'],
        ['files', 'Files'],
        ['projects', 'Projects'],
        ['assistants', 'Assistants'],
        ['tasks', 'Tasks'],
        ['images', 'Images']
    ];
    var QUICK = [
        ['new-chat', 'New Chat'],
        ['projects', 'Projects'],
        ['tasks', 'Scheduled Tasks'],
        ['images', 'Images'],
        ['memory', 'Memory'],
        ['canvas', 'Canvas'],
        ['settings', 'Settings']
    ];

    var state = {
        type: 'all',
        q: '',
        hits: [],
        active: 0,
        recents: [],
        open: false,
        timer: null,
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
        return new Error(message);
    }

    function status(message, kind) {
        var el = get('paletteStatus');
        if (!el) return;
        el.textContent = message || '';
        el.setAttribute('data-kind', kind || '');
    }

    // -----------------------------------------------------------------------
    // Results
    // -----------------------------------------------------------------------

    function renderTabs() {
        var tabs = get('paletteTabs');
        if (!tabs) return;
        tabs.innerHTML = TYPES.map(function (entry) {
            return '<button class="memory-chip' + (state.type === entry[0] ? ' active' : '') +
                '" type="button" data-palette-type="' + entry[0] + '">' + entry[1] + '</button>';
        }).join('');
    }

    function renderResults() {
        var list = get('paletteResults');
        var empty = get('paletteEmpty');
        if (!list) return;

        if (state.q === '') {
            list.innerHTML = QUICK.map(function (entry, index) {
                return '<li class="palette-item' + (index === state.active ? ' active' : '') +
                    '" data-quick="' + entry[0] + '"><span class="palette-title">' + entry[1] +
                    '</span><span class="palette-type">go</span></li>';
            }).join('');
            if (empty) empty.hidden = true;
            return;
        }

        if (state.hits.length === 0) {
            list.innerHTML = '';
            if (empty) empty.hidden = false;
            return;
        }
        if (empty) empty.hidden = true;
        list.innerHTML = state.hits.map(function (hit, index) {
            return '<li class="palette-item' + (index === state.active ? ' active' : '') + '"' +
                ' data-hit-index="' + index + '">' +
                '<span class="palette-types">' + esc(hit.type) + '</span>' +
                '<span class="palette-title">' + esc(hit.title) + '</span>' +
                (hit.snippet ? '<span class="palette-snippet">' + esc(hit.snippet) + '</span>' : '') +
                '</li>';
        }).join('');
    }

    function renderRecent() {
        var recent = get('paletteRecent');
        if (!recent) return;
        recent.innerHTML = state.recents.length === 0
            ? ''
            : state.recents.slice(0, 6).map(function (entry) {
                return '<button class="memory-chip" type="button" data-recent="' + esc(entry.query) + '">' +
                    esc(entry.query) + '</button>';
            }).join('');
    }

    async function loadRecent() {
        try {
            var res = await fetch(API + '/history', {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' }
            });
            if (res.status === 401) {
                state.signedOut = true;
                state.recents = [];
            } else if (res.ok) {
                state.recents = (await res.json()).history || [];
            }
        } catch (e) {
            state.recents = [];
        }
        renderRecent();
    }

    async function search() {
        state.q = get('paletteInput') ? get('paletteInput').value.trim() : '';
        state.active = 0;
        if (state.q === '') {
            state.hits = [];
            renderResults();
            return;
        }

        var params = new URLSearchParams({ q: state.q, type: state.type, limit: '20' });
        var from = get('paletteDateFrom') ? get('paletteDateFrom').value : '';
        var model = get('paletteModel') ? get('paletteModel').value.trim() : '';
        var fileType = get('paletteFileType') ? get('paletteFileType').value.trim() : '';
        var tag = get('paletteTag') ? get('paletteTag').value.trim() : '';
        if (from) params.set('dateFrom', from);
        if (model) params.set('model', model);
        if (fileType) params.set('fileType', fileType);
        if (tag) params.set('tags', tag);

        try {
            var res = await fetch(API + '?' + params.toString(), {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' }
            });
            if (res.status === 401) {
                state.signedOut = true;
                state.hits = [];
                status('Sign in to search your workspace.', 'error');
            } else if (!res.ok) {
                throw await readError(res);
            } else {
                var body = await res.json();
                state.hits = body.hits || [];
                status(state.hits.length + ' result' + (state.hits.length === 1 ? '' : 's'), '');
                renderRecent();
            }
        } catch (error) {
            state.hits = [];
            status(error.message, 'error');
        }
        renderResults();
    }

    function scheduleSearch() {
        if (state.timer !== null) clearTimeout(state.timer);
        state.timer = setTimeout(function () {
            state.timer = null;
            search();
        }, 220);
    }

    // -----------------------------------------------------------------------
    // Navigation
    // -----------------------------------------------------------------------

    function clickId(id) {
        var el = get(id);
        if (el && typeof el.click === 'function') el.click();
    }

    function quickNav(name) {
        close();
        if (name === 'new-chat') clickId('btnNewChat');
        else if (name === 'projects' && global.ChatBotProjects) global.ChatBotProjects.open();
        else if (name === 'tasks') clickId('wsTasks');
        else if (name === 'images') clickId('wsImageLibrary');
        else if (name === 'memory') clickId('wsMemory');
        else if (name === 'canvas') clickId('wsCanvas');
        else if (name === 'settings') clickId('btnSidebarSettings');
    }

    function openHit(hit) {
        close();
        if (hit.type === 'conversation' || hit.type === 'messages') {
            // The shell is served for /c/:id, so a hard navigation is the same
            // route the sidebar uses for a shared link.
            global.location.assign(hit.url);
            return;
        }
        if (hit.type === 'tasks') clickId('wsTasks');
        else if (hit.type === 'images') clickId('wsImageLibrary');
        else if (hit.type === 'projects' && global.ChatBotProjects) global.ChatBotProjects.open();
        else if (hit.type === 'files') clickId('wsKnowledge') || clickId('btnKnowledge');
    }

    function activate(index) {
        if (state.q === '') {
            var items = document.querySelectorAll('[data-quick]');
            state.active = Math.max(0, Math.min(index, items.length - 1));
            renderResults();
            return;
        }
        state.active = Math.max(0, Math.min(index, state.hits.length - 1));
        renderResults();
    }

    function chooseActive() {
        if (state.q === '') {
            var items = document.querySelectorAll('[data-quick]');
            var item = items[state.active];
            if (item) quickNav(item.getAttribute('data-quick'));
            return;
        }
        var hit = state.hits[state.active];
        if (hit) openHit(hit);
    }

    // -----------------------------------------------------------------------
    // Open / close / wiring
    // -----------------------------------------------------------------------

    function open() {
        var palette = get('commandPalette');
        if (!palette) return;
        palette.hidden = false;
        state.open = true;
        state.active = 0;
        renderTabs();
        renderResults();
        loadRecent();
        var input = get('paletteInput');
        if (input) {
            input.focus();
            input.select();
        }
    }

    function close() {
        var palette = get('commandPalette');
        if (palette) palette.hidden = true;
        state.open = false;
    }

    function install() {
        document.addEventListener('keydown', function (event) {
            if ((event.metaKey || event.ctrlKey) && (event.key === 'k' || event.key === 'K')) {
                event.preventDefault();
                if (state.open) close();
                else open();
            }
        });

        var trigger = get('btnSearchPopup');
        if (trigger) {
            trigger.addEventListener('click', function (event) {
                // Runs before script.js's legacy popup listener, which would
                // otherwise open a second search surface underneath.
                event.stopImmediatePropagation();
                event.preventDefault();
                open();
            });
        }

        var input = get('paletteInput');
        if (input) {
            input.addEventListener('input', scheduleSearch);
            input.addEventListener('keydown', function (event) {
                if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    activate(state.active + 1);
                } else if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    activate(state.active - 1);
                } else if (event.key === 'Enter') {
                    event.preventDefault();
                    chooseActive();
                } else if (event.key === 'Escape') {
                    close();
                }
            });
        }

        var tabs = get('paletteTabs');
        if (tabs) {
            tabs.addEventListener('click', function (event) {
                var button = event.target.closest('[data-palette-type]');
                if (!button) return;
                state.type = button.getAttribute('data-palette-type');
                renderTabs();
                search();
            });
        }

        var results = get('paletteResults');
        if (results) {
            results.addEventListener('click', function (event) {
                var quick = event.target.closest('[data-quick]');
                if (quick) {
                    quickNav(quick.getAttribute('data-quick'));
                    return;
                }
                var hit = event.target.closest('[data-hit-index]');
                if (hit) openHit(state.hits[Number(hit.getAttribute('data-hit-index'))]);
            });
        }

        var recent = get('paletteRecent');
        if (recent) {
            recent.addEventListener('click', function (event) {
                var button = event.target.closest('[data-recent]');
                if (!button || !input) return;
                input.value = button.getAttribute('data-recent');
                search();
            });
        }

        var clear = get('paletteClearRecent');
        if (clear) {
            clear.addEventListener('click', function () {
                fetch(API + '/history', { method: 'DELETE', credentials: 'same-origin' })
                    .then(function () {
                        state.recents = [];
                        renderRecent();
                    })
                    .catch(function () { /* nothing to report */ });
            });
        }

        for (var id of ['paletteDateFrom', 'paletteModel', 'paletteFileType', 'paletteTag']) {
            var el = get(id);
            if (el) el.addEventListener('change', search);
        }

        document.addEventListener('keydown', function (event) {
            if (event.key === 'Escape' && state.open) close();
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', install);
    } else {
        install();
    }

    global.ChatBotGlobalSearch = {
        open: open,
        close: close,
        search: search
    };
})(window);
