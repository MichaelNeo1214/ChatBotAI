/**
 * Split-Screen Canvas & Document Editor client (Section 12).
 *
 * Talks to `/api/canvas` when this origin serves them (the Express app does;
 * the serverless deployment may not), and degrades to a no-op otherwise so
 * the rest of the app keeps working unchanged.
 *
 * Everything here is additive: markup lives in index.html, styling in
 * css/style.css, and `js/script.js` opts in by calling `ChatBotCanvas.*`
 * before rendering the Canvas workspace and the "Open in Canvas" controls.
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
            var res = await fetch(API + '/canvas?limit=1', {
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
    // Document CRUD
    // -----------------------------------------------------------------------

    /** List the user's canvas documents. Returns { documents, total }. */
    async function listDocuments(filters) {
        filters = filters || {};
        var params = new URLSearchParams();
        if (filters.search) params.append('search', filters.search);

        var res = await fetch(API + '/canvas?' + params.toString(), {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    /** Create a canvas document. Returns { document }. */
    async function createDocument(input) {
        var res = await fetch(API + '/canvas', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(input)
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    /** Get one canvas document by id. Returns { document }. */
    async function getDocument(id) {
        var res = await fetch(API + '/canvas/' + encodeURIComponent(id), {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    /** Update a canvas document. Returns { document, versionCreated }. */
    async function updateDocument(id, input) {
        var res = await fetch(API + '/canvas/' + encodeURIComponent(id), {
            method: 'PATCH',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(input)
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    /** Delete a canvas document. */
    async function deleteDocument(id) {
        var res = await fetch(API + '/canvas/' + encodeURIComponent(id), {
            method: 'DELETE',
            credentials: 'same-origin'
        });
        if (!res.ok) throw await readError(res);
    }

    // -----------------------------------------------------------------------
    // Versions
    // -----------------------------------------------------------------------

    /** List versions for a document. Returns { versions }. */
    async function listVersions(documentId) {
        var res = await fetch(API + '/canvas/' + encodeURIComponent(documentId) + '/versions', {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    /** Diff between two versions. Returns { from, to, diff }. */
    async function diffVersions(documentId, from, to) {
        var params = new URLSearchParams();
        if (from) params.append('from', from);
        if (to) params.append('to', to);

        var res = await fetch(API + '/canvas/' + encodeURIComponent(documentId) + '/diff?' + params.toString(), {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    /** Restore a version. Returns { document }. */
    async function restoreVersion(documentId, versionId) {
        var res = await fetch(API + '/canvas/' + encodeURIComponent(documentId) + '/restore/' + encodeURIComponent(versionId), {
            method: 'POST',
            credentials: 'same-origin'
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    // -----------------------------------------------------------------------
    // AI actions
    // -----------------------------------------------------------------------

    /** Run an AI inline action or document generator. Returns { result, action, source }. */
    async function aiAction(documentId, input) {
        var res = await fetch(API + '/canvas/' + encodeURIComponent(documentId) + '/ai-action', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(input)
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    // -----------------------------------------------------------------------
    // Export
    // -----------------------------------------------------------------------

    /** Export a document. Returns a downloadable Blob (or triggers download). */
    async function exportDocument(documentId, format) {
        var res = await fetch(API + '/canvas/' + encodeURIComponent(documentId) + '/export?format=' + encodeURIComponent(format), {
            credentials: 'same-origin'
        });
        if (!res.ok) throw await readError(res);
        return res.blob();
    }

    // -----------------------------------------------------------------------
    // Public API
    // -----------------------------------------------------------------------

    global.ChatBotCanvas = {
        probe: probe,
        isAvailable: isAvailable,
        list: listDocuments,
        create: createDocument,
        get: getDocument,
        update: updateDocument,
        delete: deleteDocument,
        versions: listVersions,
        diff: diffVersions,
        restore: restoreVersion,
        aiAction: aiAction,
        export: exportDocument,
        MODES: ['richtext', 'markdown', 'code'],
        ACTIONS: [
            'rewrite', 'expand', 'shorten', 'fix_grammar', 'improve_clarity',
            'change_tone', 'outline', 'title', 'summary'
        ]
    };
})(window);
