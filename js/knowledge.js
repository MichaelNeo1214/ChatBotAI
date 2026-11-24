/**
 * Files & knowledge base client.
 *
 * Talks to /api/knowledge/*:
 *
 *   the drawer        upload (drag-drop + multi-select, with progress), the file
 *                     library (parse status, page preview, re-process, delete,
 *                     "use in chat"), and knowledge-base management
 *   the composer      a knowledge-base selector; while one is chosen, a message
 *                     is answered by /api/knowledge/ask and the reply carries
 *                     clickable page-level citations
 *
 * Everything is additive and feature-detected: a deployment without the routes
 * (or a signed-out visitor) hides the entry points instead of failing.
 */
(function () {
    'use strict';

    var state = {
        available: false,
        checked: false,
        baseId: '',
        bases: [],
        files: [],
        tab: 'files',
        busy: false
    };

    function get(id) { return document.getElementById(id); }

    function setStatus(text, isError) {
        var node = get('knowledgeStatus');
        if (!node) return;
        node.textContent = text || '';
        node.classList.toggle('is-error', !!isError);
    }

    function formatBytes(bytes) {
        var value = Number(bytes) || 0;
        if (value < 1024) return value + ' B';
        if (value < 1024 * 1024) return Math.round(value / 1024) + ' KB';
        return (Math.round((value / (1024 * 1024)) * 10) / 10) + ' MB';
    }

    /** A fetch wrapper that turns an error envelope into a real Error. */
    async function request(path, options) {
        var response = await fetch(path, Object.assign({ credentials: 'same-origin' }, options || {}));
        var body = null;
        try { body = await response.json(); } catch (e) { body = null; }

        if (response.status === 401) {
            state.available = false;
            throw new Error('Sign in to use your files and knowledge bases.');
        }
        if (!response.ok) {
            var message = body && body.error && body.error.message ? body.error.message : 'Request failed (' + response.status + ').';
            var error = new Error(message);
            error.code = body && body.error ? body.error.code : 'request_failed';
            throw error;
        }
        return body;
    }

    // ---------------------------------------------------------------------
    // Availability
    // ---------------------------------------------------------------------

    async function probe() {
        if (state.checked) return state.available;
        state.checked = true;
        try {
            await request('/api/knowledge/bases');
            state.available = true;
        } catch (e) {
            state.available = false;
        }
        var wrap = get('kbWrap');
        if (wrap) wrap.hidden = !state.available;
        return state.available;
    }

    function available() { return state.available; }

    // ---------------------------------------------------------------------
    // Drawer
    // ---------------------------------------------------------------------

    async function open() {
        var drawer = get('knowledgeDrawer');
        if (!drawer) return;
        drawer.hidden = false;

        if (!(await probe())) {
            setStatus('Sign in to keep files, build a knowledge base and get cited answers.', true);
            renderEmptyFiles('Sign in to upload files.');
            return;
        }

        setStatus('Loading…');
        try {
            await Promise.all([loadBases(), loadFiles()]);
            setStatus('');
        } catch (e) {
            setStatus(e.message, true);
        }
    }

    function close() {
        var drawer = get('knowledgeDrawer');
        if (drawer) drawer.hidden = true;
        closePreview();
    }

    function switchTab(tab) {
        state.tab = tab === 'bases' ? 'bases' : 'files';

        var filesPanel = get('kbFilesPanel');
        var basesPanel = get('kbBasesPanel');
        if (filesPanel) filesPanel.hidden = state.tab !== 'files';
        if (basesPanel) basesPanel.hidden = state.tab !== 'bases';

        var filesTab = get('kbTabFiles');
        var basesTab = get('kbTabBases');
        if (filesTab) {
            filesTab.classList.toggle('active', state.tab === 'files');
            filesTab.setAttribute('aria-selected', state.tab === 'files' ? 'true' : 'false');
        }
        if (basesTab) {
            basesTab.classList.toggle('active', state.tab === 'bases');
            basesTab.setAttribute('aria-selected', state.tab === 'bases' ? 'true' : 'false');
        }
    }

    // ---------------------------------------------------------------------
    // Upload
    // ---------------------------------------------------------------------

    function uploadRow(name) {
        var list = get('knowledgeUploads');
        if (!list) return null;
        list.hidden = false;

        var row = document.createElement('div');
        row.className = 'kb-upload';

        var label = document.createElement('span');
        label.className = 'kb-upload-name';
        label.textContent = name;

        var bar = document.createElement('div');
        bar.className = 'kb-progress';
        var fill = document.createElement('div');
        fill.className = 'kb-progress-fill';
        bar.appendChild(fill);

        var pct = document.createElement('span');
        pct.className = 'kb-upload-pct';
        pct.textContent = '0%';

        row.appendChild(label);
        row.appendChild(bar);
        row.appendChild(pct);
        list.appendChild(row);

        return {
            progress: function (value) {
                fill.style.width = value + '%';
                pct.textContent = value + '%';
            },
            fail: function (text) {
                row.classList.add('is-error');
                pct.textContent = 'failed';
                pct.title = text;
            },
            done: function () {
                row.classList.add('is-done');
                pct.textContent = 'done';
                window.setTimeout(function () { if (row.parentNode) row.parentNode.removeChild(row); if (list && !list.hasChildNodes()) list.hidden = true; }, 1200);
            }
        };
    }

    function readAsBase64(file) {
        return new Promise(function (resolve, reject) {
            var reader = new FileReader();
            reader.onload = function () {
                var result = String(reader.result || '');
                var comma = result.indexOf(',');
                resolve(comma === -1 ? '' : result.slice(comma + 1));
            };
            reader.onerror = function () { reject(new Error('Could not read ' + file.name)); };
            reader.readAsDataURL(file);
        });
    }

    /** One file, over XHR so the progress bar reflects the real upload. */
    function uploadOne(file, ui) {
        return new Promise(function (resolve, reject) {
            readAsBase64(file).then(function (content) {
                var expiry = get('knowledgeExpiry');
                var hours = expiry && expiry.value ? Number(expiry.value) : null;

                var xhr = new XMLHttpRequest();
                xhr.open('POST', '/api/knowledge/files');
                xhr.setRequestHeader('Content-Type', 'application/json');

                xhr.upload.onprogress = function (event) {
                    if (event.lengthComputable) ui.progress(Math.round((event.loaded / event.total) * 100));
                };

                xhr.onload = function () {
                    var body = null;
                    try { body = JSON.parse(xhr.responseText); } catch (e) { body = null; }
                    if (xhr.status >= 200 && xhr.status < 300) {
                        ui.progress(100);
                        resolve(body);
                        return;
                    }
                    var message = body && body.error && body.error.message ? body.error.message : 'Upload failed (' + xhr.status + ').';
                    reject(new Error(message));
                };
                xhr.onerror = function () { reject(new Error('Upload failed. Check your connection.')); };

                xhr.send(JSON.stringify({
                    filename: file.name,
                    mimeType: file.type || undefined,
                    content: content,
                    knowledgeBaseId: state.baseId || undefined,
                    expiresInHours: hours || undefined
                }));
            }).catch(reject);
        });
    }

    async function uploadFiles(fileList) {
        if (!fileList || fileList.length === 0) return;
        if (state.busy) { setStatus('An upload is already running.', true); return; }

        state.busy = true;
        setStatus('');

        var files = Array.prototype.slice.call(fileList);
        var succeeded = 0;

        for (var i = 0; i < files.length; i += 1) {
            var file = files[i];
            var ui = uploadRow(file.name + ' · ' + formatBytes(file.size));
            try {
                var body = await uploadOne(file, ui || { progress: function () {} });
                if (ui) ui.done();
                succeeded += 1;

                if (body && body.notes && body.notes.indexOf('no_text_layer_image') !== -1) {
                    setStatus(file.name + ': stored, but it has no text layer to search.');
                }
            } catch (error) {
                if (ui) ui.fail(error.message);
                setStatus(file.name + ': ' + error.message, true);
            }
        }

        state.busy = false;
        if (succeeded > 0) {
            if (state.available) await loadFiles();
            setStatus(succeeded === 1 ? '1 file indexed.' : succeeded + ' files indexed.');
        }
    }

    // ---------------------------------------------------------------------
    // File library
    // ---------------------------------------------------------------------

    async function loadFiles() {
        var body = await request('/api/knowledge/files');
        state.files = body && Array.isArray(body.files) ? body.files : [];
        renderFiles();
    }

    function renderEmptyFiles(text) {
        var list = get('knowledgeFiles');
        if (!list) return;
        list.innerHTML = '';
        var empty = document.createElement('div');
        empty.className = 'kb-empty';
        empty.textContent = text;
        list.appendChild(empty);
    }

    function renderFiles() {
        var list = get('knowledgeFiles');
        if (!list) return;
        list.innerHTML = '';

        if (state.files.length === 0) {
            renderEmptyFiles('No files yet. Drop one above to index it.');
            return;
        }

        state.files.forEach(function (file) {
            var row = document.createElement('div');
            row.className = 'kb-file';

            var main = document.createElement('div');
            main.className = 'kb-file-main';

            var name = document.createElement('div');
            name.className = 'kb-file-name';
            name.textContent = file.filename;
            name.title = file.filename;

            var meta = document.createElement('div');
            meta.className = 'kb-file-meta';
            var bits = [formatBytes(file.size_bytes), file.mime_type];
            if (file.page_count) bits.push(file.page_count + (file.page_count === 1 ? ' unit' : ' units'));
            if (file.expires_at) bits.push('expires ' + new Date(file.expires_at).toLocaleDateString());
            meta.textContent = bits.join(' · ');

            var status = document.createElement('span');
            status.className = 'kb-badge ' + (file.parse_status === 'completed' ? 'ok' : file.parse_status === 'failed' ? 'bad' : 'pending');
            status.textContent = file.parse_status === 'completed'
                ? 'indexed'
                : file.parse_status === 'failed' ? 'failed' : file.parse_status;

            main.appendChild(name);
            main.appendChild(meta);
            main.appendChild(status);

            var actions = document.createElement('div');
            actions.className = 'kb-file-actions';

            actions.appendChild(actionButton('Preview', 'Preview ' + file.filename, function () { previewFile(file.id); }, file.parse_status === 'pending'));

            actions.appendChild(actionButton('Use', 'Attach ' + file.filename + ' to the next message', function () {
                useFile(file);
            }, file.parse_status !== 'completed'));

            actions.appendChild(actionButton('Re-index', 'Re-process ' + file.filename, function () {
                reprocessFile(file);
            }, state.busy));

            var remove = actionButton('Delete', 'Delete ' + file.filename, function () { deleteFile(file); }, false);
            remove.classList.add('danger');
            actions.appendChild(remove);

            row.appendChild(main);
            row.appendChild(actions);
            list.appendChild(row);
        });
    }

    function actionButton(label, ariaLabel, handler, disabled) {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'kb-action';
        button.textContent = label;
        button.setAttribute('aria-label', ariaLabel);
        if (disabled) button.disabled = true;
        button.addEventListener('click', function (event) {
            event.preventDefault();
            if (!button.disabled) handler();
        });
        return button;
    }

    async function reprocessFile(file) {
        setStatus('Re-indexing ' + file.filename + '…');
        try {
            await request('/api/knowledge/files/' + encodeURIComponent(file.id) + '/reprocess', { method: 'POST' });
            await loadFiles();
            setStatus(file.filename + ' re-indexed.');
        } catch (error) {
            setStatus(error.message, true);
        }
    }

    async function deleteFile(file) {
        setStatus('Deleting ' + file.filename + '…');
        try {
            var response = await fetch('/api/knowledge/files/' + encodeURIComponent(file.id), {
                method: 'DELETE',
                credentials: 'same-origin'
            });
            if (!response.ok && response.status !== 204) throw new Error('Could not delete ' + file.filename + '.');
            await loadFiles();
            await loadBases();
            setStatus(file.filename + ' deleted.');
        } catch (error) {
            setStatus(error.message, true);
        }
    }

    /** Attaches an indexed document's text to the composer for the next turn. */
    async function useFile(file) {
        setStatus('Reading ' + file.filename + '…');
        try {
            var body = await request('/api/knowledge/files/' + encodeURIComponent(file.id) + '/preview');
            var pages = body && Array.isArray(body.pages) ? body.pages : [];
            var text = pages.map(function (page) { return page.text; }).join('\n\n');
            if (text.trim() === '') {
                setStatus(file.filename + ' has no text to attach.', true);
                return;
            }
            document.dispatchEvent(new CustomEvent('chatbot:attach-document', {
                detail: { name: file.filename, text: text }
            }));
            setStatus(file.filename + ' attached to your next message.');
            close();
            var input = get('chatInput');
            if (input && typeof input.focus === 'function') input.focus();
        } catch (error) {
            setStatus(error.message, true);
        }
    }

    // ---------------------------------------------------------------------
    // Preview
    // ---------------------------------------------------------------------

    async function previewFile(fileId, page) {
        var dialog = get('knowledgePreview');
        var body = get('knowledgePreviewBody');
        if (!dialog || !body) return;

        body.innerHTML = '';
        dialog.hidden = false;

        var loading = document.createElement('div');
        loading.className = 'kb-empty';
        loading.textContent = 'Loading preview…';
        body.appendChild(loading);

        try {
            var payload = await request('/api/knowledge/files/' + encodeURIComponent(fileId) + '/preview');
            body.innerHTML = '';

            var pages = payload && Array.isArray(payload.pages) ? payload.pages : [];
            var notes = payload && Array.isArray(payload.notes) ? payload.notes : [];

            if (pages.length === 0) {
                var empty = document.createElement('div');
                empty.className = 'kb-empty';
                empty.textContent = 'No text was extracted from this file' + (notes.length ? ' (' + notes.join(', ') + ')' : '') + '.';
                body.appendChild(empty);
                return;
            }

            pages.forEach(function (entry) {
                var section = document.createElement('section');
                section.className = 'kb-page';
                section.setAttribute('data-page', String(entry.page));

                var heading = document.createElement('h4');
                heading.textContent = entry.label;
                section.appendChild(heading);

                var pre = document.createElement('pre');
                pre.className = 'kb-page-text';
                pre.textContent = entry.text;
                section.appendChild(pre);

                body.appendChild(section);
            });

            if (page !== undefined) {
                var target = body.querySelector('.kb-page[data-page="' + page + '"]');
                if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'start' });
            }
        } catch (error) {
            body.innerHTML = '';
            var failed = document.createElement('div');
            failed.className = 'kb-empty is-error';
            failed.textContent = error.message;
            body.appendChild(failed);
        }
    }

    function closePreview() {
        var dialog = get('knowledgePreview');
        if (dialog) dialog.hidden = true;
    }

    // ---------------------------------------------------------------------
    // Knowledge bases
    // ---------------------------------------------------------------------

    async function loadBases() {
        var body = await request('/api/knowledge/bases');
        var bases = body && Array.isArray(body.bases) ? body.bases : [];

        // The base list is cheap; its documents are fetched alongside so the
        // manager can show what each base holds without a second click.
        await Promise.all(bases.map(async function (base) {
            try {
                var documents = await request('/api/knowledge/bases/' + encodeURIComponent(base.id) + '/documents');
                base.documents = documents && Array.isArray(documents.documents) ? documents.documents : [];
            } catch (error) {
                base.documents = [];
            }
        }));

        state.bases = bases;
        renderBases();
        renderBaseOptions();
    }

    function renderBaseOptions() {
        var select = get('kbSelect');
        if (!select) return;

        var current = state.baseId;
        select.innerHTML = '';

        var none = document.createElement('option');
        none.value = '';
        none.textContent = 'No knowledge base';
        select.appendChild(none);

        state.bases.forEach(function (base) {
            var option = document.createElement('option');
            option.value = base.id;
            option.textContent = base.name + (base.document_count ? ' (' + base.document_count + ')' : '');
            select.appendChild(option);
        });

        var stillThere = state.bases.some(function (base) { return base.id === current; });
        state.baseId = stillThere ? current : '';
        select.value = state.baseId;
    }

    function renderBases() {
        var list = get('knowledgeBases');
        if (!list) return;
        list.innerHTML = '';

        if (state.bases.length === 0) {
            var empty = document.createElement('div');
            empty.className = 'kb-empty';
            empty.textContent = 'No knowledge bases yet. Create one to group documents.';
            list.appendChild(empty);
            return;
        }

        state.bases.forEach(function (base) {
            var row = document.createElement('div');
            row.className = 'kb-base';

            var main = document.createElement('div');
            main.className = 'kb-file-main';

            var name = document.createElement('div');
            name.className = 'kb-file-name';
            name.textContent = base.name;

            var meta = document.createElement('div');
            meta.className = 'kb-file-meta';
            meta.textContent = base.document_count + (base.document_count === 1 ? ' document' : ' documents') +
                ' · ' + base.chunk_count + ' chunks';

            main.appendChild(name);
            main.appendChild(meta);

            var actions = document.createElement('div');
            actions.className = 'kb-file-actions';

            actions.appendChild(actionButton('Use', 'Answer with ' + base.name, function () {
                setBase(base.id);
                switchTab('files');
                setStatus('Answers will use ' + base.name + '.');
            }, false));

            actions.appendChild(actionButton('Attach file', 'Attach an uploaded file to ' + base.name, function () {
                openReusePicker(base);
            }, false));

            actions.appendChild(actionButton('Rename', 'Rename ' + base.name, function () { renameBase(base); }, false));

            var remove = actionButton('Delete', 'Delete ' + base.name, function () { deleteBase(base); }, false);
            remove.classList.add('danger');
            actions.appendChild(remove);

            row.appendChild(main);
            row.appendChild(actions);
            list.appendChild(row);

            var documents = document.createElement('div');
            documents.className = 'kb-documents';
            (base.documents || []).forEach(function (doc) {
                var item = document.createElement('div');
                item.className = 'kb-document';

                var label = document.createElement('span');
                label.textContent = doc.filename + ' · ' + doc.chunk_count + ' chunks';
                item.appendChild(label);

                item.appendChild(actionButton('Preview', 'Preview ' + doc.filename, function () { previewFile(doc.file_id); }, false));
                item.appendChild(actionButton('Detach', 'Remove ' + doc.filename + ' from ' + base.name, function () {
                    detachDocument(base, doc);
                }, false));

                documents.appendChild(item);
            });

            if ((base.documents || []).length > 0) row.appendChild(documents);
            list.appendChild(row);
        });
    }

    async function createBase() {
        var input = get('knowledgeBaseName');
        if (!input) return;
        var name = (input.value || '').trim();
        if (name === '') { setStatus('Give the knowledge base a name.', true); return; }

        try {
            await request('/api/knowledge/bases', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: name })
            });
            input.value = '';
            await loadBases();
            setStatus('Created ' + name + '.');
        } catch (error) {
            setStatus(error.message, true);
        }
    }

    async function renameBase(base) {
        var name = window.prompt('Rename knowledge base', base.name);
        if (name === null) return;
        var trimmed = name.trim();
        if (trimmed === '') return;

        try {
            await request('/api/knowledge/bases/' + encodeURIComponent(base.id), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: trimmed })
            });
            await loadBases();
            setStatus('Renamed to ' + trimmed + '.');
        } catch (error) {
            setStatus(error.message, true);
        }
    }

    async function deleteBase(base) {
        if (!window.confirm('Delete "' + base.name + '" and its ' + base.document_count + ' document(s)?')) return;
        try {
            await request('/api/knowledge/bases/' + encodeURIComponent(base.id), { method: 'DELETE' });
            if (state.baseId === base.id) setBase('');
            await loadBases();
            setStatus(base.name + ' deleted.');
        } catch (error) {
            setStatus(error.message, true);
        }
    }

    /** Reuse picker: attach an already-uploaded file to a knowledge base. */
    function openReusePicker(base) {
        var modal = get('knowledgeReuse');
        var list = get('knowledgeReuseList');
        if (!modal || !list) return;

        list.innerHTML = '';

        if (state.files.length === 0) {
            var empty = document.createElement('div');
            empty.className = 'kb-empty';
            empty.textContent = 'Upload a file first.';
            list.appendChild(empty);
        }

        state.files.forEach(function (file) {
            list.appendChild(actionButton(file.filename, 'Attach ' + file.filename + ' to ' + base.name, async function () {
                try {
                    await request('/api/knowledge/bases/' + encodeURIComponent(base.id) + '/documents', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ fileId: file.id })
                    });
                    modal.hidden = true;
                    await loadBases();
                    setStatus(file.filename + ' attached to ' + base.name + '.');
                } catch (error) {
                    setStatus(error.message, true);
                }
            }, file.parse_status !== 'completed'));
        });

        modal.hidden = false;
    }

    async function detachDocument(base, doc) {
        try {
            await request(
                '/api/knowledge/bases/' + encodeURIComponent(base.id) + '/documents/' + encodeURIComponent(doc.id),
                { method: 'DELETE' }
            );
            await loadBases();
            setStatus(doc.filename + ' removed from ' + base.name + '.');
        } catch (error) {
            setStatus(error.message, true);
        }
    }

    function setBase(baseId) {
        state.baseId = baseId || '';
        var select = get('kbSelect');
        if (select) select.value = state.baseId;
        var wrap = get('kbWrap');
        if (wrap) wrap.classList.toggle('is-active', state.baseId !== '');
    }

    function activeBase() { return state.baseId; }

    /** True when the composer should answer from the knowledge base. */
    function wantsGrounded() { return state.available && state.baseId !== ''; }

    // ---------------------------------------------------------------------
    // Grounded ask
    // ---------------------------------------------------------------------

    /** Reads an SSE body, calling `onEvent(name, payload)` for every frame. */
    async function readSse(response, onEvent, signal) {
        if (!response.body || typeof response.body.getReader !== 'function') {
            throw new Error('This browser cannot stream the answer.');
        }

        var reader = response.body.getReader();
        var decoder = new TextDecoder();
        var buffer = '';

        while (true) {
            if (signal && signal.aborted) { try { reader.cancel(); } catch (e) {} return; }
            var step = await reader.read();
            if (step.done) break;

            buffer += decoder.decode(step.value, { stream: true }).replace(/\r\n/g, '\n');

            var boundary = buffer.indexOf('\n\n');
            while (boundary !== -1) {
                var block = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);

                var eventName = 'message';
                var dataLines = [];
                block.split('\n').forEach(function (line) {
                    if (line.indexOf('event:') === 0) eventName = line.slice(6).trim();
                    else if (line.indexOf('data:') === 0) dataLines.push(line.slice(5).replace(/^ /, ''));
                });

                if (dataLines.length > 0) {
                    var payload = dataLines.join('\n');
                    try { payload = JSON.parse(payload); } catch (e) {}
                    onEvent(eventName, payload);
                }
                boundary = buffer.indexOf('\n\n');
            }
        }
    }

    /**
     * Asks the knowledge base a question and streams the answer.
     *
     * Returns `{ content, citations }` so the caller can persist and decorate
     * the finished bubble exactly like a normal turn.
     */
    async function ask(options) {
        var response = await fetch('/api/knowledge/ask', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                question: options.message,
                knowledgeBaseId: state.baseId || undefined,
                model: options.model || undefined
            }),
            signal: options.signal
        });

        if (!response.ok) {
            var problem = null;
            try { problem = await response.json(); } catch (e) { problem = null; }
            var message = problem && problem.error && problem.error.message
                ? problem.error.message
                : 'The knowledge base could not answer (' + response.status + ').';
            if (response.status === 401) state.available = false;
            throw new Error(message);
        }

        if (!response.body || typeof response.body.getReader !== 'function') {
            var whole = await response.text();
            var answer = '';
            var citations = [];
            whole.split('\n\n').forEach(function (block) {
                var name = null;
                var data = null;
                block.split('\n').forEach(function (line) {
                    if (line.indexOf('event:') === 0) name = line.slice(6).trim();
                    if (line.indexOf('data:') === 0) { try { data = JSON.parse(line.slice(5).trim()); } catch (e) { data = null; } }
                });
                if (name === 'delta' && data && data.text) answer += data.text;
                if (name === 'done' && data && Array.isArray(data.citations)) citations = data.citations;
            });
            return { content: answer, citations: citations };
        }

        var content = '';
        var used = [];

        await readSse(response, function (name, payload) {
            if (name === 'delta' && payload && typeof payload.text === 'string') {
                content += payload.text;
                if (typeof options.onDelta === 'function') options.onDelta(payload.text);
            } else if (name === 'done' && payload) {
                if (Array.isArray(payload.citations)) used = payload.citations;
                if (typeof payload.content === 'string') content = payload.content;
            } else if (name === 'error' && payload && payload.message) {
                throw new Error(payload.message);
            }
        }, options.signal);

        return { content: content, citations: used };
    }

    // ---------------------------------------------------------------------
    // Citations
    // ---------------------------------------------------------------------

    /** Renders clickable page-level sources under a finished answer. */
    function renderCitations(bubble, citations) {
        if (!bubble || !Array.isArray(citations) || citations.length === 0) return;

        var existing = bubble.querySelector('.kb-citations');
        if (existing) existing.remove();

        var wrap = document.createElement('div');
        wrap.className = 'kb-citations';

        var label = document.createElement('span');
        label.className = 'kb-citations-label';
        label.textContent = 'Sources';
        wrap.appendChild(label);

        citations.forEach(function (citation) {
            var button = document.createElement('button');
            button.type = 'button';
            button.className = 'kb-citation';
            var where = citation.pageLabel || ('Page ' + (citation.page || 1));
            button.textContent = '[' + citation.n + '] ' + citation.documentName + ' · ' + where;
            button.setAttribute(
                'aria-label',
                'Open source ' + citation.n + ': ' + citation.documentName + ', ' + where
            );
            button.addEventListener('click', function (event) {
                event.preventDefault();
                open();
                if (citation.fileId) previewFile(citation.fileId, citation.page);
            });
            wrap.appendChild(button);
        });

        bubble.appendChild(wrap);
    }

    // ---------------------------------------------------------------------
    // Bindings
    // ---------------------------------------------------------------------

    function bind() {
        var openers = ['btnKnowledge', 'btnKnowledgeFiles'];
        openers.forEach(function (id) {
            var button = get(id);
            if (button) button.addEventListener('click', function (event) { event.preventDefault(); open(); });
        });

        var closeButton = get('knowledgeClose');
        if (closeButton) closeButton.addEventListener('click', close);

        var drawer = get('knowledgeDrawer');
        if (drawer) {
            drawer.addEventListener('click', function (event) {
                if (event.target === drawer) close();
            });
        }

        var filesTab = get('kbTabFiles');
        if (filesTab) filesTab.addEventListener('click', function () { switchTab('files'); });
        var basesTab = get('kbTabBases');
        if (basesTab) basesTab.addEventListener('click', function () { switchTab('bases'); });

        var input = get('knowledgeFileInput');
        if (input) {
            input.addEventListener('change', function () {
                if (input.files) uploadFiles(input.files);
                input.value = '';
            });
        }

        var drop = get('knowledgeDropZone');
        if (drop) {
            drop.addEventListener('click', function () { if (input) input.click(); });
            drop.addEventListener('keydown', function (event) {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    if (input) input.click();
                }
            });
            ['dragenter', 'dragover'].forEach(function (name) {
                drop.addEventListener(name, function (event) {
                    event.preventDefault();
                    drop.classList.add('is-drag');
                });
            });
            ['dragleave', 'drop'].forEach(function (name) {
                drop.addEventListener(name, function (event) {
                    event.preventDefault();
                    drop.classList.remove('is-drag');
                });
            });
            drop.addEventListener('drop', function (event) {
                var dt = event.dataTransfer;
                if (dt && dt.files && dt.files.length) uploadFiles(dt.files);
            });
        }

        var create = get('knowledgeCreateBase');
        if (create) create.addEventListener('click', createBase);

        var baseName = get('knowledgeBaseName');
        if (baseName) {
            baseName.addEventListener('keydown', function (event) {
                if (event.key === 'Enter') { event.preventDefault(); createBase(); }
            });
        }

        var previewClose = get('knowledgePreviewClose');
        if (previewClose) previewClose.addEventListener('click', closePreview);

        var preview = get('knowledgePreview');
        if (preview) {
            preview.addEventListener('click', function (event) {
                if (event.target === preview) closePreview();
            });
        }

        var reuseClose = get('knowledgeReuseClose');
        if (reuseClose) reuseClose.addEventListener('click', function () { get('knowledgeReuse').hidden = true; });

        var select = get('kbSelect');
        if (select) {
            select.addEventListener('change', function () { setBase(select.value); });
        }

        document.addEventListener('keydown', function (event) {
            if (event.key !== 'Escape') return;
            closePreview();
            var reuse = get('knowledgeReuse');
            if (reuse && !reuse.hidden) reuse.hidden = true;
        });
    }

    function init() {
        if (!get('knowledgeDrawer')) return;
        bind();
        // Availability is resolved on first open, so a deployment without the
        // routes (or a signed-out visitor) costs nothing until it is used.
    }

    window.ChatBotKnowledge = {
        probe: probe,
        available: available,
        open: open,
        close: close,
        load: function () { return Promise.all([loadBases(), loadFiles()]); },
        upload: uploadFiles,
        ask: ask,
        wantsGrounded: wantsGrounded,
        activeBase: activeBase,
        setBase: setBase,
        renderCitations: renderCitations,
        previewFile: previewFile
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
