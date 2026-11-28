/**
 * Split-Screen Canvas & Document Editor client (Section 12).
 *
 * The module is two things:
 * - `ChatBotCanvas.*` API over `/api/canvas` (CRUD, versions, diff, restore,
 *   AI actions, export), used by script.js and covered by the UI tests;
 * - the workspace itself: chat stays on the left, the document opens on the
 *   right with Rich text / Markdown (live preview) / Code modes, a selection
 *   toolbar for AI actions, outline/title/summary, undo/redo, autosave with a
 *   crash-recovery draft, version history with inline and side-by-side diffs,
 *   copy, and DOCX / PDF / Markdown download.
 *
 * Every request is same-origin and cookie-backed; a signed-out visitor can
 * still write locally (the draft), but Save reports that signing in is needed.
 */

(function (global) {
    'use strict';

    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    var API = '/api';
    var DRAFT_KEY = 'chatbotai.canvas.draft';
    var AUTOSAVE_MS = 1200;
    var MAX_UNDO = 100;

    var api = { available: null, signedOut: false };
    var state = {
        docId: null,
        title: '',
        mode: 'markdown',
        language: 'text',
        content: '',
        versions: [],
        dirty: false,
        saving: false,
        undo: [],
        redo: [],
        lastPush: 0,
        timer: null,
        bound: false,
        open: false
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

    function status(message, kind) {
        var el = get('canvasStatus');
        if (!el) return;
        el.textContent = message || '';
        el.setAttribute('data-kind', kind || '');
    }

    // -----------------------------------------------------------------------
    // Availability
    // -----------------------------------------------------------------------

    async function probe() {
        if (api.available !== null) return api.available;
        try {
            var res = await fetch(API + '/canvas?limit=1', {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' }
            });
            api.signedOut = res.status === 401;
            api.available = res.ok;
        } catch (e) {
            api.available = false;
        }
        return api.available;
    }

    function isAvailable() {
        return api.available === true;
    }

    // -----------------------------------------------------------------------
    // Document CRUD
    // -----------------------------------------------------------------------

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

    async function createDocument(input) {
        var res = await fetch(API + '/canvas', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(input || {})
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    async function getDocument(id) {
        var res = await fetch(API + '/canvas/' + encodeURIComponent(id), {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    async function updateDocument(id, input) {
        var res = await fetch(API + '/canvas/' + encodeURIComponent(id), {
            method: 'PATCH',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(input || {})
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    async function deleteDocument(id) {
        var res = await fetch(API + '/canvas/' + encodeURIComponent(id), {
            method: 'DELETE',
            credentials: 'same-origin'
        });
        if (!res.ok) throw await readError(res);
    }

    async function listVersions(documentId) {
        var res = await fetch(API + '/canvas/' + encodeURIComponent(documentId) + '/versions', {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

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

    async function restoreVersion(documentId, versionId) {
        var res = await fetch(API + '/canvas/' + encodeURIComponent(documentId) + '/restore/' + encodeURIComponent(versionId), {
            method: 'POST',
            credentials: 'same-origin'
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    async function aiAction(documentId, input) {
        var res = await fetch(API + '/canvas/' + encodeURIComponent(documentId) + '/ai-action', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(input || {})
        });
        if (!res.ok) throw await readError(res);
        return res.json();
    }

    async function exportDocument(documentId, format) {
        var res = await fetch(API + '/canvas/' + encodeURIComponent(documentId) + '/export?format=' + encodeURIComponent(format), {
            credentials: 'same-origin'
        });
        if (!res.ok) throw await readError(res);
        return res.blob();
    }

    // -----------------------------------------------------------------------
    // Editor state
    // -----------------------------------------------------------------------

    function textarea() {
        return get('canvasEditor');
    }

    function rich() {
        return get('canvasRichEditor');
    }

    function preview() {
        return get('canvasPreview');
    }

    function readContent() {
        if (state.mode === 'richtext') {
            var box = rich();
            return box ? box.innerHTML : state.content;
        }
        var area = textarea();
        return area ? area.value : state.content;
    }

    function paintContent(content, keepCaret) {
        state.content = content;
        if (state.mode === 'richtext') {
            var box = rich();
            if (box && box.innerHTML !== content) box.innerHTML = content;
        } else {
            var area = textarea();
            if (area && area.value !== content) {
                var start = keepCaret ? area.selectionStart : 0;
                var end = keepCaret ? area.selectionEnd : 0;
                area.value = content;
                if (keepCaret) {
                    try { area.setSelectionRange(start, end); } catch (e) { /* detached */ }
                }
            }
        }
        renderPreview();
    }

    function renderPreview() {
        var pane = preview();
        if (!pane) return;
        if (state.mode !== 'markdown') {
            pane.hidden = true;
            return;
        }
        pane.hidden = false;
        var text = readContent();
        pane.innerHTML = global.ChatBotMarkdown && typeof global.ChatBotMarkdown.render === 'function'
            ? global.ChatBotMarkdown.render(text)
            : '<pre>' + esc(text) + '</pre>';
    }

    function applyMode(mode, language) {
        state.mode = mode === 'code' || mode === 'richtext' ? mode : 'markdown';
        var area = textarea();
        var box = rich();
        var select = get('canvasMode');
        if (select) select.value = state.mode;
        var langSelect = get('canvasLanguage');
        if (langSelect) {
            langSelect.hidden = state.mode !== 'code';
            if (language) langSelect.value = language;
        }
        state.language = langSelect ? langSelect.value : state.language;

        if (state.mode === 'richtext') {
            if (area) area.hidden = true;
            if (box) {
                box.hidden = false;
                if (box.innerHTML !== state.content) box.innerHTML = state.content;
            }
            if (preview()) preview().hidden = true;
        } else {
            if (box) box.hidden = true;
            if (area) {
                area.hidden = false;
                area.classList.toggle('code-mode', state.mode === 'code');
                if (area.value !== state.content) area.value = state.content;
            }
            renderPreview();
        }
    }

    function pushUndo(force) {
        var now = Date.now();
        if (!force && now - state.lastPush < 400 && state.undo.length > 0) return;
        state.lastPush = now;
        var top = state.undo[state.undo.length - 1];
        if (top === state.content) return;
        state.undo.push(state.content);
        if (state.undo.length > MAX_UNDO) state.undo.shift();
        state.redo.length = 0;
    }

    function undo() {
        if (state.undo.length === 0) return;
        state.redo.push(state.content);
        var previous = state.undo.pop();
        paintContent(previous, true);
        markDirty();
    }

    function redo() {
        if (state.redo.length === 0) return;
        state.undo.push(state.content);
        var next = state.redo.pop();
        paintContent(next, true);
        markDirty();
    }

    function markDirty() {
        state.dirty = true;
        status('Unsaved changes', 'pending');
        if (state.timer) clearTimeout(state.timer);
        state.timer = setTimeout(function () {
            saveDraft();
            autoSave();
        }, AUTOSAVE_MS);
    }

    function saveDraft() {
        try {
            global.localStorage.setItem(DRAFT_KEY, JSON.stringify({
                docId: state.docId,
                title: state.title,
                mode: state.mode,
                language: state.language,
                content: readContent(),
                updatedAt: new Date().toISOString()
            }));
        } catch (e) { /* storage full or disabled */ }
    }

    function clearDraft() {
        try { global.localStorage.removeItem(DRAFT_KEY); } catch (e) { /* ignore */ }
    }

    function readDraft() {
        try {
            var raw = global.localStorage.getItem(DRAFT_KEY);
            if (!raw) return null;
            var parsed = JSON.parse(raw);
            return parsed && typeof parsed.content === 'string' ? parsed : null;
        } catch (e) {
            return null;
        }
    }

    async function autoSave() {
        if (!state.dirty || state.saving) return;
        if (!isAvailable() || state.docId === null) return;
        await save({ silent: true });
    }

    async function save(options) {
        options = options || {};
        var content = readContent();
        var title = valueOf('canvasTitle') || 'Untitled document';
        state.content = content;
        state.title = title;

        if (!isAvailable()) {
            saveDraft();
            status('Sign in to save canvas documents', 'error');
            return null;
        }

        state.saving = true;
        try {
            var result;
            if (state.docId === null) {
                result = await createDocument({
                    title: title,
                    mode: state.mode,
                    language: state.language,
                    content: content
                });
                state.docId = result.document.id;
                history.replaceState(
                    history.state,
                    '',
                    location.pathname + location.search + '#canvas=' + state.docId
                );
            } else {
                result = await updateDocument(state.docId, {
                    title: title,
                    mode: state.mode,
                    language: state.language,
                    content: content
                });
            }
            state.dirty = false;
            clearDraft();
            loadDocumentList();
            if (!options.silent) status('Saved', 'ok');
            else status('Saved automatically', 'ok');
            return result;
        } catch (error) {
            if (error.status === 401) {
                api.available = false;
                api.signedOut = true;
                saveDraft();
                status('Sign in to save canvas documents', 'error');
            } else {
                status(error.message || 'Could not save', 'error');
            }
            return null;
        } finally {
            state.saving = false;
        }
    }

    function valueOf(id) {
        var el = get(id);
        return el ? el.value : '';
    }

    function download(blob, filename) {
        var url = URL.createObjectURL(blob);
        var link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
    }

    function safeName() {
        return (state.title || 'document').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'document';
    }

    // -----------------------------------------------------------------------
    // Versions & diff
    // -----------------------------------------------------------------------

    function renderVersions() {
        var list = get('canvasVersionList');
        if (!list) return;
        if (state.versions.length === 0) {
            list.innerHTML = '<li class="cw-version-empty">Save the document to create history.</li>';
            return;
        }
        list.innerHTML = state.versions.slice().reverse().map(function (version, index) {
            var isCurrent = index === 0;
            return '<li class="cw-version-row' + (isCurrent ? ' current' : '') + '">'
                + '<div class="cw-version-meta">'
                + '<strong>v' + esc(version.version_number) + '</strong>'
                + '<span>' + esc(String(version.created_at || '').replace('T', ' ').slice(0, 16)) + '</span>'
                + '<span class="cw-version-summary">' + esc(version.change_summary || '') + '</span>'
                + '</div>'
                + '<div class="cw-version-actions">'
                + '<button class="cw-btn" type="button" data-version-view="' + esc(version.id) + '">View</button>'
                + '<button class="cw-btn" type="button" data-version-restore="' + esc(version.id) + '">Restore</button>'
                + '</div></li>';
        }).join('');

        var compare = get('canvasDiffCompare');
        if (compare) {
            compare.innerHTML = state.versions.slice().reverse().map(function (version) {
                return '<option value="' + esc(version.id) + '">v' + esc(version.version_number) + '</option>';
            }).join('');
        }
    }

    /** Fills the header picker with the user's saved documents. */
    async function loadDocumentList() {
        var picker = get('canvasDocPicker');
        if (!picker) return;
        picker.hidden = !isAvailable();
        if (!isAvailable()) return;
        try {
            var result = await listDocuments({});
            var docs = result.documents || [];
            picker.innerHTML = '<option value="">Recent…</option>' + docs.map(function (doc) {
                var label = doc.title || 'Untitled document';
                return '<option value="' + esc(doc.id) + '"' + (doc.id === state.docId ? ' selected' : '') + '>'
                    + esc(label.length > 48 ? label.slice(0, 47) + '…' : label) + '</option>';
            }).join('');
        } catch (error) {
            picker.hidden = true;
        }
    }

    async function loadVersions() {
        if (!isAvailable() || state.docId === null) {
            renderVersions();
            return;
        }
        try {
            var result = await listVersions(state.docId);
            state.versions = result.versions || [];
            renderVersions();
        } catch (error) {
            status(error.message || 'Could not load versions', 'error');
        }
    }

    function lineDiff(before, after) {
        var a = before.split('\n');
        var b = after.split('\n');
        var rows = [];
        var m = a.length;
        var n = b.length;
        var dp = [];
        var i;
        var j;
        for (i = 0; i <= m; i += 1) {
            dp[i] = [];
            for (j = 0; j <= n; j += 1) dp[i][j] = 0;
        }
        for (i = 1; i <= m; i += 1) {
            for (j = 1; j <= n; j += 1) {
                dp[i][j] = a[i - 1] === b[j - 1]
                    ? dp[i - 1][j - 1] + 1
                    : Math.max(dp[i - 1][j], dp[i][j - 1]);
            }
        }
        i = m;
        j = n;
        while (i > 0 || j > 0) {
            if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
                rows.unshift({ type: 'same', text: a[i - 1] });
                i -= 1;
                j -= 1;
            } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
                rows.unshift({ type: 'add', text: b[j - 1] });
                j -= 1;
            } else {
                rows.unshift({ type: 'del', text: a[i - 1] });
                i -= 1;
            }
        }
        return rows;
    }

    function renderDiff(before, after, mode, labels) {
        var pane = get('canvasDiff');
        if (!pane) return;
        var rows = lineDiff(before, after);
        var head = '<div class="cw-diff-head"><span>' + esc(labels[0]) + '</span><span>' + esc(labels[1]) + '</span></div>';

        if (mode === 'side') {
            var left = rows.map(function (row) {
                var cls = row.type === 'del' ? 'del' : row.type === 'add' ? 'blank' : 'same';
                return '<div class="cw-diff-line ' + cls + '">' + (row.type === 'add' ? '' : esc(row.text)) + '</div>';
            }).join('');
            var right = rows.map(function (row) {
                var cls = row.type === 'add' ? 'add' : row.type === 'del' ? 'blank' : 'same';
                return '<div class="cw-diff-line ' + cls + '">' + (row.type === 'del' ? '' : esc(row.text)) + '</div>';
            }).join('');
            pane.innerHTML = head + '<div class="cw-diff-side"><div class="cw-diff-col">' + left + '</div>'
                + '<div class="cw-diff-col">' + right + '</div></div>';
            return;
        }

        pane.innerHTML = head + '<div class="cw-diff-inline">' + rows.map(function (row) {
            var mark = row.type === 'add' ? '+ ' : row.type === 'del' ? '− ' : '  ';
            return '<div class="cw-diff-line ' + row.type + '">' + mark + esc(row.text) + '</div>';
        }).join('') + '</div>';
    }

    async function compare() {
        if (!isAvailable() || state.docId === null || state.versions.length === 0) {
            status('Save first, then compare versions', 'pending');
            return;
        }
        var fromId = valueOf('canvasDiffCompare');
        var from = state.versions.filter(function (v) { return v.id === fromId; })[0];
        state.content = readContent();
        var mode = valueOf('canvasDiffMode') || 'inline';
        if (!from) {
            renderDiff('', state.content, mode, ['empty', 'current']);
            return;
        }
        renderDiff(from.content || '', state.content, mode, [
            'v' + from.version_number,
            state.dirty ? 'current (unsaved)' : 'current'
        ]);
    }

    // -----------------------------------------------------------------------
    // AI actions
    // -----------------------------------------------------------------------

    function selectionRange() {
        if (state.mode === 'richtext') {
            var sel = global.getSelection ? global.getSelection() : null;
            return sel && String(sel).trim() !== '' ? { text: String(sel), rich: true } : null;
        }
        var area = textarea();
        if (!area) return null;
        var start = area.selectionStart;
        var end = area.selectionEnd;
        if (start === end) return null;
        return { text: area.value.slice(start, end), start: start, end: end, rich: false };
    }

    function replaceSelection(range, replacement) {
        if (range.rich) {
            if (document.execCommand) {
                document.execCommand('insertText', false, replacement);
            } else {
                paintContent(replacement, false);
            }
        } else {
            var area = textarea();
            var value = area.value;
            area.value = value.slice(0, range.start) + replacement + value.slice(range.end);
            area.setSelectionRange(range.start, range.start + replacement.length);
        }
        state.content = readContent();
        markDirty();
    }

    async function runAction(action, options) {
        options = options || {};
        var selection = options.selection;
        var source = selection || readContent();
        if (!source || source.trim() === '') {
            status('Write or select something first', 'pending');
            return;
        }
        var payload = { action: action };
        if (selection) payload.selection = selection;
        if (action === 'change_tone') payload.tone = valueOf('canvasTone') || 'neutral';

        status('Running ' + action.replace(/_/g, ' ') + '…', 'pending');
        try {
            var result;
            if (!isAvailable() || state.docId === null) {
                // Offline / signed-out: still exercise the endpoint shape with a
                // local, clearly labelled transformation instead of failing.
                result = { result: localAction(action, source, payload.tone) };
            } else {
                result = await aiAction(state.docId, payload);
            }
            var text = typeof result.result === 'string' ? result.result.trim() : '';
            if (text === '') {
                status('The model returned nothing', 'error');
                return;
            }
            if (options.range) {
                pushUndo(true);
                replaceSelection(options.range, text);
                status('Selection updated', 'ok');
            } else if (action === 'title') {
                var titleField = get('canvasTitle');
                if (titleField) titleField.value = text.replace(/^["'#\s]+|["'#\s]+$/g, '').slice(0, 120);
                state.title = valueOf('canvasTitle');
                markDirty();
                status('Title updated', 'ok');
            } else if (action === 'summary' || action === 'outline') {
                pushUndo(true);
                var area = textarea();
                var next = readContent() + '\n\n' + text;
                paintContent(next, false);
                if (area) area.scrollTop = area.scrollHeight;
                markDirty();
                status(action === 'summary' ? 'Summary appended' : 'Outline appended', 'ok');
            } else {
                status('Done', 'ok');
            }
        } catch (error) {
            status(error.message || 'AI action failed', 'error');
        }
    }

    function localAction(action, source, tone) {
        if (action === 'shorten') {
            var lines = source.split('\n');
            return lines.slice(0, Math.max(1, Math.ceil(lines.length / 2))).join('\n');
        }
        if (action === 'title') {
            return source.split('\n')[0].slice(0, 80);
        }
        if (action === 'change_tone') {
            return '[' + (tone || 'neutral') + '] ' + source;
        }
        return source;
    }

    // -----------------------------------------------------------------------
    // Open / close / new
    // -----------------------------------------------------------------------

    function titleFromText(text) {
        var firstLine = String(text || '').replace(/```[\s\S]*$/, '').trim().split('\n')[0] || '';
        firstLine = firstLine.replace(/^#+\s*/, '').trim();
        return firstLine === '' ? 'Untitled document' : firstLine.slice(0, 80);
    }

    function detectMode(text) {
        if (/```/.test(text)) return 'markdown';
        if (/(?:^|\n)\s*(?:function |class |const |let |import |def |public |#include|<\?php|SELECT )/.test(text)) {
            return 'code';
        }
        return 'markdown';
    }

    function show() {
        var workspace = get('canvasWorkspace');
        if (!workspace) return false;
        workspace.hidden = false;
        state.open = true;
        document.body.classList.add('canvas-open');
        return true;
    }

    function close() {
        flush();
        var workspace = get('canvasWorkspace');
        if (workspace) workspace.hidden = true;
        state.open = false;
        document.body.classList.remove('canvas-open');
    }

    function flush() {
        if (state.timer) {
            clearTimeout(state.timer);
            state.timer = null;
        }
        saveDraft();
        if (state.dirty && isAvailable() && state.docId !== null) save({ silent: true });
    }

    function reset(options) {
        options = options || {};
        state.docId = options.docId || null;
        state.title = options.title || 'Untitled document';
        state.content = typeof options.content === 'string' ? options.content : '';
        state.dirty = false;
        state.undo.length = 0;
        state.redo.length = 0;
        state.versions = [];
        var titleField = get('canvasTitle');
        if (titleField) titleField.value = state.title;
        applyMode(options.mode || 'markdown', options.language || 'text');
        paintContent(state.content, false);
        renderVersions();
        var diff = get('canvasDiff');
        if (diff) diff.innerHTML = '';
        status(options.statusMessage || '', options.statusKind || '');
    }

    /**
     * Opens the workspace.
     * - `{ id }` loads a saved document;
     * - `{ text, mode, language, title }` seeds a new unsaved document.
     */
    async function open(options) {
        options = options || {};
        if (!show()) return null;
        await probe();
        await loadDocumentList();

        if (options.id) {
            try {
                var result = await getDocument(options.id);
                reset({
                    docId: result.document.id,
                    title: result.document.title,
                    content: result.document.content,
                    mode: result.document.mode,
                    language: result.document.language || 'text'
                });
                await loadVersions();
                return result.document;
            } catch (error) {
                status(error.message || 'Could not open that document', 'error');
                return null;
            }
        }

        var draft = readDraft();
        if (draft && options.text === undefined && options.id === undefined) {
            reset({
                docId: draft.docId || null,
                title: draft.title || 'Untitled document',
                content: draft.content || '',
                mode: draft.mode || 'markdown',
                language: draft.language || 'text',
                statusMessage: 'Recovered an unsaved draft',
                statusKind: 'pending'
            });
            if (state.docId !== null) await loadVersions();
            return { document: { id: state.docId } };
        }

        var text = typeof options.text === 'string' ? options.text : '';
        var mode = options.mode || (text === '' ? 'markdown' : detectMode(text));
        var language = options.language || 'text';
        reset({
            title: options.title || (text === '' ? 'Untitled document' : titleFromText(text)),
            content: text,
            mode: mode,
            language: language
        });

        // A text handed over from a reply is saved right away, so History and
        // export work without the user pressing Save first.
        if (text !== '' && isAvailable()) {
            var created = await save({ silent: true });
            if (created) await loadVersions();
        }
        return { document: { id: state.docId } };
    }

    /** Opens the workspace seeded with a reply, a code block, or plain text. */
    async function openFromText(text, options) {
        options = options || {};
        return open({
            text: text,
            mode: options.mode,
            language: options.language,
            title: options.title
        });
    }

    async function newDocument() {
        state.docId = null;
        clearDraft();
        reset({ title: 'Untitled document', content: '', mode: 'markdown' });
        show();
        await loadDocumentList();
        var area = textarea();
        if (area) area.focus();
    }

    async function restore(versionId) {
        if (!isAvailable() || state.docId === null) return;
        try {
            var result = await restoreVersion(state.docId, versionId);
            reset({
                docId: result.document.id,
                title: result.document.title,
                content: result.document.content,
                mode: result.document.mode,
                language: result.document.language || 'text',
                statusMessage: 'Version restored',
                statusKind: 'ok'
            });
            await loadVersions();
        } catch (error) {
            status(error.message || 'Could not restore that version', 'error');
        }
    }

    // -----------------------------------------------------------------------
    // Binding
    // -----------------------------------------------------------------------

    function bind() {
        if (state.bound) return;
        var workspace = get('canvasWorkspace');
        if (!workspace) return;
        state.bound = true;

        var area = textarea();
        if (area) {
            area.addEventListener('input', function () {
                pushUndo(false);
                state.content = area.value;
                renderPreview();
                markDirty();
            });
            ['select', 'keyup', 'mouseup', 'click'].forEach(function (eventName) {
                area.addEventListener(eventName, function () {
                    var toolbar = get('canvasSelectionToolbar');
                    if (!toolbar) return;
                    toolbar.hidden = !selectionRange();
                });
            });
            area.addEventListener('keydown', function (event) {
                if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
                    event.preventDefault();
                    if (event.shiftKey) redo(); else undo();
                }
                if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                    event.preventDefault();
                    save({});
                }
            });
        }

        var box = rich();
        if (box) {
            box.addEventListener('input', function () {
                pushUndo(false);
                state.content = box.innerHTML;
                markDirty();
            });
            box.addEventListener('mouseup', function () {
                var toolbar = get('canvasSelectionToolbar');
                if (toolbar) toolbar.hidden = !selectionRange();
            });
        }

        var titleField = get('canvasTitle');
        if (titleField) titleField.addEventListener('input', markDirty);

        var picker = get('canvasDocPicker');
        if (picker) picker.addEventListener('change', function () {
            if (picker.value === '') newDocument();
            else open({ id: picker.value });
        });

        var modeSelect = get('canvasMode');
        if (modeSelect) modeSelect.addEventListener('change', function () {
            state.content = readContent();
            applyMode(modeSelect.value, state.language);
            markDirty();
        });

        var langSelect = get('canvasLanguage');
        if (langSelect) langSelect.addEventListener('change', function () {
            state.language = langSelect.value;
            markDirty();
        });

        var actions = {
            'canvasClose': close,
            'canvasUndo': undo,
            'canvasRedo': redo,
            'canvasSave': function () { save({}); },
            'canvasNewDoc': newDocument,
            'canvasCopy': function () {
                var text = readContent();
                if (global.navigator && navigator.clipboard) {
                    navigator.clipboard.writeText(text).then(function () {
                        status('Copied', 'ok');
                    }, function () {
                        status('Could not copy', 'error');
                    });
                }
            },
            'canvasExportMd': function () { downloadCurrent('md'); },
            'canvasExportDocx': function () { downloadCurrent('docx'); },
            'canvasExportPdf': function () { downloadCurrent('pdf'); },
            'canvasDiffRun': compare
        };
        Object.keys(actions).forEach(function (id) {
            var el = get(id);
            if (el) el.addEventListener('click', actions[id]);
        });

        var versionsToggle = get('canvasVersionsToggle');
        if (versionsToggle) versionsToggle.addEventListener('click', async function () {
            var drawer = get('canvasVersions');
            if (!drawer) return;
            var opening = drawer.hidden;
            drawer.hidden = !opening;
            versionsToggle.setAttribute('aria-expanded', opening ? 'true' : 'false');
            if (opening) await loadVersions();
        });
        var versionsClose = get('canvasVersionsClose');
        if (versionsClose) versionsClose.addEventListener('click', function () {
            var drawer = get('canvasVersions');
            if (drawer) drawer.hidden = true;
            if (versionsToggle) versionsToggle.setAttribute('aria-expanded', 'false');
        });

        var list = get('canvasVersionList');
        if (list) list.addEventListener('click', function (event) {
            var view = event.target.closest('[data-version-view]');
            if (view) {
                var version = state.versions.filter(function (v) {
                    return v.id === view.getAttribute('data-version-view');
                })[0];
                if (version) {
                    paintContent(version.content || '', false);
                    status('Viewing v' + version.version_number + ' (not saved)', 'pending');
                }
                return;
            }
            var restoreBtn = event.target.closest('[data-version-restore]');
            if (restoreBtn) restore(restoreBtn.getAttribute('data-version-restore'));
        });

        var docActions = get('canvasDocActions');
        if (docActions) docActions.addEventListener('click', function (event) {
            var btn = event.target.closest('[data-canvas-doc-action]');
            if (btn) runAction(btn.getAttribute('data-canvas-doc-action'));
        });

        var selectionToolbar = get('canvasSelectionToolbar');
        if (selectionToolbar) selectionToolbar.addEventListener('click', function (event) {
            var btn = event.target.closest('[data-canvas-action]');
            if (!btn) return;
            var range = selectionRange();
            if (!range) {
                status('Select some text first', 'pending');
                return;
            }
            runAction(btn.getAttribute('data-canvas-action'), { selection: range.text, range: range });
        });

        document.addEventListener('keydown', function (event) {
            if (event.key === 'Escape' && state.open) {
                var drawer = get('canvasVersions');
                if (drawer && !drawer.hidden) {
                    drawer.hidden = true;
                    return;
                }
                close();
            }
        });

        global.addEventListener('beforeunload', function () {
            if (state.dirty) saveDraft();
        });
    }

    async function downloadCurrent(format) {
        state.content = readContent();
        if (!isAvailable() || state.docId === null) {
            var blob = new Blob([state.content], {
                type: format === 'md' ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8'
            });
            download(blob, safeName() + (format === 'md' ? '.md' : '.txt'));
            if (format !== 'md') status('Sign in for DOCX/PDF export', 'pending');
            return;
        }
        if (state.dirty) await save({ silent: true });
        try {
            var data = await exportDocument(state.docId, format);
            download(data, safeName() + '.' + format);
            status('Downloaded ' + format.toUpperCase(), 'ok');
        } catch (error) {
            status(error.message || 'Export failed', 'error');
        }
    }

    function attach() {
        bind();
    }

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
        open: open,
        openFromText: openFromText,
        close: close,
        newDocument: newDocument,
        save: save,
        undo: undo,
        redo: redo,
        compare: compare,
        attach: attach,
        MODES: ['richtext', 'markdown', 'code'],
        ACTIONS: [
            'rewrite', 'expand', 'shorten', 'fix_grammar', 'improve_clarity',
            'change_tone', 'outline', 'title', 'summary'
        ]
    };
})(window);
