/**
 * Image generation, editing, understanding and the image library (client).
 *
 * Three entry points:
 *   - the studio modal: generate with aspect/resolution/count/style controls,
 *     enhance the prompt, and edit with a painted mask;
 *   - the inline card in a chat turn, which can regenerate, download, make a
 *     variation or hand the picture to the studio;
 *   - the library drawer: search, download, delete and reuse stored images.
 *
 * Everything user-supplied is inserted with textContent, and an image source is
 * refused unless it is a `data:image/...` URL or a same-origin library URL, so a
 * crafted prompt or a stored row cannot load a document or a remote resource.
 *
 * Crop, resize and format conversion (PNG/JPG/WEBP) run here on a canvas, which
 * is the one codec every browser ships. The server stores those bytes verbatim
 * and re-encodes PNG when asked, so the feature works offline and without keys.
 */
(function () {
    'use strict';

    var API = '/api';
    var MIME = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };
    var EXT = { png: 'png', jpeg: 'jpg', webp: 'webp' };
    var MASK_OPERATIONS = { inpaint: true, outpaint: true, object_removal: true };

    var VISION_LABELS = {
        general: 'Describe & answer',
        ocr: 'Extract text',
        screenshot: 'Screenshot',
        chart: 'Chart',
        diagram: 'Diagram',
        document: 'Document',
        graph: 'Graph',
        product: 'Product photo',
        compare: 'Compare'
    };

    var state = {
        capabilities: null,
        tab: 'generate',
        reference: null,      // { dataUrl, name }
        referenceId: null,
        source: null,         // { dataUrl, name, id, width, height }
        sourceImage: null,    // HTMLImageElement for the canvas
        maskCanvas: null,     // offscreen mask, white where the user painted
        busy: false,
        versions: [],
        libraryQuery: '',
        visionMode: 'general'
    };

    function byId(id) {
        return document.getElementById(id);
    }

    function show(element, visible) {
        if (element) element.hidden = !visible;
    }

    function text(node, value) {
        if (node) node.textContent = value == null ? '' : String(value);
    }

    function notify(message, options) {
        if (window.ChatBotUI && typeof window.ChatBotUI.toast === 'function') {
            return window.ChatBotUI.toast(message, options || {});
        }
        return { dismiss: function () {} };
    }

    /** Only inline image data or a same-origin library file may be displayed. */
    function safeImageSource(value) {
        var source = String(value == null ? '' : value);
        if (source.indexOf('data:image/') === 0) return source;
        if (/^\/api\/images\/library\/[0-9a-f-]{36}\/file$/i.test(source)) return source;
        return '';
    }

    function errorMessage(body, response) {
        if (body && body.error && body.error.message) return body.error.message;
        return 'Request failed (' + response.status + ').';
    }

    async function jsonRequest(path, options) {
        var response = await fetch(API + path, Object.assign({
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' }
        }, options || {}));

        var body = null;
        try { body = await response.json(); } catch (error) { body = null; }

        if (!response.ok) {
            var failure = new Error(errorMessage(body, response));
            failure.status = response.status;
            failure.code = body && body.error ? body.error.code : undefined;
            failure.details = body && body.error ? body.error : null;
            throw failure;
        }
        return body || {};
    }

    // Every library route is account-scoped and answers 401 for a guest, so a
    // request only produces console noise the drawer already replaces with its
    // sign-in message. If the auth module has not loaded yet, still try:
    // failing open is better than hiding a working library.
    function signedIn() {
        if (!window.ChatBotAuth || typeof window.ChatBotAuth.getUser !== 'function') return true;
        return !!window.ChatBotAuth.getUser();
    }

    function download(source, filename) {
        var href = safeImageSource(source);
        if (!href) return;
        var link = document.createElement('a');
        link.href = href;
        link.download = filename || 'image.png';
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();
    }

    function imageDimensions(dataUrl) {
        return new Promise(function (resolve) {
            var image = new Image();
            image.onload = function () {
                resolve({ width: image.naturalWidth, height: image.naturalHeight, image: image });
            };
            image.onerror = function () { resolve(null); };
            try { image.src = dataUrl; } catch (error) { resolve(null); }
        });
    }

    function readFileAsDataUrl(file) {
        return new Promise(function (resolve) {
            var reader = new FileReader();
            reader.onload = function () { resolve(typeof reader.result === 'string' ? reader.result : ''); };
            reader.onerror = function () { resolve(''); };
            try { reader.readAsDataURL(file); } catch (error) { resolve(''); }
        });
    }

    // ------------------------------------------------------------- capabilities

    async function capabilities(force) {
        if (state.capabilities && !force) return state.capabilities;
        try {
            state.capabilities = await jsonRequest('/images/capabilities', { method: 'GET' });
        } catch (error) {
            state.capabilities = null;
        }
        return state.capabilities;
    }

    function unavailableReason() {
        var caps = state.capabilities;
        if (!caps || !caps.capabilities) return '';
        if (caps.options && caps.options.available === false) {
            return 'Image generation is disabled on this deployment.';
        }
        return '';
    }

    // ------------------------------------------------------------------ results

    function resultCard(image, context) {
        var card = document.createElement('figure');
        card.className = 'im-card-result';

        var source = safeImageSource(image.data_url || image.url || '');
        if (source) {
            var img = document.createElement('img');
            img.className = 'im-card-image';
            img.src = source;
            img.alt = (image.prompt || 'Generated image').slice(0, 120);
            img.loading = 'lazy';
            card.appendChild(img);
        }

        var caption = document.createElement('figcaption');
        caption.className = 'im-card-caption';
        caption.textContent = (image.width || 0) + '×' + (image.height || 0) +
            ' · ' + (image.format || 'png').toUpperCase() +
            (image.saved === false ? ' · not saved' : '');

        var actions = document.createElement('div');
        actions.className = 'im-card-actions';

        var downloadBtn = document.createElement('button');
        downloadBtn.type = 'button';
        downloadBtn.className = 'ws-link-btn';
        downloadBtn.textContent = 'Download';
        downloadBtn.addEventListener('click', function () {
            download(source, 'image-' + (image.id || 'result') + '.' + (EXT[image.format] || 'png'));
        });

        var editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'ws-link-btn';
        editBtn.textContent = 'Edit in studio';
        editBtn.addEventListener('click', function () {
            editSource(source, (image.prompt || 'image').slice(0, 60), image.id || null);
            openStudio('edit');
        });

        actions.appendChild(downloadBtn);
        actions.appendChild(editBtn);

        if (context && typeof context.onVariation === 'function' && image.id) {
            var variationBtn = document.createElement('button');
            variationBtn.type = 'button';
            variationBtn.className = 'ws-link-btn';
            variationBtn.textContent = 'Variation';
            variationBtn.addEventListener('click', function () { context.onVariation(image); });
            actions.appendChild(variationBtn);
        }

        card.appendChild(caption);
        card.appendChild(actions);
        return card;
    }

    function renderResults(payload, context) {
        var host = byId('imageResults');
        if (!host) return;
        host.textContent = '';

        var images = Array.isArray(payload && payload.images) ? payload.images : [];
        images.forEach(function (image) {
            host.appendChild(resultCard(image, context));
        });

        var note = byId('imageStatus');
        if (images.length > 0) {
            var parts = [images.length + (images.length === 1 ? ' image' : ' images')];
            if (payload.demo) parts.push('offline renderer');
            if (payload.saved === false) parts.push('sign in to keep it');
            if (Array.isArray(payload.warnings) && payload.warnings.length) parts.push(payload.warnings[0]);
            text(note, parts.join(' · '));
        }
    }

    // ------------------------------------------------------------------- studio

    function openStudio(tab) {
        var overlay = byId('imageStudio');
        if (!overlay) return;
        overlay.hidden = false;
        switchTab(tab || state.tab || 'generate');
        if (tab === 'edit' && state.source && !state.sourceImage) {
            loadCanvasSource(state.source.dataUrl);
        }
        capabilities().then(function (caps) {
            var reason = unavailableReason();
            if (reason) text(byId('imageStatus'), reason);
            if (caps && caps.capabilities && caps.capabilities.image_generation &&
                    caps.capabilities.image_generation.available === false && !state.reference) {
                var hint = byId('imageReferenceName');
                if (hint && hint.textContent === '') {
                    text(hint, 'No generation-capable model selected; a provider key may be required.');
                }
            }
        });
    }

    function closeStudio() {
        show(byId('imageStudio'), false);
    }

    function switchTab(tab) {
        state.tab = tab === 'edit' ? 'edit' : 'generate';
        var generate = state.tab === 'generate';
        show(byId('imagePanelGenerate'), generate);
        show(byId('imagePanelEdit'), !generate);

        var generateTab = byId('imageTabGenerate');
        var editTab = byId('imageTabEdit');
        if (generateTab) {
            generateTab.classList.toggle('active', generate);
            generateTab.setAttribute('aria-selected', generate ? 'true' : 'false');
        }
        if (editTab) {
            editTab.classList.toggle('active', !generate);
            editTab.setAttribute('aria-selected', generate ? 'false' : 'true');
        }
    }

    function optionValue(id, fallback) {
        var node = byId(id);
        return node && node.value ? node.value : fallback;
    }

    function generationBody(prompt) {
        var body = {
            prompt: prompt,
            aspectRatio: optionValue('imageAspect', '1:1'),
            resolution: optionValue('imageResolution', 'hd'),
            count: Number.parseInt(optionValue('imageCount', '1'), 10) || 1,
            style: optionValue('imageStyle', 'none'),
            enhance: !!(byId('imageEnhance') && byId('imageEnhance').checked)
        };
        var provider = optionValue('imageProvider', '');
        if (provider) body.provider = provider;
        if (state.reference) body.referenceImageDataUrl = state.reference.dataUrl;
        if (state.referenceId) body.referenceImageId = state.referenceId;
        return body;
    }

    async function generate(prompt, overrides) {
        var body = generationBody(prompt);
        if (overrides) {
            Object.keys(overrides).forEach(function (key) { body[key] = overrides[key]; });
        }
        return jsonRequest('/images/generate', { method: 'POST', body: JSON.stringify(body) });
    }

    async function runStudioGeneration() {
        if (state.busy) return;
        var promptNode = byId('imagePrompt');
        var prompt = promptNode ? promptNode.value.trim() : '';
        if (prompt === '') {
            text(byId('imageStatus'), 'Describe the image first.');
            if (promptNode) promptNode.focus();
            return;
        }

        state.busy = true;
        text(byId('imageStatus'), 'Generating…');
        show(byId('imageResults'), false);

        var button = byId('imageGenerate');
        if (button) button.disabled = true;

        try {
            var payload = await generate(prompt);
            renderResults(payload);
            if (payload.images && payload.images[0]) {
                state.source = {
                    dataUrl: payload.images[0].data_url || payload.images[0].url,
                    name: prompt.slice(0, 60),
                    id: payload.images[0].id || null,
                    width: payload.images[0].width,
                    height: payload.images[0].height
                };
                state.reference = null;
                state.referenceId = null;
                text(byId('imageReferenceName'), '');
            }
            show(byId('imageResults'), true);
        } catch (error) {
            text(byId('imageStatus'), error.message);
        } finally {
            state.busy = false;
            if (button) button.disabled = false;
        }
    }

    async function variations(image, count) {
        if (!image || !image.id) {
            notify('This image was not saved, so it has no variations yet.', { type: 'info' });
            return;
        }
        try {
            var payload = await jsonRequest('/images/variations', {
                method: 'POST',
                body: JSON.stringify({ image_id: image.id, count: count || 2 })
            });
            renderResults(payload);
            show(byId('imageResults'), true);
            openStudio('generate');
        } catch (error) {
            notify(error.message, { type: 'warn' });
        }
    }

    // ------------------------------------------------------------- mask painting

    function ensureMaskCanvas() {
        if (!state.maskCanvas) {
            state.maskCanvas = document.createElement('canvas');
        }
        return state.maskCanvas;
    }

    function maskHasPaint() {
        var canvas = state.maskCanvas;
        if (!canvas || canvas.width === 0) return false;
        try {
            var context = canvas.getContext('2d');
            var data = context.getImageData(0, 0, canvas.width, canvas.height).data;
            for (var i = 3; i < data.length; i += 4) {
                if (data[i] !== 0) return true;
            }
        } catch (error) {
            return false;
        }
        return false;
    }

    /** Black background, white where the user painted: the mask a provider wants. */
    function maskDataUrl() {
        var mask = state.maskCanvas;
        var canvas = byId('imageMaskCanvas');
        if (!mask || !canvas) return '';
        if (!maskHasPaint()) return '';

        var out = document.createElement('canvas');
        out.width = canvas.width;
        out.height = canvas.height;
        var context = out.getContext('2d');
        context.fillStyle = '#000000';
        context.fillRect(0, 0, out.width, out.height);
        context.drawImage(mask, 0, 0);
        return out.toDataURL('image/png');
    }

    function paintComposite() {
        var canvas = byId('imageMaskCanvas');
        if (!canvas) return;
        var context = canvas.getContext('2d');

        context.clearRect(0, 0, canvas.width, canvas.height);
        context.fillStyle = '#111418';
        context.fillRect(0, 0, canvas.width, canvas.height);

        if (state.sourceImage) {
            var image = state.sourceImage;
            var scale = Math.min(canvas.width / image.naturalWidth, canvas.height / image.naturalHeight);
            var width = Math.round(image.naturalWidth * scale);
            var height = Math.round(image.naturalHeight * scale);
            var left = Math.round((canvas.width - width) / 2);
            var top = Math.round((canvas.height - height) / 2);
            context.drawImage(image, left, top, width, height);
        }

        if (state.maskCanvas) {
            context.globalAlpha = 0.55;
            context.drawImage(state.maskCanvas, 0, 0, canvas.width, canvas.height);
            context.globalAlpha = 1;
        }
    }

    async function loadCanvasSource(dataUrl) {
        var loaded = await imageDimensions(dataUrl);
        if (!loaded) {
            text(byId('imageEditStatus'), 'That image could not be opened.');
            return;
        }
        state.sourceImage = loaded.image;

        var canvas = byId('imageMaskCanvas');
        if (canvas) {
            canvas.width = Math.min(768, Math.max(256, loaded.width));
            canvas.height = Math.round(canvas.width * (loaded.height / loaded.width));
        }

        var mask = ensureMaskCanvas();
        var masked = mask.getContext('2d');
        mask.width = canvas ? canvas.width : 512;
        mask.height = canvas ? canvas.height : 512;
        masked.clearRect(0, 0, mask.width, mask.height);

        paintComposite();
    }

    function canvasPoint(event, canvas) {
        var rect = canvas.getBoundingClientRect();
        var x = ((event.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width;
        var y = ((event.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height;
        return { x: x, y: y };
    }

    function strokeOnMask(from, to, erase) {
        var mask = ensureMaskCanvas();
        var canvas = byId('imageMaskCanvas');
        if (!mask || !canvas) return;
        if (mask.width !== canvas.width || mask.height !== canvas.height) {
            mask.width = canvas.width;
            mask.height = canvas.height;
        }

        var context = mask.getContext('2d');
        var size = Number.parseInt(optionValue('imageBrushSize', '32'), 10) || 32;

        context.save();
        context.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
        context.strokeStyle = '#ffffff';
        context.fillStyle = '#ffffff';
        context.lineWidth = size;
        context.lineCap = 'round';
        context.lineJoin = 'round';
        context.beginPath();
        context.moveTo(from.x, from.y);
        context.lineTo(to.x, to.y);
        context.stroke();
        if (from.x === to.x && from.y === to.y) {
            context.beginPath();
            context.arc(to.x, to.y, size / 2, 0, Math.PI * 2);
            context.fill();
        }
        context.restore();

        paintComposite();
    }

    function clearMask() {
        var mask = state.maskCanvas;
        if (mask) {
            var context = mask.getContext('2d');
            context.clearRect(0, 0, mask.width, mask.height);
        }
        paintComposite();
        text(byId('imageEditStatus'), 'Mask cleared.');
    }

    function bindMaskCanvas() {
        var canvas = byId('imageMaskCanvas');
        if (!canvas) return;

        var painting = false;
        var last = null;

        canvas.addEventListener('pointerdown', function (event) {
            if (!state.sourceImage) {
                text(byId('imageEditStatus'), 'Choose an image first.');
                return;
            }
            painting = true;
            last = canvasPoint(event, canvas);
            var erase = optionValue('imageBrushMode', 'paint') === 'erase';
            strokeOnMask(last, last, erase);
            if (canvas.setPointerCapture) canvas.setPointerCapture(event.pointerId);
        });

        canvas.addEventListener('pointermove', function (event) {
            if (!painting || !last) return;
            var point = canvasPoint(event, canvas);
            var erase = optionValue('imageBrushMode', 'paint') === 'erase';
            strokeOnMask(last, point, erase);
            last = point;
        });

        function stop() {
            painting = false;
            last = null;
        }
        canvas.addEventListener('pointerup', stop);
        canvas.addEventListener('pointercancel', stop);
        canvas.addEventListener('pointerleave', stop);
    }

    // ------------------------------------------------------------------- editing

    function editSource(dataUrl, name, id) {
        var safe = safeImageSource(dataUrl);
        if (!safe) return;
        state.source = { dataUrl: safe, name: name || 'image', id: id || null };
        text(byId('imageEditName'), name || 'image');
        loadCanvasSource(safe);
    }

    function operation() {
        return optionValue('imageOperation', 'inpaint');
    }

    async function submitEdit() {
        if (state.busy) return;
        if (!state.source) {
            text(byId('imageEditStatus'), 'Choose an image to edit first.');
            return;
        }

        var op = operation();
        var body = {
            operation: op,
            prompt: (byId('imageEditPrompt') ? byId('imageEditPrompt').value : '').trim()
        };
        if (state.source.id) body.image_id = state.source.id;
        else body.image_data_url = state.source.dataUrl;

        var provider = optionValue('imageProvider', '');
        if (provider) body.provider = provider;

        var mask = maskDataUrl();
        if (MASK_OPERATIONS[op]) {
            if (!mask) {
                text(byId('imageEditStatus'), 'Paint the area to change before applying this edit.');
                return;
            }
            body.mask_data_url = mask;
        }

        state.busy = true;
        var button = byId('imageEditSubmit');
        if (button) button.disabled = true;
        text(byId('imageEditStatus'), 'Applying ' + op.replace(/_/g, ' ') + '…');

        try {
            var payload = await jsonRequest('/images/edit', { method: 'POST', body: JSON.stringify(body) });
            state.source = {
                dataUrl: payload.image.data_url || payload.image.url,
                name: state.source.name,
                id: payload.image.id || null
            };
            await loadCanvasSource(state.source.dataUrl);
            await refreshVersions(payload.image.id);
            text(byId('imageEditStatus'),
                'Done · ' + payload.image.width + '×' + payload.image.height +
                (payload.warnings && payload.warnings[0] ? ' · ' + payload.warnings[0] : ''));
        } catch (error) {
            text(byId('imageEditStatus'), error.message);
        } finally {
            state.busy = false;
            if (button) button.disabled = false;
        }
    }

    function loadImageIntoCanvas(dataUrl) {
        return new Promise(function (resolve) {
            var image = new Image();
            image.onload = function () { resolve(image); };
            image.onerror = function () { resolve(null); };
            try { image.src = dataUrl; } catch (error) { resolve(null); }
        });
    }

    /**
     * Crop, resize and convert in the browser.
     *
     * The result is uploaded through `store`, so the version that appears in the
     * history is exactly the bytes the user is looking at.
     */
    async function applyTransform() {
        if (state.busy) return;
        if (!state.source) {
            text(byId('imageEditStatus'), 'Choose an image first.');
            return;
        }

        var width = Number.parseInt(byId('imageCropWidth') ? byId('imageCropWidth').value : '', 10);
        var height = Number.parseInt(byId('imageCropHeight') ? byId('imageCropHeight').value : '', 10);
        var format = optionValue('imageFormat', 'png');

        state.busy = true;
        text(byId('imageEditStatus'), 'Transforming…');

        try {
            var image = await loadImageIntoCanvas(state.source.dataUrl);
            if (!image) throw new Error('That image could not be opened.');

            var targetWidth = Number.isInteger(width) && width > 0 ? width : image.naturalWidth;
            var targetHeight = Number.isInteger(height) && height > 0 ? height : image.naturalHeight;

            var canvas = document.createElement('canvas');
            canvas.width = targetWidth;
            canvas.height = targetHeight;
            var context = canvas.getContext('2d');

            if (format === 'jpeg') {
                // JPEG has no alpha; a transparent crop would turn black.
                context.fillStyle = '#ffffff';
                context.fillRect(0, 0, targetWidth, targetHeight);
            }

            // Centre crop to the requested aspect, then scale to the target size.
            var scale = Math.max(targetWidth / image.naturalWidth, targetHeight / image.naturalHeight);
            var drawWidth = Math.round(image.naturalWidth * scale);
            var drawHeight = Math.round(image.naturalHeight * scale);
            context.imageSmoothingQuality = 'high';
            context.drawImage(
                image,
                Math.round((targetWidth - drawWidth) / 2),
                Math.round((targetHeight - drawHeight) / 2),
                drawWidth,
                drawHeight
            );

            var dataUrl = canvas.toDataURL(MIME[format] || MIME.png, format === 'png' ? undefined : 0.92);

            var payload = await jsonRequest('/images/edit', {
                method: 'POST',
                body: JSON.stringify({
                    image_data_url: dataUrl,
                    operation: 'store',
                    prompt: 'crop to ' + targetWidth + '×' + targetHeight + ' · ' + format.toUpperCase()
                })
            });

            state.source = {
                dataUrl: payload.image.data_url || payload.image.url,
                name: state.source.name,
                id: payload.image.id || null
            };
            await loadCanvasSource(state.source.dataUrl);
            await refreshVersions(payload.image.id);
            text(byId('imageEditStatus'),
                'Saved ' + targetWidth + '×' + targetHeight + ' ' + format.toUpperCase() +
                (payload.image.saved === false ? ' (sign in to keep it)' : ''));
        } catch (error) {
            text(byId('imageEditStatus'), error.message);
        } finally {
            state.busy = false;
        }
    }

    async function refreshVersions(imageId) {
        var host = byId('imageVersions');
        if (!host) return;
        host.textContent = '';
        state.versions = [];

        if (!imageId) return;
        try {
            var payload = await jsonRequest('/images/library/' + encodeURIComponent(imageId) + '/versions', {
                method: 'GET'
            });
            state.versions = Array.isArray(payload.versions) ? payload.versions : [];
        } catch (error) {
            // A guest has no library, so a version list is simply absent.
            return;
        }

        state.versions.forEach(function (version, index) {
            var row = document.createElement('div');
            row.className = 'im-version-row';

            var label = document.createElement('span');
            label.className = 'im-version-label';
            label.textContent = (index === 0 ? 'Original · ' : 'Version ' + (index + 1) + ' · ') +
                version.width + '×' + version.height;

            var open = document.createElement('button');
            open.type = 'button';
            open.className = 'ws-link-btn';
            open.textContent = 'Open';
            open.addEventListener('click', function () {
                editSource(version.url, version.prompt, version.id);
            });

            row.appendChild(label);
            row.appendChild(open);
            host.appendChild(row);
        });
    }

    // ------------------------------------------------------------------- library

    async function openLibrary() {
        show(byId('imageLibraryDrawer'), true);
        await loadLibrary(state.libraryQuery);
    }

    function closeLibrary() {
        show(byId('imageLibraryDrawer'), false);
    }

    async function loadLibrary(query) {
        var host = byId('imageLibraryList');
        var status = byId('imageLibraryStatus');
        if (!host) return;

        state.libraryQuery = query || '';
        if (!signedIn()) {
            host.textContent = '';
            text(status, 'Sign in to keep an image library.');
            return;
        }
        host.textContent = 'Loading…';
        if (status) status.textContent = '';

        try {
            var payload = await jsonRequest(
                '/images/library' + (state.libraryQuery ? '?q=' + encodeURIComponent(state.libraryQuery) : ''),
                { method: 'GET' }
            );
            host.textContent = '';
            var images = Array.isArray(payload.images) ? payload.images : [];

            if (images.length === 0) {
                host.textContent = state.libraryQuery
                    ? 'No images match that search.'
                    : 'No images yet. Generate one from the studio.';
                return;
            }

            images.forEach(function (image) {
                host.appendChild(libraryRow(image));
            });
        } catch (error) {
            host.textContent = '';
            text(status, error.status === 401 ? 'Sign in to keep an image library.' : error.message);
        }
    }

    function libraryRow(image) {
        var row = document.createElement('div');
        row.className = 'im-library-row';

        var thumb = document.createElement('img');
        thumb.className = 'im-library-thumb';
        thumb.loading = 'lazy';
        thumb.alt = (image.prompt || 'Stored image').slice(0, 120);
        var source = safeImageSource(image.url || '');
        if (source) thumb.src = source;

        var meta = document.createElement('div');
        meta.className = 'im-library-meta';

        var prompt = document.createElement('span');
        prompt.className = 'im-library-prompt';
        prompt.textContent = image.prompt || 'Untitled image';

        var detail = document.createElement('span');
        detail.className = 'im-library-detail';
        detail.textContent = (image.width || 0) + '×' + (image.height || 0) +
            ' · ' + (image.style || 'no style') + ' · ' + new Date(image.created_at).toLocaleString();

        var actions = document.createElement('div');
        actions.className = 'im-library-actions';

        var downloadBtn = document.createElement('button');
        downloadBtn.type = 'button';
        downloadBtn.className = 'ws-link-btn';
        downloadBtn.textContent = 'Download';
        downloadBtn.addEventListener('click', function () {
            download(source, 'image-' + image.id + '.' + (EXT[image.format] || 'png'));
        });

        var reuse = document.createElement('button');
        reuse.type = 'button';
        reuse.className = 'ws-link-btn';
        reuse.textContent = 'Use as reference';
        reuse.addEventListener('click', function () {
            state.reference = { dataUrl: '', name: image.prompt || 'reference' };
            state.referenceId = image.id;
            text(byId('imageReferenceName'), (image.prompt || 'Reference').slice(0, 40));
            closeLibrary();
            openStudio('generate');
        });

        var edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'ws-link-btn';
        edit.textContent = 'Edit';
        edit.addEventListener('click', function () {
            closeLibrary();
            editSource(image.url, image.prompt, image.id);
            openStudio('edit');
        });

        var remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'ws-link-btn';
        remove.textContent = 'Delete';
        remove.addEventListener('click', async function () {
            try {
                await jsonRequest('/images/library/' + encodeURIComponent(image.id), { method: 'DELETE' });
                row.remove();
                notify('Image deleted.', { type: 'info' });
            } catch (error) {
                text(byId('imageLibraryStatus'), error.message);
            }
        });

        actions.appendChild(downloadBtn);
        actions.appendChild(reuse);
        actions.appendChild(edit);
        actions.appendChild(remove);

        meta.appendChild(prompt);
        meta.appendChild(detail);
        meta.appendChild(actions);

        row.appendChild(thumb);
        row.appendChild(meta);
        return row;
    }

    // -------------------------------------------------------------------- vision

    function visionMode() {
        return state.visionMode;
    }

    function setVisionMode(mode) {
        state.visionMode = mode || 'general';
        notify(
            state.visionMode === 'general'
                ? 'Vision ready: describe and answer.'
                : 'Vision mode: ' + (VISION_LABELS[state.visionMode] || state.visionMode),
            { type: 'info', duration: 2600 }
        );
    }

    async function analyze(options) {
        var body = {
            images: options.images,
            mode: options.mode || state.visionMode,
            question: options.question || ''
        };
        if (options.model) body.model = options.model;
        return jsonRequest('/images/vision', { method: 'POST', body: JSON.stringify(body) });
    }

    // -------------------------------------------------------------- chat context

    /**
     * The inline card shown inside a chat bubble.
     *
     * `target` is the message body element; `handlers` may provide onRegenerate
     * and onVariation. Called by the chat engine, never the other way round.
     */
    function renderCard(target, payload, handlers) {
        if (!target || !payload || !Array.isArray(payload.images) || payload.images.length === 0) return;

        var card = document.createElement('div');
        card.className = 'im-card';

        var grid = document.createElement('div');
        grid.className = 'im-card-grid';

        payload.images.forEach(function (image) {
            var source = safeImageSource(image.data_url || image.url || '');
            if (!source) return;
            var img = document.createElement('img');
            img.className = 'im-card-image';
            img.src = source;
            img.alt = (image.prompt || 'Generated image').slice(0, 120);
            img.loading = 'lazy';
            grid.appendChild(img);
        });
        card.appendChild(grid);

        var meta = document.createElement('div');
        meta.className = 'im-card-meta';
        var first = payload.images[0] || {};
        meta.textContent = [
            first.width + '×' + first.height,
            payload.model || '',
            payload.demo ? 'offline renderer' : '',
            payload.saved === false ? 'not saved' : ''
        ].filter(Boolean).join(' · ');
        card.appendChild(meta);

        var actions = document.createElement('div');
        actions.className = 'im-card-actions';

        var firstImage = payload.images[0] || {};
        var firstSource = safeImageSource(firstImage.data_url || firstImage.url || '');

        var downloadBtn = document.createElement('button');
        downloadBtn.type = 'button';
        downloadBtn.className = 'ws-link-btn';
        downloadBtn.textContent = 'Download';
        downloadBtn.addEventListener('click', function () {
            download(firstSource, 'image-' + (firstImage.id || 'result') + '.' + (EXT[firstImage.format] || 'png'));
        });
        actions.appendChild(downloadBtn);

        if (handlers && typeof handlers.onRegenerate === 'function') {
            var regenerate = document.createElement('button');
            regenerate.type = 'button';
            regenerate.className = 'ws-link-btn';
            regenerate.textContent = 'Regenerate';
            regenerate.addEventListener('click', function () { handlers.onRegenerate(); });
            actions.appendChild(regenerate);
        }

        if (handlers && typeof handlers.onVariation === 'function') {
            var variation = document.createElement('button');
            variation.type = 'button';
            variation.className = 'ws-link-btn';
            variation.textContent = 'Variation';
            variation.addEventListener('click', function () { handlers.onVariation(firstImage); });
            actions.appendChild(variation);
        }

        var edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'ws-link-btn';
        edit.textContent = 'Edit in studio';
        edit.addEventListener('click', function () {
            editSource(firstSource, (firstImage.prompt || 'image').slice(0, 60), firstImage.id || null);
            openStudio('edit');
        });
        actions.appendChild(edit);

        card.appendChild(actions);
        target.appendChild(card);
    }

    /**
     * Renders a vision answer, with region citations when the model returned any.
     *
     * A region is shown as a positioned outline over the first attached image, so
     * "the cup in the top left" is a box the user can see rather than a claim.
     */
    function renderVision(target, answer, regions, imageDataUrl) {
        if (!target) return;

        var wrap = document.createElement('div');
        wrap.className = 'im-vision';

        var prose = document.createElement('pre');
        prose.className = 'im-vision-text';
        prose.textContent = answer || '';
        wrap.appendChild(prose);

        var boxes = Array.isArray(regions) ? regions : [];
        var source = safeImageSource(imageDataUrl || '');
        if (boxes.length > 0 && source) {
            var frame = document.createElement('div');
            frame.className = 'im-vision-frame';

            var img = document.createElement('img');
            img.className = 'im-vision-image';
            img.src = source;
            img.alt = 'Analysed image';
            frame.appendChild(img);

            boxes.forEach(function (region) {
                var box = document.createElement('span');
                box.className = 'im-vision-box';
                box.style.left = region.x + '%';
                box.style.top = region.y + '%';
                box.style.width = region.width + '%';
                box.style.height = region.height + '%';
                box.title = region.title || 'Region';
                frame.appendChild(box);

                var label = document.createElement('span');
                label.className = 'im-vision-label';
                label.textContent = region.title || 'Region';
                label.style.left = region.x + '%';
                label.style.top = Math.max(0, region.y - 6) + '%';
                frame.appendChild(label);
            });

            wrap.appendChild(frame);
        }

        var actions = target.querySelector ? target.querySelector('.message-actions') : null;
        if (actions) target.insertBefore(wrap, actions);
        else target.appendChild(wrap);
    }

    // -------------------------------------------------------------------- wiring

    function bind(id, event, handler) {
        var node = byId(id);
        if (node) node.addEventListener(event, handler);
    }

    bind('imageStudioClose', 'click', closeStudio);
    bind('imageTabGenerate', 'click', function () { switchTab('generate'); });
    bind('imageTabEdit', 'click', function () { switchTab('edit'); });
    bind('imageGenerate', 'click', runStudioGeneration);
    bind('imageLibraryOpen', 'click', openLibrary);
    bind('imageLibraryClose', 'click', closeLibrary);
    bind('imageMaskClear', 'click', clearMask);
    bind('imageApplyTransform', 'click', applyTransform);
    bind('imageEditSubmit', 'click', submitEdit);

    bind('imagePickFile', 'click', function () {
        var input = byId('imageEditFile');
        if (input) input.click();
    });

    bind('imageEditFile', 'change', async function (event) {
        var file = event.target.files && event.target.files[0];
        if (!file) return;
        var dataUrl = await readFileAsDataUrl(file);
        if (!dataUrl) {
            text(byId('imageEditStatus'), 'That file could not be read.');
            return;
        }
        editSource(dataUrl, file.name, null);
        event.target.value = '';
    });

    bind('imageUseReference', 'click', function () {
        var input = byId('imageReferenceInput');
        if (input) input.click();
    });

    bind('imageReferenceInput', 'change', async function (event) {
        var file = event.target.files && event.target.files[0];
        if (!file) return;
        var dataUrl = await readFileAsDataUrl(file);
        if (dataUrl) {
            state.reference = { dataUrl: dataUrl, name: file.name };
            state.referenceId = null;
            text(byId('imageReferenceName'), file.name);
        }
        event.target.value = '';
    });

    var searchTimer = null;
    bind('imageLibrarySearch', 'input', function (event) {
        var value = event.target.value || '';
        if (searchTimer) window.clearTimeout(searchTimer);
        searchTimer = window.setTimeout(function () { loadLibrary(value); }, 250);
    });

    bind('btnGenerateImage', 'click', function () { openStudio('generate'); });
    bind('btnEditImage', 'click', function () { openStudio('edit'); });

    var visionSubmenu = byId('visionSubmenu');
    if (visionSubmenu) {
        visionSubmenu.addEventListener('click', function (event) {
            var button = event.target.closest ? event.target.closest('[data-vision]') : null;
            if (!button) return;
            setVisionMode(button.getAttribute('data-vision'));
            var input = byId('imageInput');
            if (input) input.click();
        });
    }

    document.addEventListener('keydown', function (event) {
        if (event.key !== 'Escape') return;
        show(byId('imageStudio'), false);
        show(byId('imageLibraryDrawer'), false);
    });

    bindMaskCanvas();
    capabilities();

    // The library can be opened while /auth/me is still in flight, leaving the
    // guest placeholder on screen. Reload once the session is known.
    window.addEventListener('chatbot:auth-changed', function () {
        var drawer = byId('imageLibraryDrawer');
        if (drawer && !drawer.hidden) loadLibrary(state.libraryQuery);
    });

    window.ChatBotImages = {
        available: function () { return unavailableReason() === ''; },
        capabilities: capabilities,
        generate: generate,
        variations: variations,
        analyze: analyze,
        download: download,
        openStudio: openStudio,
        closeStudio: closeStudio,
        openLibrary: openLibrary,
        editSource: editSource,
        renderCard: renderCard,
        renderResults: renderResults,
        renderVision: renderVision,
        maskDataUrl: maskDataUrl,
        maskHasPaint: maskHasPaint,
        clearMask: clearMask,
        safeImageSource: safeImageSource,
        visionMode: visionMode,
        setVisionMode: setVisionMode,
        visionLabels: VISION_LABELS,
        state: state
    };
})();
