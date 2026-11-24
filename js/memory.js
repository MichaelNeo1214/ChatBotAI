/**
 * Persistent Memory System client (Section 8).
 *
 * Talks to `/api/memories` when this origin serves them (the Express app does;
 * the serverless deployment may not), and degrades to a no-op otherwise so
 * the rest of the app keeps working unchanged.
 *
 * Everything here is additive: markup lives in index.html, styling in
 * css/style.css, and `js/script.js` opts in by calling `ChatBotMemory.*`
 * before rendering the Memory drawer and the Personalization panel.
 */

(function (global) {
    'use strict';

    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    var API = '/api';
    var state = { available: null };

    function get(id) {
        return document.getElementById(id);
    }

    function esc(value) {
        return String(value == null ? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    async function readError(res) {
        var message = 'Request failed (' + res.status + ')';
        try {
            var body = await res.json();
            if (body && body.error) message = body.error.message || message;
        } catch (e) { /* non-JSON error body */ }
        var error = new Error(message);
        error.status = res.status;
        return error;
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

    /** List memories with optional filters. Returns { memories, total }. */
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

    /** Create a memory. Returns { memory, conflicts }. */
    async function createMemory(input) {
        var res = await fetch(API + '/memories', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(input)
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    /** Update a memory by id. Returns { memory }. */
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

    /** Delete a single memory by id. */
    async function deleteMemory(id) {
        var res = await fetch(API + '/memories/' + encodeURIComponent(id), {
            method: 'DELETE',
            credentials: 'same-origin'
        });
        if (!res.ok) throw await readError(res);
    }

    /** Clear all memories for the signed-in user. Returns { cleared }. */
    async function clearAllMemories() {
        var res = await fetch(API + '/memories', {
            method: 'DELETE',
            credentials: 'same-origin'
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    /** Purge expired memories (admin/maintenance). Returns { purged }. */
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

    /** Get current user's settings. Returns { settings }. */
    async function getSettings() {
        var res = await fetch(API + '/settings', {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    /** Get personalization subset. Returns { personalization }. */
    async function getPersonalization() {
        var res = await fetch(API + '/settings/personalization', {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    /** Update personalization fields. Returns { settings }. */
    async function updatePersonalization(input) {
        var res = await fetch(API + '/settings', {
            method: 'PATCH',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(input)
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    // -----------------------------------------------------------------------
    // Public API
    // -----------------------------------------------------------------------

    global.ChatBotMemory = {
        probe: probe,
        isAvailable: isAvailable,
        list: listMemories,
        create: createMemory,
        update: updateMemory,
        delete: deleteMemory,
        clearAll: clearAllMemories,
        purgeExpired: purgeExpiredMemories,
        getSettings: getSettings,
        getPersonalization: getPersonalization,
        updatePersonalization: updatePersonalization,
        // Valid categories for the UI to render.
        CATEGORIES: [
            'preferences', 'projects', 'learning', 'work', 'instructions', 'general'
        ]
    };
})(window);
