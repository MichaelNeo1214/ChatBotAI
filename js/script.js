        // ===== LOCAL STORE (provider keys + display profile) =====
        // Only things that belong to this browser live here. Conversations are
        // device-local too (IndexedDB, see below) and the sidebar is rendered
        // from that store; an account backend is optional and only mirrored.
        // The display profile stays namespaced per owner: 'guest' when signed
        // out, 'user:<id|email>' when signed in.
        window.ChatBotStore = (function() {
            const KEYS_KEY = 'chatbot.apikeys.v1';
            const PROF_BASE = 'chatbot.profile.v1';
            let owner = 'guest';

            function profKey() {
                return PROF_BASE + ':' + owner;
            }

            function read(key, fallback) {
                try {
                    const raw = localStorage.getItem(key);
                    if (!raw) return fallback;
                    return JSON.parse(raw);
                } catch (e) {
                    return fallback;
                }
            }

            function write(key, value) {
                try {
                    localStorage.setItem(key, JSON.stringify(value));
                    return true;
                } catch (e) {
                    return false;
                }
            }

            function defaultKeys() {
                return {
                    openai: '', gemini: '', claude: '', deepseek: '', groq: '',
                    openaiBaseUrl: '', geminiBaseUrl: '', claudeBaseUrl: '', deepseekBaseUrl: '', groqBaseUrl: '',
                    openaiModel: '', geminiModel: '', claudeModel: '', deepseekModel: '', groqModel: '',
                    defaultBaseUrl: '', defaultModel: ''
                };
            }

            return {
                setOwner: function(next) {
                    owner = (next && String(next)) || 'guest';
                },
                getOwner: function() {
                    return owner;
                },
                loadKeys: function() {
                    const saved = read(KEYS_KEY, {});
                    const keys = defaultKeys();
                    Object.keys(keys).forEach(function(k) {
                        if (typeof saved[k] === 'string') keys[k] = saved[k];
                    });
                    return keys;
                },
                saveKeys: function(keys) {
                    const base = defaultKeys();
                    const out = {};
                    Object.keys(base).forEach(function(k) {
                        out[k] = (keys && typeof keys[k] === 'string') ? keys[k] : base[k];
                    });
                    return write(KEYS_KEY, out);
                },
                loadProfile: function() {
                    const saved = read(profKey(), {});
                    return {
                        name: typeof saved.name === 'string' ? saved.name : '',
                        photo: typeof saved.photo === 'string' ? saved.photo : ''
                    };
                },
                saveProfile: function(profile) {
                    return write(profKey(), {
                        name: profile && typeof profile.name === 'string' ? profile.name : '',
                        photo: profile && typeof profile.photo === 'string' ? profile.photo : ''
                    });
                },
                clearProfile: function(which) {
                    try {
                        localStorage.removeItem(PROF_BASE + ':' + ((which && String(which)) || owner));
                    } catch (e) {}
                }
            };
        })();

        (function() {
            'use strict';

            // Elements
            const sidebar = document.getElementById('sidebar');
            const overlay = document.getElementById('sidebarOverlay');
            const btnOpen = document.getElementById('btnOpenSidebar');
            const btnNewChat = document.getElementById('btnNewChat');
            const chatInput = document.getElementById('chatInput');
            const btnSend = document.getElementById('btnSend');
            const btnScrollBottom = document.getElementById('btnScrollBottom');
            const btnThemeToggle = document.getElementById('btnThemeToggle');
            const chatArea = document.getElementById('chatArea');
            const messagesWrapper = document.getElementById('messagesWrapper');

            // ===== MEMORY SWITCHES (Section 8) =====
            // Two separate switches, because they answer different questions:
            //  - per conversation: should THIS thread read or save memory?
            //  - per temporary session: an explicit opt-in, since a Temporary
            //    Chat is isolated by default and the server enforces that.
            function memoryConversationKey() {
                return 'cbai.memory.' + (activeConversationId || 'new');
            }

            function conversationMemoryEnabled() {
                try {
                    return window.localStorage.getItem(memoryConversationKey()) !== '0';
                } catch (e) {
                    return true;
                }
            }

            function setConversationMemory(enabled) {
                try {
                    window.localStorage.setItem(memoryConversationKey(), enabled ? '1' : '0');
                } catch (e) { /* storage disabled */ }
                const toggle = document.getElementById('convMemoryToggle');
                if (toggle) {
                    toggle.setAttribute('aria-pressed', enabled ? 'true' : 'false');
                    toggle.classList.toggle('off', !enabled);
                }
                // The server-side thread carries the switch too; a failure here
                // is not fatal because the turn still sends memoryEnabled.
                if (activeConversationId) {
                    fetch(API_BASE + '/conversations/' + encodeURIComponent(activeConversationId), {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        credentials: 'same-origin',
                        body: JSON.stringify({ memoryEnabled: enabled })
                    }).catch(function() {});
                }
            }

            /** Paints both memory switches from their current state. */
            function syncMemoryToggles() {
                const convToggle = document.getElementById('convMemoryToggle');
                if (convToggle) {
                    const enabled = conversationMemoryEnabled();
                    convToggle.setAttribute('aria-pressed', enabled ? 'true' : 'false');
                    convToggle.classList.toggle('off', !enabled);
                }
                const tempToggle = document.getElementById('tempMemoryToggle');
                if (tempToggle) {
                    const temp = !!(window.ChatBotChats && typeof window.ChatBotChats.isTemporary === 'function'
                        && window.ChatBotChats.isTemporary());
                    tempToggle.hidden = !temp;
                    tempToggle.setAttribute('aria-pressed', temporaryMemoryOptIn() ? 'true' : 'false');
                }
            }

            function temporaryMemoryOptIn() {
                try {
                    return window.localStorage.getItem('cbai.tempMemory') === '1';
                } catch (e) {
                    return false;
                }
            }
            const welcomeScreen = document.getElementById('welcomeScreen');
            const typingIndicator = document.getElementById('typingIndicator');
            const chatHistoryNav = document.getElementById('chatHistory');
            const quickActions = document.querySelectorAll('.quick-action');
            const btnModelDropdown = document.getElementById('btnModelDropdown');
            const modelDropdown = document.getElementById('modelDropdown');
            const modelOptions = document.querySelectorAll('.model-option');
            const currentModel = document.getElementById('currentModel');
            const userBtn = document.getElementById('userBtn');
            const userMenu = document.getElementById('userMenu');
            const userAvatar = document.getElementById('userAvatar');
            const userName = document.getElementById('userName');
            const userPlan = document.getElementById('userPlan');
            const menuSignIn = document.getElementById('menuSignIn');
            const menuProfile = document.getElementById('menuProfile');
            const menuSettings = document.getElementById('menuSettings');
            const menuSubscription = document.getElementById('menuSubscription');
            const menuHelpFeedback = document.getElementById('menuHelpFeedback');
            const menuHelp = document.getElementById('menuHelp');
            const menuSignOut = document.getElementById('menuSignOut');


            
            // State
            let chatStarted = false;
            let sending = false;
            let activeAbort = null;
            let isPinnedToBottom = true;
            let lastTurn = { raw: '', files: [] };
            const attachedFiles = [];
            // Lightweight client-side RAG: the extracted text of a PDF/TXT the
            // user attached for the *next* turn. Held as plain capped text (never
            // the File/ArrayBuffer) so a large document can't pin memory.
            let ragDoc = null;
            let conversations = [];
            // Every conversation ("session") lives in IndexedDB; the sidebar is a
            // projection of this list. `conversations` is the render-ready form.
            let sessions = [];
            let activeConversationId = null;
            let currentModelKey = 'default';
            // Bumped on every navigation so a slow conversation load cannot
            // repaint a session the user has already switched away from.
            let loadConversationToken = 0;

            // The open conversation is remembered across reloads so the next turn
            // appends to the same session instead of forking a new one.
            const ACTIVE_CONV_LS_KEY = 'chatbotai_active_conversation_id';

            function setActiveConversationId(id) {
                activeConversationId = id || null;
                if (typeof syncMemoryToggles === 'function') syncMemoryToggles();
                // Tiling is per conversation, so the guard is cleared whenever
                // the open thread changes. Without this only the first chat the
                // user ever started would ever get a real title.
                if (typeof resetSmartTitleGuard === 'function') resetSmartTitleGuard();
                try {
                    if (activeConversationId) localStorage.setItem(ACTIVE_CONV_LS_KEY, activeConversationId);
                    else localStorage.removeItem(ACTIVE_CONV_LS_KEY);
                } catch (e) {}
            }

            function storedActiveConversationId() {
                try { return localStorage.getItem(ACTIVE_CONV_LS_KEY); } catch (e) { return null; }
            }

            // ===== MODELS =====
            // `label` is the wire value: it is what the server routes on. The
            // matching localStorage key for a BYOK model is `key`.
            // `aliases` are labels older builds stored in conversation history;
            // they still resolve so saved chats keep rendering their model name.
            const MODEL_DEFS = [
                { key: 'default',  label: 'OpenRouter Free', provider: 'default', aliases: ['SpaceBunny Free MAX', 'ChatBot AI'] },
                { key: 'openai',   label: 'GPT-4o',     provider: 'openai' },
                { key: 'gemini',   label: 'Gemini',     provider: 'gemini' },
                { key: 'claude',   label: 'Claude',     provider: 'anthropic' },
                { key: 'deepseek', label: 'DeepSeek',   provider: 'deepseek' },
                { key: 'groq',     label: 'Groq',       provider: 'groq' },
                { key: 'image',    label: 'Image',      provider: 'image' }
            ];

            function modelDef(key) {
                for (let i = 0; i < MODEL_DEFS.length; i++) {
                    if (MODEL_DEFS[i].key === key) return MODEL_DEFS[i];
                }
                return MODEL_DEFS[0];
            }

            function modelDefForLabel(label) {
                for (let i = 0; i < MODEL_DEFS.length; i++) {
                    const def = MODEL_DEFS[i];
                    if (def.label === label) return def;
                    if (def.aliases && def.aliases.indexOf(label) !== -1) return def;
                }
                return null;
            }

            function modelKeyFromLabel(label) {
                const def = modelDefForLabel(label);
                return def ? def.key : 'default';
            }

            /**
             * Human-readable name for a picker key or a server-sent label.
             *
             * The server reports a missing key against the label it was sent
             * ("GPT-4o"), so lookups accept both spellings.
             */
            function modelLabelFor(value) {
                const def = modelDefForLabel(value);
                if (def) return def.label;
                return value ? String(value) : 'This model';
            }

            function setModelPicker(key) {
                const def = modelDef(key);
                currentModelKey = def.key;
                modelOptions.forEach(function(o) {
                    o.classList.toggle('active', o.getAttribute('data-model') === def.label);
                });
                if (currentModel) currentModel.textContent = def.label;
            }

            function getApiKeys() {
                return window.ChatBotStore.loadKeys();
            }

            function modelHasKey(key) {
                if (key === 'default') return true;
                if (key === 'image') return !!imageBackend();
                const keys = getApiKeys();
                return !!(keys[key] && keys[key].trim());
            }

            // The Image model has no key of its own: it borrows whichever
            // image-capable BYOK key is set, preferring OpenAI over Gemini.
            // Returns null when neither is configured (the UI then prompts).
            function imageBackend() {
                const keys = getApiKeys();
                const openai = String(keys.openai || '').trim();
                if (openai) return { provider: 'openai', key: openai };
                const gemini = String(keys.gemini || '').trim();
                if (gemini) return { provider: 'gemini', key: gemini };
                return null;
            }

            // The assistant bubble text for a turn: the message, plus a plain
            // note naming the attachments. The backend takes no file bytes, so
            // this line is all a model ever sees about them.
            function buildUserText(text, files) {
                const raw = (text || '').trim();
                if (!files || !files.length) return raw;
                const names = files.map(function(f) { return f.name; }).join(', ');
                return (raw ? raw + '\n' : '') + '[Attached files: ' + names + ']';
            }

            // ===== MULTIMODAL ATTACHMENTS (IMAGE / LIGHT TEXT) =====
            // A pending attachment the model can actually look at: an image
            // travels as base64, a .txt/.md/.csv as plain text.
            //
            // This is deliberately separate from `attachedFiles` (the legacy
            // name-only chip list) so that turning this on cannot change how an
            // existing name-only attachment is rendered or persisted.
            const MM_ACCEPT = 'image/*,.txt,.md,.csv,text/plain,text/markdown,text/csv';
            const MM_MAX_IMAGE_BYTES = 2 * 1024 * 1024;   // matches the server budget
            const MM_MAX_TEXT_BYTES = 400 * 1024;
            const MM_MAX_DOC_CHARS = 60000;               // matches the server cap
            const MM_MAX_IMAGES = 4;

            /** @type {{name:string, mimeType:string, bytes:number, dataUrl:string|null, text:string}[]} */
            let mmAttachments = [];

            function mmImageCount() {
                let n = 0;
                for (let i = 0; i < mmAttachments.length; i++) if (mmAttachments[i].dataUrl) n += 1;
                return n;
            }

            /** Reads a File as a data URL, or null if it cannot be read. */
            function readFileAsDataUrl(file) {
                return new Promise(function(resolve) {
                    const reader = new FileReader();
                    reader.onload = function() { resolve(typeof reader.result === 'string' ? reader.result : null); };
                    reader.onerror = function() { resolve(null); };
                    reader.onabort = function() { resolve(null); };
                    try { reader.readAsDataURL(file); } catch (e) { resolve(null); }
                });
            }

            function readFileAsText(file) {
                return new Promise(function(resolve) {
                    const reader = new FileReader();
                    reader.onload = function() { resolve(typeof reader.result === 'string' ? reader.result : ''); };
                    reader.onerror = function() { resolve(''); };
                    reader.onabort = function() { resolve(''); };
                    try { reader.readAsText(file); } catch (e) { resolve(''); }
                });
            }

            function escapeHtmlAttr(value) {
                return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;')
                    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
            }

            /** One chip above the composer: a thumbnail for images, a name for text. */
            function renderMmPreview(entry) {
                const area = document.getElementById('filePreviewArea');
                if (!area) return;
                area.hidden = false;

                const chip = document.createElement('div');
                chip.className = 'file-chip';

                if (entry.dataUrl) {
                    const thumb = document.createElement('img');
                    thumb.className = 'file-chip-thumb';
                    thumb.src = entry.dataUrl;
                    thumb.alt = entry.name;
                    thumb.title = entry.name;
                    chip.appendChild(thumb);
                } else {
                    const icon = document.createElement('span');
                    icon.className = 'file-chip-doc';
                    icon.textContent = 'TXT';
                    icon.setAttribute('aria-hidden', 'true');
                    chip.appendChild(icon);
                    const meta = document.createElement('span');
                    meta.className = 'file-chip-meta';
                    const nameEl = document.createElement('span');
                    nameEl.className = 'file-chip-name';
                    nameEl.textContent = entry.name;
                    nameEl.title = entry.name;
                    const sizeEl = document.createElement('span');
                    sizeEl.className = 'file-chip-size';
                    sizeEl.textContent = formatBytes(entry.bytes);
                    meta.appendChild(nameEl);
                    meta.appendChild(sizeEl);
                    chip.appendChild(meta);
                }

                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'file-chip-remove';
                remove.setAttribute('aria-label', 'Remove attachment');
                remove.setAttribute('data-mm-name', escapeHtmlAttr(entry.name));
                remove.textContent = '\u00d7';
                remove.addEventListener('click', function() { removeMmAttachment(entry.name); });
                chip.appendChild(remove);

                area.appendChild(chip);
            }

            function formatBytes(bytes) {
                if (!bytes || bytes < 1024) return (bytes || 0) + ' B';
                if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
                return (Math.round((bytes / (1024 * 1024)) * 10) / 10) + ' MB';
            }

            function removeMmAttachment(name) {
                mmAttachments = mmAttachments.filter(function(e) { return e.name !== name; });
                const area = document.getElementById('filePreviewArea');
                if (area) {
                    // Drop only this chip; a same-named legacy chip is not ours.
                    const ours = area.querySelectorAll('.file-chip');
                    ours.forEach(function(chip) {
                        const btn = chip.querySelector('.file-chip-remove');
                        if (btn && btn.getAttribute('data-mm-name') === name) chip.remove();
                    });
                    if (!area.hasChildNodes()) area.hidden = true;
                }
                updateSendState();
            }

            function clearMmAttachments() {
                mmAttachments = [];
                const area = document.getElementById('filePreviewArea');
                if (area) {
                    area.innerHTML = '';
                    area.hidden = true;
                }
                updateSendState();
            }

            function showMmError(text) {
                const area = document.getElementById('filePreviewArea');
                if (!area) return;
                area.hidden = false;
                const note = document.createElement('div');
                note.className = 'file-chip-error';
                note.setAttribute('role', 'alert');
                note.textContent = text;
                area.appendChild(note);
                window.setTimeout(function() {
                    if (note.parentNode) note.parentNode.removeChild(note);
                    if (area && !area.hasChildNodes()) area.hidden = true;
                }, 6000);
            }

            /** Accepts one picked file: validates it, reads it, adds a chip. */
            async function addMmFile(file) {
                if (!file) return;
                const isImage = (file.type || '').toLowerCase().indexOf('image/') === 0;
                const isText = /\.(txt|md|csv)$/i.test(file.name || '');

                if (mmAttachments.some(function(e) { return e.name === file.name; })) {
                    showMmError(file.name + ' is already attached.');
                    return;
                }

                if (isImage) {
                    if (file.size > MM_MAX_IMAGE_BYTES) {
                        showMmError(file.name + ' is larger than ' + formatBytes(MM_MAX_IMAGE_BYTES) + '.');
                        return;
                    }
                    if (mmImageCount() >= MM_MAX_IMAGES) {
                        showMmError('You can attach up to ' + MM_MAX_IMAGES + ' images per message.');
                        return;
                    }
                    const dataUrl = await readFileAsDataUrl(file);
                    if (!dataUrl) {
                        showMmError('Could not read ' + file.name + '.');
                        return;
                    }
                    mmAttachments.push({
                        name: file.name,
                        mimeType: file.type || 'image/*',
                        bytes: file.size,
                        dataUrl: dataUrl,
                        text: ''
                    });
                    renderMmPreview(mmAttachments[mmAttachments.length - 1]);
                } else if (isText) {
                    if (file.size > MM_MAX_TEXT_BYTES) {
                        showMmError(file.name + ' is larger than ' + formatBytes(MM_MAX_TEXT_BYTES) + '.');
                        return;
                    }
                    const text = await readFileAsText(file);
                    if (text === '') {
                        showMmError('Could not read ' + file.name + '.');
                        return;
                    }
                    mmAttachments.push({
                        name: file.name,
                        mimeType: file.type || 'text/plain',
                        bytes: file.size,
                        dataUrl: null,
                        text: text.slice(0, MM_MAX_DOC_CHARS)
                    });
                    renderMmPreview(mmAttachments[mmAttachments.length - 1]);
                } else {
                    showMmError('Only images, .txt, .md and .csv can be attached.');
                    return;
                }

                updateSendState();
            }

            /** The `attachments` field for the /api/chat payload, or null. */
            function mmPayload() {
                if (!mmAttachments.length) return null;
                const images = [];
                let document = null;
                for (let i = 0; i < mmAttachments.length; i++) {
                    const e = mmAttachments[i];
                    if (e.dataUrl) {
                        images.push({ mimeType: e.mimeType, data: e.dataUrl });
                    } else if (document === null) {
                        document = { name: e.name, text: e.text };
                    }
                }
                if (images.length === 0 && document === null) return null;
                const out = {};
                if (images.length) out.images = images;
                if (document !== null) out.document = document;
                return out;
            }

            /** Names of the multimodal attachments, for the visible user bubble. */
            function mmNames() {
                return mmAttachments.map(function(e) { return e.name; });
            }

            const mmPaperclip = document.getElementById('btnAttachImage');
            const mmInput = document.getElementById('imageInput');

            if (mmPaperclip && mmInput) {
                mmPaperclip.addEventListener('click', function() { mmInput.click(); });
            }
            if (mmInput) {
                mmInput.addEventListener('change', async function(e) {
                    const files = Array.from(e.target.files || []);
                    // Reset first so picking the same file twice still fires.
                    mmInput.value = '';
                    for (let i = 0; i < files.length; i++) await addMmFile(files[i]);
                });
            }

            // Turns a non-2xx JSON body into an Error carrying the contract's
            // code/model fields, so the caller can react to missing_api_key.
            async function backendError(res) {
                let detail = null;
                try {
                    detail = await res.json();
                } catch (e) {}
                const err = detail && detail.error ? detail.error : null;
                const out = new Error((err && err.message) ? err.message : 'HTTP ' + res.status);
                out.status = res.status;
                out.code = err ? err.code : undefined;
                out.model = err ? err.model : undefined;
                out.retryAfter = err ? err.retryAfter : undefined;
                return out;
            }

            // ===== NOTIFICATIONS =====
            // The toast stack and the global error boundary live in js/ui.js,
            // which is installed before this file. The shims below only cover
            // the case where it failed to load, so a missing module degrades to
            // console output instead of throwing on every call site.
            const notify = (window.ChatBotUI && window.ChatBotUI.toast)
                ? window.ChatBotUI.toast
                : function (message, options) {
                    console.warn('[toast]', message, options || {});
                    return { dismiss() {} };
                };

            const describeError = (window.ChatBotUI && window.ChatBotUI.describe)
                ? window.ChatBotUI.describe
                : function (error, fallback) {
                    if (error && typeof error.message === 'string' && error.message) return error.message;
                    return fallback;
                };

            /**
             * A 429 is expected on a busy free tier, so it gets a timed notice
             * with the countdown instead of only an inline card.
             */
            function reportTurnError(error) {
                if (!error || error.status !== 429) return;
                notify(describeError(error, 'You have reached the message limit. Please wait a moment.'), {
                    type: 'warn',
                    duration: 9000
                });
            }

            /**
             * Renders a failed turn with a Retry button.
             *
             * The message is set with textContent, so a vendor error string is
             * never interpreted as markup. Any partial text that did stream is
             * kept above the notice so the user does not lose it.
             */
            function renderTurnFailure(bubble, error, onRetry) {
                const message = describeError(error, 'The request failed.');

                if (error && error.partial) {
                    bubble.setText(error.partial + '\n\n- the reply stopped early.');
                } else {
                    bubble.setText('');
                }

                const host = bubble.element.querySelector('.message-body');
                const actions = bubble.element.querySelector('.message-actions');
                if (!host) return;

                const card = document.createElement('div');
                card.className = 'turn-error';
                card.setAttribute('role', 'alert');

                const heading = document.createElement('div');
                heading.className = 'turn-error-title';
                heading.textContent = 'This message could not be sent';

                const detail = document.createElement('div');
                detail.className = 'turn-error-detail';
                detail.textContent = message;

                card.appendChild(heading);
                card.appendChild(detail);

                const retry = document.createElement('button');
                retry.type = 'button';
                retry.className = 'btn primary turn-error-retry';
                retry.textContent = 'Retry';
                retry.addEventListener('click', function () {
                    card.remove();
                    onRetry();
                });
                card.appendChild(retry);

                if (actions) host.insertBefore(card, actions);
                else host.appendChild(card);
            }

            // ===== PROVIDER REQUEST ERRORS =====
            function requestFailed(url, e) {
                if (e && e.name === 'AbortError') {
                    return 'Request to ' + url + ' timed out. The model may still be loading - please try again.';
                }
                return 'Cannot reach ' + url + ' (' + ((e && e.message) ? e.message : 'network error') + ').';
            }

            // ===== BACKEND CHAT =====
            // Every assistant turn goes to POST /api/chat on this same origin.
            // The browser never talks to a provider domain: the server holds the
            // keys, picks the upstream, persists the conversation, and streams
            // the answer back as SSE.
            const API_BASE = '/api';

            /**
             * BYOK headers for a non-default model.
             *
             * The picker label is what the server routes on; the saved key and
             * any base URL / model override for that provider travel alongside
             * it, and are held only for the duration of the request.
             */
            function providerHeadersFor(key, keys) {
                const def = modelDef(key);
                const headers = {};
                if (def.provider === 'default') return headers;

                const apiKey = String(keys[def.key] || '').trim();
                if (apiKey) headers['X-Provider-Key'] = apiKey;

                const baseUrl = String(keys[def.key + 'BaseUrl'] || '').trim();
                if (baseUrl) headers['X-Provider-Base-Url'] = baseUrl.replace(/\/+$/, '');

                const model = String(keys[def.key + 'Model'] || '').trim();
                if (model) headers['X-Provider-Model'] = model;

                return headers;
            }

            /**
             * Reads one SSE line into `state`, dispatching on a blank line.
             *
             * `state.event` / `state.data` accumulate a single event's fields.
             * A blank line ends the event and hands it to `dispatch`.
             */
            function feedSseLine(line, state, dispatch) {
                if (line === '') {
                    if (state.data.length === 0 && state.event === '') return;
                    dispatch(state.event, state.data.join('\n'));
                    state.event = '';
                    state.data = [];
                    return;
                }
                if (line.charAt(0) === ':') return; // comment / keep-alive
                const colon = line.indexOf(':');
                const field = colon === -1 ? line : line.slice(0, colon);
                let value = colon === -1 ? '' : line.slice(colon + 1);
                if (value.charAt(0) === ' ') value = value.slice(1);

                if (field === 'event') state.event = value;
                else if (field === 'data') state.data.push(value);
            }

            /**
             * Streams one assistant turn from POST /api/chat.
             *
             * `onDelta` receives every chunk of text as it arrives, so the
             * caller can paint the reply incrementally. Resolves with
             * { conversationId, content }; the caller adopts the id when the
             * server created a new conversation for this turn.
             */
            async function callAssistant(modelKey, text, files, onDelta, signal, ragText, mmAttachment, intent) {
                const def = modelDef(modelKey);

                // Lightweight RAG: fold the attached document's text into this
                // single turn as a hidden context block. The visible user bubble
                // still shows only the question (built separately by the caller).
                let message = buildUserText(text, files);
                // Web search context: the bracketed numbers match the result
                // cards shown above the composer.
                const webSearch = window.ChatBotWebSearch;
                const wantsWeb = webSearch && typeof webSearch.wantsSearch === 'function' &&
                    (webSearch.wantsSearch() ||
                        (typeof webSearch.shouldAutoSearch === 'function' && webSearch.shouldAutoSearch(text)));
                if (wantsWeb) {
                    try {
                        const webContext = await webSearch.contextFor(text, signal);
                        if (webContext) message = webContext + '\n\nUser question: ' + message;
                    } catch (e) {
                        // A failed search must not block the answer; the model can
                        // still reply from its own knowledge.
                        if (e && e.name === 'AbortError') throw e;
                    }
                }
                if (ragText) {
                    message = '[CONTEXT:\n' + ragText + '\n]\n\n'
                        + 'Based on the context above, answer this question: ' + message;
                }

                // Send the prior turns so a stateless backend (e.g. the Vercel
                // serverless function) can rebuild the context without a database.
                // The current turn is re-sent as `message`, so the history stops
                // just before the last user message. The local Express backend
                // ignores this extra field and keeps using its own DB.
                let lastUserId = -1;
                for (let i = 0; i < chatHistory.length; i++) {
                    if (chatHistory[i] && chatHistory[i].role === 'user') lastUserId = i;
                }
                const history = (lastUserId > 0 ? chatHistory.slice(0, lastUserId) : [])
                    .map(function(m) {
                        return {
                            role: m.role === 'user' ? 'user' : 'assistant',
                            content: String(m.text || '')
                        };
                    })
                    .filter(function(m) { return m.content !== ''; })
                    .slice(-40);

                const payload = {
                    message: message,
                    model: def.label
                };
                if (history.length) payload.history = history;
                if (activeConversationId) payload.conversationId = activeConversationId;
                // Only sent when present, so a text-only turn stays byte-for-byte
                // the request this client made before multimodal existed.
                if (mmAttachment) payload.attachments = mmAttachment;
                // Generation parameters (system prompt, temperature, top-p, max
                // tokens) come from the settings store and are only present when
                // the user actually set them, so provider defaults still apply.
                const chatParams = (window.ChatBotSettings && typeof window.ChatBotSettings.chatParameters === 'function')
                    ? window.ChatBotSettings.chatParameters()
                    : {};
                if (Object.keys(chatParams).length > 0) payload.parameters = chatParams;

                // Memory (Section 8). Both flags are only sent when they change
                // the default, so an ordinary turn is unchanged on the wire.
                if (!conversationMemoryEnabled()) payload.memoryEnabled = false;
                const chatsEngine = window.ChatBotChats;
                const tempSession = !!(chatsEngine && typeof chatsEngine.isTemporary === 'function'
                    && chatsEngine.isTemporary());
                if (tempSession && temporaryMemoryOptIn()) payload.allowTemporaryMemory = true;

                // A selected knowledge base answers through /api/knowledge/ask,
                // which retrieves chunks and returns page-level citations.
                const knowledge = window.ChatBotKnowledge;
                if (knowledge && knowledge.wantsGrounded()) {
                    const grounded = await knowledge.ask({
                        message: message,
                        onDelta: onDelta,
                        signal: signal
                    });
                    return {
                        conversationId: activeConversationId,
                        content: grounded.content,
                        citations: grounded.citations
                    };
                }

                // Message-tree engine. When a catalog model (Free or BYOK) is
                // selected and this origin serves /api/chats, the turn goes
                // there: the server holds the tree, so no history is replayed.
                const engine = window.ChatBotChats;
                if (engine && engine.canStream()) {
                    const turn = await engine.streamTurn({
                        conversationId: activeConversationId,
                        message: message,
                        title: message,
                        intent: intent || 'send',
                        parameters: chatParams,
                        ...(mmAttachment ? { attachments: mmAttachment } : {}),
                        onDelta: onDelta,
                        signal: signal
                    });
                    return {
                        conversationId: turn.conversationId,
                        content: turn.content,
                        messageId: turn.messageId
                    };
                }

                const headers = Object.assign(
                    { 'Content-Type': 'application/json' },
                    providerHeadersFor(modelKey, getApiKeys())
                );

                let res;
                try {
                    res = await fetch(API_BASE + '/chat', {
                        method: 'POST',
                        headers: headers,
                        credentials: 'same-origin',
                        body: JSON.stringify(payload),
                        signal: signal
                    });
                } catch (e) {
                    // A user-initiated abort is not a connectivity failure.
                    if (e && e.name === 'AbortError') throw e;
                    throw new Error(requestFailed('the server', e));
                }

                if (!res.ok) throw await backendError(res);
                if (!res.body) throw new Error('Streaming is not supported by this browser.');

                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                const state = { event: '', data: [] };
                let buffer = '';
                let conversationId = null;
                let content = '';
                let streamError = null;
                // Section 8 indicators: which memories shaped this answer, and
                // which new candidates were detected while producing it.
                let memoriesUsed = [];
                let memoryCandidates = [];

                const dispatch = function(event, data) {
                    if (data === '' || data === '[DONE]') return;
                    let parsed;
                    try {
                        parsed = JSON.parse(data);
                    } catch (e) {
                        return; // a partial frame or a non-JSON keep-alive
                    }
                    if (event === 'meta') {
                        if (parsed.conversationId) conversationId = parsed.conversationId;
                        if (Array.isArray(parsed.memoriesUsed)) memoriesUsed = parsed.memoriesUsed;
                    } else if (event === 'delta') {
                        if (typeof parsed.text === 'string' && parsed.text !== '') {
                            content += parsed.text;
                            onDelta(parsed.text);
                        }
                    } else if (event === 'done') {
                        if (typeof parsed.content === 'string') content = parsed.content;
                        if (Array.isArray(parsed.memoriesUsed)) memoriesUsed = parsed.memoriesUsed;
                        if (Array.isArray(parsed.memoryCandidates)) memoryCandidates = parsed.memoryCandidates;
                    } else if (event === 'error') {
                        streamError = new Error(parsed.message || 'The assistant failed to finish this response.');
                    }
                };

                try {
                    for (;;) {
                        const step = await reader.read();
                        if (step.done) break;
                        // A chunk can end mid-event, so only whole lines are
                        // consumed and the tail stays in the buffer.
                        buffer += decoder.decode(step.value, { stream: true });
                        let newline;
                        while ((newline = buffer.indexOf('\n')) !== -1) {
                            let line = buffer.slice(0, newline);
                            buffer = buffer.slice(newline + 1);
                            if (line.charAt(line.length - 1) === '\r') line = line.slice(0, -1);
                            feedSseLine(line, state, dispatch);
                        }
                    }
                    buffer += decoder.decode();
                    if (buffer !== '') feedSseLine(buffer.replace(/\r$/, ''), state, dispatch);
                    feedSseLine('', state, dispatch);
                } finally {
                    if (typeof reader.releaseLock === 'function') reader.releaseLock();
                }

                if (streamError) {
                    // Keep whatever arrived before the failure; the server saved
                    // the same partial turn, so the view matches a reload.
                    streamError.partial = content;
                    throw streamError;
                }
                if (content === '') throw new Error('The assistant returned an empty reply.');
                return {
                    conversationId: conversationId,
                    content: content,
                    memoriesUsed: memoriesUsed,
                    memoryCandidates: memoryCandidates
                };
            }

            // ===== BACKEND (optional account service) =====

            // ===== AUTH (session via /api backend when present; guest otherwise) =====
            let currentUser = null;

            function ownerKey() {
                return currentUser ? ('user:' + (currentUser.id || currentUser.email)) : 'guest';
            }

            // Last owner this browser applied. Null until auth resolves, so the
            // very first resolution is not mistaken for an owner change.
            let appliedOwner = null;

            function applyOwner() {
                // Only the display profile is per-owner in this browser; the
                // conversation list comes from the API for whoever the server
                // says is asking.
                window.ChatBotStore.setOwner(ownerKey());
            }

            // Display name/photo: local per-owner profile overrides account data.
            function resolveProfile() {
                const stored = window.ChatBotStore.loadProfile();
                const baseName = currentUser ? (currentUser.name || currentUser.email || 'User') : 'User';
                return {
                    name: (stored.name && stored.name.trim()) ? stored.name.trim() : baseName,
                    photo: stored.photo || ''
                };
            }

            function paintAvatar(el, photo, initial) {
                if (!el) return;
                if (photo) {
                    el.textContent = '';
                    const img = document.createElement('img');
                    img.src = photo;
                    img.alt = '';
                    el.appendChild(img);
                } else {
                    el.textContent = initial;
                }
            }

            function renderFooter() {
                const profile = resolveProfile();
                const initial = (profile.name.trim().charAt(0) || 'U').toUpperCase();
                paintAvatar(userAvatar, profile.photo, initial);
                if (userName) userName.textContent = profile.name;
                if (userPlan) userPlan.textContent = currentUser ? (currentUser.email || 'Free Plan') : 'Free Plan';
                if (menuSignIn) menuSignIn.hidden = !!currentUser;
                if (menuSignOut) menuSignOut.hidden = !currentUser;
            }

            function closeUserMenu() {
                if (userMenu) userMenu.hidden = true;
                if (userBtn) userBtn.setAttribute('aria-expanded', 'false');
            }

            function resetChatView() {
                // A reply still being read aloud must not keep talking after the
                // user clears the thread or switches conversation.
                if (typeof window !== 'undefined' && window.ChatBotVoice) window.ChatBotVoice.stop();
                // Via the setter, not a bare null: this also clears the
                // persisted pointer. Leaving it behind makes the next boot try
                // to restore a thread that the current owner cannot see.
                setActiveConversationId(null);
                chatStarted = false;
                welcomeScreen.style.display = '';
                messagesWrapper.classList.remove('visible');
                messagesWrapper.innerHTML = '';
                chatInput.value = '';
                chatInput.style.height = 'auto';
                attachedFiles.length = 0;
                const filePreviewArea = document.getElementById('filePreviewArea');
                if (filePreviewArea) {
                    filePreviewArea.innerHTML = '';
                    filePreviewArea.hidden = true;
                }
                clearMmAttachments();
                clearRagDoc();
                updateSendState();
                renderHistory();
            }

            function notifyAccountPanel() {
                if (window.ChatBotAuth && typeof window.ChatBotAuth.refreshAccountPanel === 'function') {
                    window.ChatBotAuth.refreshAccountPanel();
                }
            }

            // ===== SERVER CAPABILITIES =====
            // Declared here, above every caller, because `let` is in the temporal
            // dead zone until this statement runs. refreshAuth() is invoked
            // during the same IIFE body further down, so a definition placed
            // next to its only other caller would be read before it exists.
            //
            // Reads /api/health once and caches which optional APIs exist.
            //
            // Without this the app asks for /api/auth/me and /api/conversations
            // on every load and logs a 404 each time. That is noise rather than
            // signal: the answer cannot change without a deploy, and a deploy
            // reloads the page anyway.
            let serverCapabilities = null;

            async function serverCapabilitiesOnce() {
                if (serverCapabilities) return serverCapabilities;
                try {
                    const res = await fetch(API_BASE + '/health', { headers: { Accept: 'application/json' } });
                    if (res.ok) {
                        const info = await res.json();
                        serverCapabilities = {
                            auth: !!(info && info.auth === true),
                            conversations: !!(info && info.conversations === true)
                        };
                        // The anon key is publishable by design; RLS is what
                        // protects the rows.
                        if (info && info.supabase && typeof info.supabase.url === 'string') {
                            SUPA_URL = info.supabase.url;
                            SUPA_KEY = typeof info.supabase.anonKey === 'string' ? info.supabase.anonKey : '';
                        }
                    }
                } catch (e) {
                    // Offline or cold-starting. Leave null so the next call retries.
                }
                return serverCapabilities;
            }

            /** True when the address bar shows a shared, read-only conversation. */
            function isShareRoute() {
                return !!(window.ChatBotShare && window.ChatBotShare.currentRoute().name === 'share');
            }
            // Accounts are optional. A deployment without Supabase configured has
            // no /api/auth/* function at all, and probing it on every load only
            // fills the console with 404s. The capability is read once from
            // /api/health, which always exists, and cached for the session.
            async function probeAuthCapability() {
                const capabilities = await serverCapabilitiesOnce();
                return capabilities ? capabilities.auth : true;
            }

            async function refreshAuth() {
                const available = await probeAuthCapability();

                let user = null;
                if (available) {
                    try {
                        const r = await fetch(API_BASE + '/auth/me', { credentials: 'same-origin' });
                        if (r.status === 404 || r.status === 503) {
                            // The capability probe raced a deployment with no auth
                            // function. Stop asking for the rest of this session.
                            if (serverCapabilities) serverCapabilities.auth = false;
                        } else if (r.ok) {
                            const d = await r.json();
                            user = d && d.user ? d.user : null;
                        }
                    } catch (e) {
                        // Network failure or a non-JSON body: fall through to
                        // guest mode rather than leaving a half-signed-in state.
                        user = null;
                    }
                }

                // Anything short of a confirmed session is guest mode. The rest
                // of the app reads currentUser, so this single assignment is
                // what guarantees a clean, unauthenticated state.
                currentUser = user || null;
                applyOwner();
                // The active thread belongs to whoever owned it. When the owner
                // changes (guest -> account, or account -> account) the open
                // conversation may no longer be visible in the scoped list, so
                // the pointer is dropped rather than left pointing at a record
                // that is now filtered out of this owner's view.
                const previousOwner = appliedOwner;
                if (appliedOwner !== null && appliedOwner !== ownerKey()) {
                    setActiveConversationId(null);
                    resetChatView();
                }
                appliedOwner = ownerKey();
                renderFooter();
                notifyAccountPanel();
                // The view is rebuilt after auth resolves so the history shown
                // matches the active owner (guest or account) -- but only while
                // the composer is still idle. Awaiting /auth/me is a network
                // round trip, and resetting a thread the user has already started
                // would drop their message and orphan the session it created.
                if (!chatStarted && !activeConversationId) resetChatView();
                await refreshConversations();
                return currentUser;
            }

            async function doSignOut(everywhere) {
                // "Log out everywhere" needs this browser's session to still be
                // valid, so it runs before the plain logout.
                if (everywhere) {
                    try {
                        await fetch(API_BASE + '/auth/logout-all', { method: 'POST', credentials: 'same-origin' });
                    } catch (e) {}
                }
                try {
                    await fetch(API_BASE + '/auth/logout', { method: 'POST', credentials: 'same-origin' });
                } catch (e) {}
                currentUser = null;
                applyOwner();
                appliedOwner = ownerKey();
                renderFooter();
                notifyAccountPanel();
                // Signing out does switch owner, so the view is reset even if a
                // turn is in flight: the local thread belongs to the old owner.
                resetChatView();
                // Signing out switches the owner the server scopes to, so the
                // sidebar is re-read rather than assumed.
                await refreshConversations();
            }

            async function deleteAccount() {
                if (!currentUser) return false;
                try {
                    // The endpoint requires an explicit confirmation in the body.
                    await fetch(API_BASE + '/auth/account', {
                        method: 'DELETE',
                        headers: { 'Content-Type': 'application/json' },
                        credentials: 'same-origin',
                        body: JSON.stringify({ confirm: true })
                    });
                } catch (e) {}
                await doSignOut(false);
                return true;
            }

            window.ChatBotAuth = window.ChatBotAuth || {};
            window.ChatBotAuth.getUser = function() { return currentUser; };
            window.ChatBotAuth.signOut = function(everywhere) { return doSignOut(!!everywhere); };
            window.ChatBotAuth.deleteAccount = function() { return deleteAccount(); };

            // After auth resolves, rebuild the last local thread (IndexedDB).
            refreshAuth().then(function() {
                // Sesi guest (tanpa akun) tidak boleh survive browser close.
                // sessionStorage dibersihkan otomatis saat tab/browser ditutup,
                // jadi kita gunakannya sebagai penanda: jika flag belum ada,
                // ini adalah sesi browser baru dan sisa sesi guest dari
                // sesi sebelumnya di IndexedDB harus dibuang.
                if (!currentUser && !sessionStorage.getItem('chatbot_guest_session')) {
                    clearGuestSessions().then(function() {
                        try { localStorage.removeItem('chatbotai_active_conversation_id'); } catch (e) {}
                    });
                }
                try { sessionStorage.setItem('chatbot_guest_session', '1'); } catch (e) {}
                restoreLocalHistory();
            });

            // ===== SIDEBAR FOOTER USER MENU (opens upward) =====
            const HELP_TEXT = 'Here is how to use ChatBot AI:\n\n'
                + '**Start chatting** - type below and press Enter. Use New chat to start over.\n\n'
                + '**History** - every chat is saved on this device (and to your account when signed in). Rename with the pencil icon, delete with the trash icon, click any item to continue it.\n\n'
                + '**Models** - pick a model from the dropdown in the input box. "OpenRouter Free" runs on the server\'s own OpenRouter key, so it costs you nothing and needs no setup (the free tier is rate limited, so it can be busy); GPT-4o, Gemini, Claude, DeepSeek and Groq are sent through the server with the API key you save in Settings - API Key.\n\n'
                + '**Images** - pick "Image" (or type /image followed by a description) to generate a picture. It uses your OpenAI or Gemini key, whichever is saved.\n\n'
                + '**Attachments** - the paperclip attaches an image or a .txt/.md/.csv file. Images are read by vision models (GPT-4o, Gemini, Claude); text files are read by every model. Files attached from the + menu are name-only.\n\n'
                + '**Account** - sign in to keep your chat history on your account. Signing out clears the view; signing back in reloads your saved chats.';

            function showHelpChat() {
                // Same reason as resetChatView: the persisted pointer must go too,
                // or the help chat's "no active conversation" state is undone by
                // the next page load.
                setActiveConversationId(null);
                chatStarted = true;
                welcomeScreen.style.display = 'none';
                messagesWrapper.classList.add('visible');
                messagesWrapper.innerHTML = '';
                const helpBubble = addMessage('assistant', HELP_TEXT);
                if (helpBubble && helpBubble.element) {
                    helpBubble.element.setAttribute('data-transient', 'true');
                }
                renderHistory();
                isPinnedToBottom = true;
                scrollToBottom(true);
                if (getBreakpoint() !== 'desktop') {
                    closeSidebar();
                }
                chatInput.focus();
            }

            if (userBtn && userMenu) {
                userBtn.addEventListener('click', function(e) {
                    e.stopPropagation();
                    const willOpen = userMenu.hidden;
                    userMenu.hidden = !willOpen;
                    userBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
                });
                userMenu.addEventListener('click', function(e) {
                    e.stopPropagation();
                });
            }

            if (menuSignIn) {
                menuSignIn.addEventListener('click', function() {
                    closeUserMenu();
                    window.location.assign('./components/auth/signup.html');
                });
            }

            if (menuSettings) {
                menuSettings.addEventListener('click', function() {
                    closeUserMenu();
                    if (window.ChatBotSettings && typeof window.ChatBotSettings.openPanel === 'function') {
                        window.ChatBotSettings.openPanel('general');
                    }
                });
            }

            if (menuSubscription) {
                menuSubscription.addEventListener('click', function() {
                    closeUserMenu();
                    if (window.ChatBotSettings && typeof window.ChatBotSettings.openPanel === 'function') {
                        window.ChatBotSettings.openPanel('subscription');
                    }
                });
            }

            if (menuHelpFeedback) {
                menuHelpFeedback.addEventListener('click', function() {
                    closeUserMenu();
                    if (window.ChatBotSettings && typeof window.ChatBotSettings.openPanel === 'function') {
                        window.ChatBotSettings.openPanel('help-feedback');
                    }
                });
            }

            if (menuHelp) {
                menuHelp.addEventListener('click', function() {
                    closeUserMenu();
                    showHelpChat();
                });
            }

            if (menuSignOut) {
                menuSignOut.addEventListener('click', function() {
                    closeUserMenu();
                    doSignOut(false);
                });
            }

            // ===== PROFILE POPUP (photo + rename + email) =====
            const profileOverlay = document.getElementById('profileOverlay');
            const profileMain = document.getElementById('profileMain');
            const profileCropView = document.getElementById('profileCrop');
            const profilePhoto = document.getElementById('profilePhoto');
            const profileName = document.getElementById('profileName');
            const profileEmail = document.getElementById('profileEmail');
            const profileError = document.getElementById('profileError');
            const btnPhotoEdit = document.getElementById('btnPhotoEdit');
            const photoInput = document.getElementById('photoInput');
            const btnRenameProfile = document.getElementById('btnRenameProfile');
            const btnProfileClose = document.getElementById('btnProfileClose');
            const cropCanvas = document.getElementById('cropCanvas');
            const cropZoom = document.getElementById('cropZoom');
            const btnCropSave = document.getElementById('btnCropSave');
            const btnCropCancel = document.getElementById('btnCropCancel');

            function showProfileError(msg) {
                if (!profileError) return;
                if (!msg) {
                    profileError.hidden = true;
                    profileError.textContent = '';
                } else {
                    profileError.textContent = msg;
                    profileError.hidden = false;
                }
            }

            function refreshProfileView() {
                const profile = resolveProfile();
                const initial = (profile.name.trim().charAt(0) || 'U').toUpperCase();
                paintAvatar(profilePhoto, profile.photo, initial);
                if (profileName) profileName.textContent = profile.name;
                if (profileEmail) {
                    profileEmail.textContent = currentUser ? (currentUser.email || 'Signed in') : 'Not signed in';
                }
            }

            function openProfile() {
                if (!profileOverlay) return;
                showProfileError(null);
                exitCropMode();
                refreshProfileView();
                profileOverlay.hidden = false;
            }

            function closeProfile() {
                if (profileOverlay) profileOverlay.hidden = true;
                exitCropMode();
                if (photoInput) photoInput.value = '';
            }

            if (menuProfile) {
                menuProfile.addEventListener('click', function() {
                    closeUserMenu();
                    openProfile();
                });
            }

            if (btnProfileClose) {
                btnProfileClose.addEventListener('click', closeProfile);
            }

            if (profileOverlay) {
                profileOverlay.addEventListener('click', function(e) {
                    if (e.target === profileOverlay) closeProfile();
                });
            }

            document.addEventListener('keydown', function(e) {
                if (e.key === 'Escape' && profileOverlay && !profileOverlay.hidden) {
                    if (profileOverlay.querySelector('.profile-name-input')) return;
                    closeProfile();
                }
            });

            // Rename display name (stored per owner, overrides account name).
            if (btnRenameProfile) {
                btnRenameProfile.addEventListener('click', function() {
                    if (!profileName || profileName.querySelector('.profile-name-input')) return;
                    const stored = window.ChatBotStore.loadProfile();
                    const input = document.createElement('input');
                    input.type = 'text';
                    input.className = 'profile-name-input';
                    input.value = stored.name || '';
                    input.placeholder = resolveProfile().name;
                    input.setAttribute('aria-label', 'Display name');
                    input.maxLength = 40;
                    let done = false;
                    function commit(save) {
                        if (done) return;
                        done = true;
                        if (save) {
                            const v = input.value.trim();
                            const next = window.ChatBotStore.loadProfile();
                            next.name = v;
                            if (!window.ChatBotStore.saveProfile(next)) {
                                showProfileError('Could not save name (browser storage is unavailable).');
                            } else {
                                showProfileError(null);
                            }
                            refreshProfileView();
                            renderFooter();
                        } else {
                            refreshProfileView();
                        }
                    }
                    input.addEventListener('click', function(ev) { ev.stopPropagation(); });
                    input.addEventListener('keydown', function(ev) {
                        ev.stopPropagation();
                        if (ev.key === 'Enter') commit(true);
                        else if (ev.key === 'Escape') commit(false);
                    });
                    input.addEventListener('blur', function() { commit(true); });
                    profileName.textContent = '';
                    profileName.appendChild(input);
                    input.focus();
                    input.select();
                });
            }

            // Photo crop engine: drag to pan, slider to zoom, save 256px JPEG.
            const cropState = { img: null, zoom: 1, ox: 0, oy: 0, dragging: false, sx: 0, sy: 0, sox: 0, soy: 0 };

            function cropBaseScale() {
                if (!cropState.img || !cropCanvas) return 1;
                return Math.max(cropCanvas.width / cropState.img.naturalWidth, cropCanvas.height / cropState.img.naturalHeight);
            }

            function clampCropOffset() {
                if (!cropState.img || !cropCanvas) return;
                const s = cropBaseScale() * cropState.zoom;
                const dw = cropState.img.naturalWidth * s;
                const dh = cropState.img.naturalHeight * s;
                const maxX = Math.max(0, (dw - cropCanvas.width) / 2);
                const maxY = Math.max(0, (dh - cropCanvas.height) / 2);
                cropState.ox = Math.min(maxX, Math.max(-maxX, cropState.ox));
                cropState.oy = Math.min(maxY, Math.max(-maxY, cropState.oy));
            }

            function drawCrop() {
                if (!cropState.img || !cropCanvas) return;
                const ctx = cropCanvas.getContext('2d');
                if (!ctx) return;
                clampCropOffset();
                const s = cropBaseScale() * cropState.zoom;
                const dw = cropState.img.naturalWidth * s;
                const dh = cropState.img.naturalHeight * s;
                ctx.clearRect(0, 0, cropCanvas.width, cropCanvas.height);
                ctx.fillStyle = '#000';
                ctx.fillRect(0, 0, cropCanvas.width, cropCanvas.height);
                ctx.drawImage(cropState.img, (cropCanvas.width - dw) / 2 + cropState.ox, (cropCanvas.height - dh) / 2 + cropState.oy, dw, dh);
            }

            function enterCropMode() {
                if (profileMain) profileMain.hidden = true;
                if (profileCropView) profileCropView.hidden = false;
                showProfileError(null);
                drawCrop();
            }

            function exitCropMode() {
                cropState.img = null;
                cropState.zoom = 1;
                cropState.ox = 0;
                cropState.oy = 0;
                cropState.dragging = false;
                if (cropZoom) cropZoom.value = '1';
                if (profileCropView) profileCropView.hidden = true;
                if (profileMain) profileMain.hidden = false;
            }

            if (btnPhotoEdit && photoInput) {
                btnPhotoEdit.addEventListener('click', function() {
                    photoInput.click();
                });
                photoInput.addEventListener('change', function() {
                    const file = photoInput.files && photoInput.files[0];
                    if (!file) return;
                    if (!file.type || file.type.indexOf('image/') !== 0) {
                        showProfileError('Please choose an image file.');
                        photoInput.value = '';
                        return;
                    }
                    if (file.size > 8 * 1024 * 1024) {
                        showProfileError('Image is too large (max 8 MB).');
                        photoInput.value = '';
                        return;
                    }
                    const reader = new FileReader();
                    reader.onload = function() {
                        const img = new Image();
                        img.onload = function() {
                            cropState.img = img;
                            cropState.zoom = 1;
                            cropState.ox = 0;
                            cropState.oy = 0;
                            if (cropZoom) cropZoom.value = '1';
                            enterCropMode();
                        };
                        img.onerror = function() {
                            showProfileError('Could not read that image.');
                            photoInput.value = '';
                        };
                        img.src = reader.result;
                    };
                    reader.onerror = function() {
                        showProfileError('Could not read that file.');
                        photoInput.value = '';
                    };
                    reader.readAsDataURL(file);
                });
            }

            if (cropZoom) {
                cropZoom.addEventListener('input', function() {
                    cropState.zoom = parseFloat(cropZoom.value) || 1;
                    drawCrop();
                });
            }

            if (cropCanvas) {
                cropCanvas.addEventListener('pointerdown', function(e) {
                    if (!cropState.img) return;
                    cropState.dragging = true;
                    cropState.sx = e.clientX;
                    cropState.sy = e.clientY;
                    cropState.sox = cropState.ox;
                    cropState.soy = cropState.oy;
                    try { cropCanvas.setPointerCapture(e.pointerId); } catch (err) {}
                });
                cropCanvas.addEventListener('pointermove', function(e) {
                    if (!cropState.dragging || !cropState.img) return;
                    const rect = cropCanvas.getBoundingClientRect();
                    const scale = cropCanvas.width / rect.width;
                    cropState.ox = cropState.sox + (e.clientX - cropState.sx) * scale;
                    cropState.oy = cropState.soy + (e.clientY - cropState.sy) * scale;
                    drawCrop();
                });
                function endDrag() { cropState.dragging = false; }
                cropCanvas.addEventListener('pointerup', endDrag);
                cropCanvas.addEventListener('pointercancel', endDrag);
            }

            if (btnCropCancel) {
                btnCropCancel.addEventListener('click', function() {
                    exitCropMode();
                    if (photoInput) photoInput.value = '';
                });
            }

            if (btnCropSave) {
                btnCropSave.addEventListener('click', function() {
                    if (!cropState.img) {
                        exitCropMode();
                        return;
                    }
                    try {
                        const out = document.createElement('canvas');
                        out.width = 256;
                        out.height = 256;
                        const ctx = out.getContext('2d');
                        const s = cropBaseScale() * cropState.zoom;
                        const k = 256 / cropCanvas.width;
                        const dw = cropState.img.naturalWidth * s * k;
                        const dh = cropState.img.naturalHeight * s * k;
                        ctx.fillStyle = '#000';
                        ctx.fillRect(0, 0, 256, 256);
                        ctx.drawImage(cropState.img, (256 - dw) / 2 + cropState.ox * k, (256 - dh) / 2 + cropState.oy * k, dw, dh);
                        const dataUrl = out.toDataURL('image/jpeg', 0.85);
                        const next = window.ChatBotStore.loadProfile();
                        next.photo = dataUrl;
                        if (!window.ChatBotStore.saveProfile(next)) {
                            showProfileError('Could not save photo (browser storage is full or unavailable).');
                            return;
                        }
                        showProfileError(null);
                        refreshProfileView();
                        renderFooter();
                        exitCropMode();
                        if (photoInput) photoInput.value = '';
                    } catch (err) {
                        showProfileError('Could not save photo.');
                    }
                });
            }

            // ===== SIDEBAR TOGGLE =====
            function getBreakpoint() {
                const w = window.innerWidth;
                if (w <= 768) return 'mobile';
                if (w <= 1024) return 'tablet';
                return 'desktop';
            }

            function isSidebarVisible() {
                return !sidebar.classList.contains('collapsed');
            }

            function openSidebar() {
                sidebar.classList.remove('collapsed');
                if (getBreakpoint() !== 'desktop') {
                    overlay.classList.add('visible');
                    document.body.style.overflow = 'hidden';
                }
            }

            function closeSidebar() {
                sidebar.classList.add('collapsed');
                overlay.classList.remove('visible');
                document.body.style.overflow = '';
            }

            function toggleSidebar() {
                if (isSidebarVisible()) {
                    closeSidebar();
                } else {
                    openSidebar();
                }
            }

            btnOpen.addEventListener('click', toggleSidebar);
            overlay.addEventListener('click', closeSidebar);

            // Initialize sidebar state: closed by default on first open
            function initSidebar() {
                const bp = getBreakpoint();
                if (bp === 'desktop') {
                    sidebar.classList.add('collapsed');
                    overlay.classList.remove('visible');
                } else {
                    sidebar.classList.add('collapsed');
                    overlay.classList.remove('visible');
                }
            }

            // ===== WORKSPACE SECTIONS (Sections 8, 12, 26) =====
            // Memory, Image Library and Canvas are reachable from the sidebar;
            // the two client modules install their own drawer/editor bindings.
            function initWorkspaceSections() {
                const openMemory = document.getElementById('wsMemory');
                if (openMemory) openMemory.addEventListener('click', function() {
                    if (window.ChatBotMemory) window.ChatBotMemory.openDrawer();
                    closeSidebar();
                });

                const openImages = document.getElementById('wsImageLibrary');
                if (openImages) openImages.addEventListener('click', function() {
                    if (window.ChatBotImages) window.ChatBotImages.openLibrary();
                    closeSidebar();
                });

                const openCanvas = document.getElementById('wsCanvas');
                if (openCanvas) openCanvas.addEventListener('click', function() {
                    if (window.ChatBotCanvas) window.ChatBotCanvas.open();
                    closeSidebar();
                });

                const newCanvas = document.getElementById('btnNewCanvas');
                if (newCanvas) newCanvas.addEventListener('click', function() {
                    if (window.ChatBotCanvas) window.ChatBotCanvas.newDocument();
                    const dropdown = document.getElementById('plusDropdown');
                    if (dropdown) dropdown.hidden = true;
                });

                // Per-conversation memory switch, reflected on the composer.
                const convToggle = document.getElementById('convMemoryToggle');
                if (convToggle) {
                    convToggle.addEventListener('click', function() {
                        setConversationMemory(!conversationMemoryEnabled());
                        syncMemoryToggles();
                    });
                }

                const tempToggle = document.getElementById('tempMemoryToggle');
                if (tempToggle) {
                    tempToggle.addEventListener('click', function() {
                        const next = !temporaryMemoryOptIn();
                        try { window.localStorage.setItem('cbai.tempMemory', next ? '1' : '0'); } catch (e) { /* ignore */ }
                        syncMemoryToggles();
                    });
                }

                syncMemoryToggles();
                // A Temporary Chat can be switched on or off at any time, so the
                // two switches are re-read whenever the composer is focused.
                if (chatInput) chatInput.addEventListener('focus', syncMemoryToggles);

                // Code-block "Open in Canvas" uses one delegated listener, since
                // blocks are created by the Markdown renderer after load.
                if (messagesWrapper) {
                    messagesWrapper.addEventListener('click', function(event) {
                        const trigger = event.target.closest && event.target.closest('[data-code-canvas]');
                        if (!trigger || !window.ChatBotCanvas) return;
                        const block = trigger.closest('.code-block');
                        const code = block ? block.querySelector('code') : null;
                        if (!code) return;
                        window.ChatBotCanvas.openFromText(code.textContent || '', {
                            mode: 'code',
                            language: trigger.getAttribute('data-code-lang') || 'text',
                            title: 'Code snippet'
                        });
                    });
                }

                if (window.ChatBotMemory) window.ChatBotMemory.attach();
                if (window.ChatBotCanvas) window.ChatBotCanvas.attach();
            }

            initSidebar();
            initWorkspaceSections();

            let lastBreakpoint = getBreakpoint();
            window.addEventListener('resize', function() {
                const bp = getBreakpoint();
                if (bp !== lastBreakpoint) {
                    lastBreakpoint = bp;
                    initSidebar();
                }
            });

            // ===== TEXTAREA AUTO RESIZE + SEND STATE =====
            // Text-file attachment travels as text in the prompt, so it works with any
// model. An image needs a vision-capable model, so only that one is gated.
function mmNeedsVisionModel() {
                return mmImageCount() > 0 && !modelSupportsVision(currentModelKey);
            }

            function modelSupportsVision(key) {
                return key !== 'default' && key !== 'deepseek' && key !== 'groq';
            }

            function updateSendState() {
                if (sending) {
                    btnSend.disabled = false;
                    btnSend.classList.remove('active');
                    btnSend.classList.add('stopping');
                    btnSend.setAttribute('aria-label', 'Stop generating');
                    return;
                }
                btnSend.classList.remove('stopping');
                btnSend.setAttribute('aria-label', 'Send message');
                const hasText = chatInput.value.trim() !== '' || attachedFiles.length > 0
                    || !!ragDoc || mmAttachments.length > 0;
                btnSend.disabled = !hasText;
                btnSend.classList.toggle('active', hasText);
                // A hint, not a block: the turn is still sendable, but the user
                // should know this model will not look at the picture.
                if (mmPaperclip) {
                    mmPaperclip.classList.toggle('needs-vision', mmNeedsVisionModel());
                    mmPaperclip.title = mmNeedsVisionModel()
                        ? 'This model cannot read images - pick GPT-4o, Gemini or Claude'
                        : 'Attach image, .txt, .md or .csv';
                }
            }

            // While a reply streams the composer is locked: the model owns the
            // turn and the user either waits or presses Stop.
            function setComposerBusy(busy) {
                chatInput.readOnly = busy;
                chatInput.classList.toggle('is-busy', busy);
                chatInput.setAttribute('aria-busy', busy ? 'true' : 'false');
            }

            function stopGeneration() {
                if (!sending || !activeAbort) return;
                activeAbort.abort();
                chatInput.focus();
            }

            chatInput.addEventListener('input', function() {
                this.style.height = 'auto';
                this.style.height = Math.min(this.scrollHeight, 200) + 'px';
                updateSendState();
            });

            // ===== PASTE AN IMAGE =====
            // Ctrl/Cmd+V of a screenshot is the fastest way to ask about a
            // screenshot, so it becomes an attachment rather than a paste that
            // silently inserts nothing. Text pastes are left entirely alone.
            chatInput.addEventListener('paste', function(e) {
                const clipboard = e.clipboardData;
                if (!clipboard || !clipboard.items) return;

                const files = [];
                for (let i = 0; i < clipboard.items.length; i++) {
                    const item = clipboard.items[i];
                    if (!item.kind || item.kind !== 'file') continue;
                    const type = (item.type || '').toLowerCase();
                    if (type.indexOf('image/') !== 0) continue;

                    const blob = item.getAsFile();
                    if (!blob) continue;

                    // A clipboard blob has no filename, and addMmFile keys
                    // attachments by name, so one has to be synthesised. The
                    // extension comes from the real mime type so the server's
                    // image sniffing sees a consistent label.
                    const extension = type === 'image/jpeg' ? 'jpg'
                        : type.split('/')[1] || 'png';
                    files.push(new File([blob], 'pasted-image-' + (files.length + 1) + '.' + extension, {
                        type: blob.type || type,
                        lastModified: Date.now()
                    }));
                }

                if (files.length === 0) return;

                // Only swallow the paste once there is definitely an image;
                // otherwise the browser's normal text paste still happens.
                e.preventDefault();
                for (let i = 0; i < files.length; i++) {
                    addMmFile(files[i]);
                }
                updateSendState();
                notify(files.length === 1
                    ? 'Image pasted. Add a message to send it.'
                    : files.length + ' images pasted.', { type: 'info', duration: 3000 });
            });

            // ===== CONVERSATIONS (IndexedDB is the source of truth) =====
            // The sidebar and the open thread render from the local session store,
            // so they work offline and with no account backend. Web storage is only
            // used to remember which conversation was open.
            function findSessionIndex(id) {
                for (let i = 0; i < sessions.length; i++) {
                    if (sessions[i] && sessions[i].id === id) return i;
                }
                return -1;
            }

            function findSession(id) {
                const i = findSessionIndex(id);
                return i >= 0 ? sessions[i] : null;
            }

            function latestSessionId() {
                let best = null;
                let bestTs = -1;
                sessions.forEach(function(s) {
                    if (!s || !s.id) return;
                    const ts = parseServerTime(s.updatedAt || s.createdAt);
                    if (ts > bestTs) { bestTs = ts; best = s.id; }
                });
                return best;
            }

            // Rebuilds the render-ready `conversations` array (newest first) from
            // the session store. Shape matches what renderHistory() expects.
            function syncConversationList() {
                conversations = sessions
                    .slice()
                    .sort(function(a, b) {
                        return parseServerTime(b && (b.updatedAt || b.createdAt))
                            - parseServerTime(a && (a.updatedAt || a.createdAt));
                    })
                    .map(function(s) {
                        return {
                            id: s.id,
                            title: s.title || 'Untitled',
                            model: s.model || null,
                            created_at: s.createdAt,
                            updated_at: s.updatedAt
                        };
                    });
            }

            /**
             * Re-reads the sidebar from IndexedDB.
             *
             * IndexedDB is the source of truth: the sidebar and the open thread
             * survive a refresh and work with no account backend. A local Express
             * server, when present, is imported as a best-effort extra; a missing
             * server must never blank the list (the "No conversations yet" bug).
             */
            async function refreshConversations() {
                await ensureMigrated();
                // Same reason as in ensureMigrated: never read the store while a
                // session write is still in flight, or the sidebar can flicker
                // back to a stale (possibly empty) list.
                await sessionWritesSettled();
                try {
                    sessions = (await loadSessions()).slice();
                } catch (e) {
                    sessions = [];
                }
                syncConversationList();
                renderHistory();
                // Fire-and-forget; reads a backend's list if one exists.
                importServerConversations();
            }

            // Imports conversations that exist only on a local Express backend.
            // The serverless build has no such endpoint, so this is skipped
            // entirely there rather than firing a request that always 404s.
            let serverImportBusy = false;

            async function importServerConversations() {
                if (serverImportBusy) return;
                // A shared view has no local sessions and no owner to import
                // into; the conversation is already rendered from the link.
                if (isShareRoute()) return;

                serverImportBusy = true;
                try {
                    const capabilities = await serverCapabilitiesOnce();
                    if (!capabilities || !capabilities.conversations) return;

                    const res = await fetch(API_BASE + '/conversations', { credentials: 'same-origin' });
                    if (!res.ok) return;
                    const data = await res.json();
                    const list = Array.isArray(data.conversations) ? data.conversations : [];
                    let changed = false;
                    for (let i = 0; i < list.length; i++) {
                        const c = list[i];
                        if (!c || !c.id || findSessionIndex(c.id) >= 0) continue;
                        const now = new Date().toISOString();
                        const session = {
                            id: c.id,
                            title: c.title || 'Untitled',
                            model: c.model || null,
                            createdAt: c.created_at || now,
                            updatedAt: c.updated_at || c.created_at || now,
                            messages: []
                        };
                        sessions.push(session);
                        await saveSession(session);
                        changed = true;
                    }
                    if (changed) { syncConversationList(); renderHistory(); }
                } catch (e) {
                    // No account backend (static PWA): local sessions stand alone.
                } finally {
                    serverImportBusy = false;
                }
            }

            /**
             * The API returns 'YYYY-MM-DD HH:MM:SS.SSS' in UTC. Without a zone
             * marker the Date constructor reads that as local time, which would
             * file an evening chat under tomorrow's group.
             */
            function parseServerTime(value) {
                if (!value) return Date.now();
                const iso = String(value).trim().replace(' ', 'T');
                const ms = Date.parse(/[Zz]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : iso + 'Z');
                return Number.isNaN(ms) ? Date.now() : ms;
            }

            function conversationGroup(ts) {
                const startOfDay = function(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
                const diff = Math.round((startOfDay(new Date()) - startOfDay(new Date(ts))) / 86400000);
                if (diff <= 0) return 'Today';
                if (diff === 1) return 'Yesterday';
                if (diff < 7) return 'Previous 7 days';
                return 'Older';
            }

            const EDIT_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.85 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>';
            const DELETE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>';

            function renderHistory() {
                if (!chatHistoryNav) return;
                chatHistoryNav.innerHTML = '';
                if (!conversations.length) {
                    const empty = document.createElement('div');
                    empty.className = 'history-empty';
                    empty.textContent = 'No conversations yet';
                    chatHistoryNav.appendChild(empty);
                    return;
                }
                const order = ['Today', 'Yesterday', 'Previous 7 days', 'Older'];
                const buckets = { 'Today': [], 'Yesterday': [], 'Previous 7 days': [], 'Older': [] };
                conversations.forEach(function(c) {
                    buckets[conversationGroup(parseServerTime(c.updated_at || c.created_at))].push(c);
                });
                order.forEach(function(label) {
                    const items = buckets[label];
                    if (!items.length) return;
                    const section = document.createElement('div');
                    section.className = 'history-section';
                    const head = document.createElement('div');
                    head.className = 'history-label';
                    head.textContent = label;
                    section.appendChild(head);
                    items.forEach(function(convo) {
                        const item = document.createElement('div');
                        item.className = 'history-item' + (convo.id === activeConversationId ? ' active' : '');
                        item.setAttribute('data-id', convo.id);
                        const text = document.createElement('span');
                        text.className = 'history-item-text';
                        text.textContent = convo.title || 'Untitled';
                        const actions = document.createElement('div');
                        actions.className = 'history-item-actions';
                        const editBtn = document.createElement('button');
                        editBtn.className = 'btn-item-action';
                        editBtn.setAttribute('aria-label', 'Rename');
                        editBtn.title = 'Rename';
                        editBtn.innerHTML = EDIT_SVG;
                        const delBtn = document.createElement('button');
                        delBtn.className = 'btn-item-action';
                        delBtn.setAttribute('aria-label', 'Delete');
                        delBtn.title = 'Delete';
                        delBtn.innerHTML = DELETE_SVG;
                        actions.appendChild(editBtn);
                        actions.appendChild(delBtn);
                        item.appendChild(text);
                        item.appendChild(actions);
                        section.appendChild(item);
                    });
                    chatHistoryNav.appendChild(section);
                });
            }

            /**
             * Opens a conversation from IndexedDB. Falls back to the account
             * backend (local Express dev) for a thread not cached on this device.
             */
            async function loadConversation(id) {
                // Guard against a slower earlier load resolving after the user
                // has already moved on, which would paint the wrong session.
                loadConversationToken = loadConversationToken + 1;
                const token = loadConversationToken;

                await sessionWritesSettled();

                const local = findSession(id);
                if (local && Array.isArray(local.messages) && local.messages.length) {
                    renderSession(local);
                    return;
                }

                let data = null;
                try {
                    const res = await fetch(API_BASE + '/conversations/' + encodeURIComponent(id), {
                        credentials: 'same-origin'
                    });
                    if (!res.ok) throw new Error('HTTP ' + res.status);
                    data = await res.json();
                } catch (e) {
                    data = null;
                }

                // A newer navigation started while this fetch was in flight:
                // writing its result would repaint a session the user left.
                if (token !== loadConversationToken) return;

                if (data) {
                    const convo = data.conversation || {};
                    const messages = (Array.isArray(data.messages) ? data.messages : []).map(function(m) {
                        return {
                            id: m.id || newUuid(),
                            role: m.role === 'assistant' ? 'assistant' : 'user',
                            text: m.content || '',
                            createdAt: m.createdAt || m.created_at
                        };
                    });
                    const now = new Date().toISOString();
                    const session = {
                        id: id,
                        title: convo.title || (local && local.title) || 'Untitled',
                        model: convo.model || (local && local.model) || null,
                        createdAt: convo.created_at || (local && local.createdAt) || now,
                        updatedAt: convo.updated_at || (local && local.updatedAt) || now,
                        messages: messages
                    };
                    const idx = findSessionIndex(id);
                    if (idx >= 0) sessions[idx] = session; else sessions.push(session);
                    await saveSession(session);
                    syncConversationList();
                    renderSession(session);
                    return;
                }

                if (token !== loadConversationToken) return;

                if (local) { renderSession(local); return; }
                // The list was stale (deleted in another tab, say): re-read it.
                await refreshConversations();
            }

            // Paints one session into the main view and mirrors it as the active
            // local thread, so a refresh restores exactly this conversation.
            function renderSession(session) {
                if (!session) return;
                const messages = Array.isArray(session.messages) ? session.messages : [];

                setActiveConversationId(session.id);
                setModelPicker(modelKeyFromLabel(session.model));

                messagesWrapper.innerHTML = '';
                messages.forEach(function(m) {
                    addMessage(m.role === 'assistant' ? 'assistant' : 'user', m.text || '', { image: m.image });
                });
                const nodes = messagesWrapper.querySelectorAll('.message');
                for (let i = 0; i < nodes.length && i < messages.length; i++) {
                    if (messages[i].id) nodes[i].__clientId = messages[i].id;
                    if (messages[i].createdAt) nodes[i].__createdAt = messages[i].createdAt;
                }

                chatHistory = messages.slice();
                saveHistory(chatHistory);

                // Seed the last turn so Regenerate works on a re-opened thread.
                for (let k = messages.length - 1; k >= 0; k--) {
                    if (messages[k].role !== 'assistant') {
                        lastTurn = { raw: messages[k].text || '', files: [] };
                        break;
                    }
                }

                if (messages.length) {
                    chatStarted = true;
                    welcomeScreen.style.display = 'none';
                    messagesWrapper.classList.add('visible');
                } else {
                    chatStarted = false;
                    welcomeScreen.style.display = '';
                    messagesWrapper.classList.remove('visible');
                }
                renderHistory();
                isPinnedToBottom = true;
                scrollToBottom(true);
                updateScrollFab();
            }

                        // ===== SHARED VIEW BRIDGE =====
            // js/share-view.js renders shared conversations read-only and has no
            // access to the app's internals, so the two things it needs are
            // published here rather than pulling the chat module into it.
            window.__chatbotFormatText = formatText;

            /**
             * Copies a shared transcript into a fresh local conversation.
             *
             * The copy is local-only: it is saved like any other chat on this
             * device and is never written back to the original share link.
             */
            window.__chatbotForkConversation = function(messages) {
                startNewChat();
                messagesWrapper.innerHTML = '';
                messagesWrapper.classList.add('visible');
                welcomeScreen.style.display = 'none';
                chatStarted = true;

                const shared = Array.isArray(messages) ? messages : [];
                for (let i = 0; i < shared.length; i++) {
                    const m = shared[i];
                    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
                    addMessage(m.role, m.text || '', m.image ? { image: m.image } : undefined);
                }

                setActiveConversationId(activeConversationId || newUuid());
                persistHistory();
                renderHistory();
                scrollToBottom(true);
                chatInput.focus();
            };

            function startNewChat() {
                // A new chat has no id until the first message: the session is
                // created then, so an untouched "New chat" leaves no stray entry.
                setActiveConversationId(null);
                chatStarted = false;
                welcomeScreen.style.display = '';
                messagesWrapper.classList.remove('visible');
                messagesWrapper.innerHTML = '';
                clearHistory();
                // Start a fresh cloud session so the next thread syncs separately.
                if (window.ChatBotSync) window.ChatBotSync.onNewChat();
                renderHistory();
                isPinnedToBottom = true;
                updateScrollFab();
                if (getBreakpoint() !== 'desktop') {
                    closeSidebar();
                }
                chatInput.focus();
            }

            // ===== LOCAL PERSISTENCE (IndexedDB) =====
            // Two stores: `chats` keeps the open thread under `current` (so a
            // refresh/offline reload never loses it), and `sessions` keeps every
            // conversation keyed by its id (the sidebar's source of truth).
            const IDB_NAME = 'ChatBotDB';
            const IDB_STORE = 'chats';
            const IDB_SESSIONS = 'sessions';
            const IDB_KEY = 'current';
            const IDB_VERSION = 2;
            let chatHistory = [];
            let dbPromise = null;
            let migrated = false;

            function initDB() {
                if (dbPromise) return dbPromise;
                dbPromise = new Promise(function(resolve) {
                    if (!('indexedDB' in window)) { resolve(null); return; }
                    let req;
                    try {
                        req = indexedDB.open(IDB_NAME, IDB_VERSION);
                    } catch (e) { resolve(null); return; }
                    req.onupgradeneeded = function() {
                        const db = req.result;
                        if (!db.objectStoreNames.contains(IDB_STORE)) {
                            db.createObjectStore(IDB_STORE);
                        }
                        if (!db.objectStoreNames.contains(IDB_SESSIONS)) {
                            db.createObjectStore(IDB_SESSIONS, { keyPath: 'id' });
                        }
                    };
                    req.onsuccess = function() { resolve(req.result); };
                    req.onerror = function() { resolve(null); };
                });
                return dbPromise;
            }

            function idbWrite(storeName, mutate) {
                return initDB().then(function(db) {
                    if (!db) return null;
                    return new Promise(function(resolve) {
                        let tx;
                        try {
                            tx = db.transaction(storeName, 'readwrite');
                            mutate(tx.objectStore(storeName));
                        } catch (e) { resolve(null); return; }
                        tx.oncomplete = function() { resolve(true); };
                        tx.onerror = function() { resolve(null); };
                        tx.onabort = function() { resolve(null); };
                    });
                });
            }

            function idbRead(storeName, key) {
                return initDB().then(function(db) {
                    if (!db) return null;
                    return new Promise(function(resolve) {
                        let tx;
                        try { tx = db.transaction(storeName, 'readonly'); } catch (e) { resolve(null); return; }
                        const req = tx.objectStore(storeName).get(key);
                        req.onsuccess = function() { resolve(req.result); };
                        req.onerror = function() { resolve(null); };
                    });
                });
            }

            function idbReadAll(storeName) {
                return initDB().then(function(db) {
                    if (!db) return [];
                    return new Promise(function(resolve) {
                        let tx;
                        try { tx = db.transaction(storeName, 'readonly'); } catch (e) { resolve([]); return; }
                        const req = tx.objectStore(storeName).getAll();
                        req.onsuccess = function() { resolve(Array.isArray(req.result) ? req.result : []); };
                        req.onerror = function() { resolve([]); };
                    });
                });
            }

            // True once this page load has written the open thread. It tells
            // ensureMigrated that the legacy record belongs to the live
            // conversation rather than to pre-upgrade data.
            let legacyThreadWritten = false;

            // The open thread, kept for backwards compatibility with data already
            // on disk and used to restore the main view on load.
            function saveHistory(messages) {
                legacyThreadWritten = true;
                return idbWrite(IDB_STORE, function(store) { store.put(messages || [], IDB_KEY); });
            }

            function clearHistory() {
                chatHistory = [];
                return idbWrite(IDB_STORE, function(store) { store.delete(IDB_KEY); });
            }

            function loadHistory() {
                return idbRead(IDB_STORE, IDB_KEY).then(function(result) {
                    return Array.isArray(result) ? result : [];
                });
            }

            // ===== MULTI-SESSION STORE =====
            // One record per conversation: { id, title, model, createdAt,
            // updatedAt, messages }. Many chats coexist instead of one thread
            // being overwritten every turn.
            function loadSessions() {
                return idbReadAll(IDB_SESSIONS).then(function (all) {
                    return filterSessionsByOwner(all);
                });
            }

            // ===== OWNER SCOPING =====
            // One IndexedDB holds both guest chats and account chats. Without
            // an owner on the record they are indistinguishable, so signing in
            // simply unions the guest's history into the account sidebar and
            // signing out shows the account's history back as a guest.
            // Scoping by owner isolates the two views while keeping both sets
            // on disk, so switching accounts never destroys anyone's chats.
            function activeOwner() {
                return typeof ownerKey === 'function' ? ownerKey() : 'guest';
            }

            function filterSessionsByOwner(all) {
                const owner = activeOwner();
                return (all || []).filter(function (s) {
                    // A record with no owner predates this scoping. Treat it as
                    // guest data rather than silently discarding it.
                    return (s && s.owner ? s.owner : 'guest') === owner;
                });
            }

            // Every session write is chained here. persistHistory() fires saves
            // without awaiting them (it runs on every keystroke-driven turn), so
            // a reader that starts mid-turn can otherwise observe the store
            // before the write commits and wrongly conclude it is empty.
            let sessionWriteChain = Promise.resolve();

            function saveSession(session) {
                if (!session || !session.id) return Promise.resolve(false);
                // Stamped on write so loadSessions() can scope by owner.
                // The in-memory copy is left untouched: session.id is the id
                // used everywhere else and must not gain a prefix.
                const record = Object.assign({}, session, { owner: activeOwner() });
                sessionWriteChain = sessionWriteChain.then(function() {
                    return idbWrite(IDB_SESSIONS, function(store) { store.put(record); });
                }, function() {
                    return idbWrite(IDB_SESSIONS, function(store) { store.put(record); });
                });
                return sessionWriteChain;
            }

            /** Resolves once every queued session write has settled. */
            function sessionWritesSettled() {
                return sessionWriteChain;
            }

            function deleteSession(id) {
                if (!id) return Promise.resolve(false);
                sessionWriteChain = sessionWriteChain.then(function() {
                    return idbWrite(IDB_SESSIONS, function(store) { store.delete(id); });
                }, function() {
                    return idbWrite(IDB_SESSIONS, function(store) { store.delete(id); });
                });
                return sessionWriteChain;
            }

            function clearSessions() {
                return idbWrite(IDB_SESSIONS, function(store) { store.clear(); });
            }

            // Menghapus hanya sesi milik guest (owner === 'guest') dari IndexedDB.
            // Sesi akun (owner === 'user:<id>') tetap dipertahankan sehingga signing
            // in kembali akan menampilkan riwayat akun.
            function clearGuestSessions() {
                return idbReadAll(IDB_SESSIONS).then(function(all) {
                    (all || []).forEach(function(s) {
                        if (s && s.owner === 'guest') {
                            deleteSession(s.id);
                        }
                    });
                });
            }

            // One-time: adopt a thread created before the session store existed, so
            // upgrading users don't lose their single local conversation.
            async function ensureMigrated() {
                if (migrated) return;
                migrated = true;
                try {
                    // Drain the write queue first: a first message may have just
                    // created a session whose write has not committed yet, and
                    // migrating on top of it would duplicate the conversation.
                    await sessionWritesSettled();
                    const existing = await loadSessions();
                    // `sessions` is the live list and is updated synchronously by
                    // upsertActiveSession, so this also catches a first message
                    // that raced ahead while we awaited IndexedDB.
                    if (existing.length || sessions.length) return;
                    // The legacy thread is the one the open conversation writes to
                    // on every turn. If it has already been written this page load,
                    // it belongs to the live turn, which will create its own
                    // session; adopting it here too would duplicate that chat.
                    if (legacyThreadWritten) return;
                    const legacy = await loadHistory();
                    if (!legacy.length) return;
                    const now = new Date().toISOString();
                    const session = {
                        id: newUuid(),
                        title: deriveTitle(legacy),
                        model: currentModelKey,
                        createdAt: (legacy[0] && legacy[0].createdAt) || now,
                        updatedAt: (legacy[legacy.length - 1] && legacy[legacy.length - 1].createdAt) || now,
                        messages: legacy.slice()
                    };
                    await saveSession(session);
                } catch (e) {}
            }

            // Reflects the live thread (in DOM order) into memory + IndexedDB, and
            // rolls it into the active session so the sidebar stays in sync.
            // Regenerate and edit thus persist without special-casing.
            function persistHistory() {
                const nodes = messagesWrapper.querySelectorAll('.message');
                const out = [];
                for (let i = 0; i < nodes.length; i++) {
                    const el = nodes[i];
                    if (el.getAttribute('data-transient') === 'true') continue;
                    const text = typeof el.__sourceText === 'string' ? el.__sourceText : '';
                    const image = typeof el.__image === 'string' ? el.__image : '';
                    if (!text && !image) continue;
                    if (!el.__clientId) el.__clientId = newUuid();
                    if (!el.__createdAt) el.__createdAt = new Date().toISOString();
                    const record = {
                        id: el.__clientId,
                        role: el.classList.contains('user') ? 'user' : 'assistant',
                        text: text,
                        createdAt: el.__createdAt
                    };
                    if (image) record.image = image;
                    out.push(record);
                }
                chatHistory = out;
                saveHistory(chatHistory);
                upsertActiveSession(out);
                // Mirror to the cloud when signed in (debounced, never blocking).
                if (window.ChatBotSync) window.ChatBotSync.scheduleSync();
            }

            // Writes the live thread into its session record, creating it on the
            // first turn. No-op until a conversation id exists, so an empty new
            // chat never leaves a stray sidebar entry.
            function upsertActiveSession(messages) {
                if (!activeConversationId) return;
                const idx = findSessionIndex(activeConversationId);
                const prev = idx >= 0 ? sessions[idx] : null;
                const now = new Date().toISOString();
                // Keep a stored title (a user rename or a server-provided one) and
                // only derive one for a brand-new / still-placeholder session.
                const prevTitle = prev && prev.title;
                const title = (prevTitle && prevTitle !== 'Untitled')
                    ? prevTitle
                    : (deriveTitle(messages) || 'Untitled');
                const session = {
                    id: activeConversationId,
                    title: title,
                    model: currentModelKey,
                    createdAt: (prev && prev.createdAt) || (messages[0] && messages[0].createdAt) || now,
                    updatedAt: now,
                    messages: messages.slice()
                };
                if (idx >= 0) sessions[idx] = session; else sessions.push(session);
                syncConversationList();
                saveSession(session);
                renderHistory();
            }

            // Rebuilds the chat from IndexedDB on first load. No API call here.
            let restoreToken = 0;
            async function restoreLocalHistory() {
                if (messagesWrapper.children.length > 0) return;
                const token = ++restoreToken;
                const saved = await loadHistory();
                if (!saved.length) return;
                // Reading IndexedDB is async, and the user can send a message
                // while it is in flight. Restoring then would adopt a fresh id
                // over the live conversation and fork a duplicate session, so
                // the restore is abandoned instead.
                if (token !== restoreToken || chatStarted || activeConversationId) return;
                chatHistory = saved.slice();

                // Re-adopt the conversation this thread belongs to, so the next
                // turn appends to it instead of forking a new session.
                let id = storedActiveConversationId();
                if (!id || findSessionIndex(id) < 0) id = latestSessionId();
                if (!id) id = newUuid();
                setActiveConversationId(id);

                saved.forEach(function(m) {
                    const bubble = addMessage(m.role === 'user' ? 'user' : 'assistant', m.text || '', { image: m.image });
                    if (bubble && bubble.element) {
                        if (m.id) bubble.element.__clientId = m.id;
                        if (m.createdAt) bubble.element.__createdAt = m.createdAt;
                    }
                });
                chatStarted = true;
                welcomeScreen.style.display = 'none';
                messagesWrapper.classList.add('visible');
                for (let k = saved.length - 1; k >= 0; k--) {
                    if (saved[k].role === 'user') {
                        lastTurn = { raw: saved[k].text || '', files: [] };
                        break;
                    }
                }
                // Keep this thread's session record present and current.
                upsertActiveSession(saved);
                renderHistory();
                isPinnedToBottom = true;
                scrollToBottom(true);
                updateScrollFab();
            }

            // ===== CLOUD SYNC (Supabase) - additive, optional =====
            // IndexedDB stays the single source of truth for the UI. When the user
            // is signed in, the local thread is mirrored to Supabase in the
            // background and can be pulled back onto a fresh device. Every call is
            // guarded, so an unconfigured / offline Supabase never breaks the app.
            //
            // Setup: paste your project URL + anon key below (or inject
            // window.CHATBOT_SUPABASE_URL / window.CHATBOT_SUPABASE_ANON_KEY),
            // then run supabase/schema.sql in the Supabase SQL editor.
            // Supabase connection details. These used to be hardcoded placeholders
// ("YOUR-PROJECT-REF"), which meant cloud sync silently never started on any
// deployment: cloudConfigured() rejected the placeholder and every sync call
// returned early. They are now read from /api/health, which already reports
// whether Supabase is configured, so there is no second place to keep in sync
// and no secret to bake into the HTML.
let SUPA_URL = '';
let SUPA_KEY = '';
let SUPA_SDK_LOADED = false;
const CLOUD_SUPABASE_SDK = '/vendor/supabase/2.117.3/supabase.min.js';

            // Loads a script once and resolves when it is ready. Needed for the
            // Supabase browser SDK, which is fetched on demand rather than
            // blocking first paint for a feature most visitors never use.
            function loadScript(src) {
                return new Promise(function (resolve, reject) {
                    const existing = document.querySelector('script[data-src="' + src + '"]');
                    if (existing) {
                        if (existing.dataset.loaded === 'true') { resolve(); return; }
                        existing.addEventListener('load', function () { resolve(); });
                        existing.addEventListener('error', function () { reject(new Error('load failed')); });
                        return;
                    }
                    const el = document.createElement('script');
                    el.src = src;
                    el.async = true;
                    el.crossOrigin = 'anonymous';
                    el.dataset.src = src;
                    el.addEventListener('load', function () { el.dataset.loaded = 'true'; resolve(); });
                    el.addEventListener('error', function () { reject(new Error('load failed')); });
                    document.head.appendChild(el);
                });
            }

const CLOUD_SESSION_LS_KEY = 'chatbotai_cloud_session_id';

            let supaClient = null;
            let supaUser = null;
            let supaReady = false;
            let syncTimer = null;

            function newUuid() {
                try {
                    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
                        return window.crypto.randomUUID();
                    }
                } catch (e) {}
                return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
                    const r = (Math.random() * 16) | 0;
                    const v = c === 'x' ? r : ((r & 0x3) | 0x8);
                    return v.toString(16);
                });
            }

            function cloudConfigured() {
                return typeof SUPA_URL === 'string'
                    && SUPA_URL.indexOf('http') === 0
                    && SUPA_URL.indexOf('YOUR-PROJECT') === -1
                    && typeof SUPA_KEY === 'string'
                    && SUPA_KEY.length > 20
                    && SUPA_KEY.indexOf('YOUR-PUBLIC') === -1;
            }

            function initSupabase() {
                if (supaClient) return supaClient;
                if (!cloudConfigured()) return null;
                // The SDK is loaded from a CDN on demand. Without this the
                // client was always null, so signing in did nothing.
                if (!window.supabase && !SUPA_SDK_LOADED) {
                    SUPA_SDK_LOADED = true;
                    loadScript(CLOUD_SUPABASE_SDK).then(function () {
                        initCloudSync();
                    }).catch(function () {
                        setCloudStatus('Cloud unavailable');
                    });
                    return null;
                }
                const lib = window.supabase;
                if (!lib || typeof lib.createClient !== 'function') return null;
                try {
                    supaClient = lib.createClient(SUPA_URL, SUPA_KEY, {
                        auth: {
                            persistSession: true,
                            autoRefreshToken: true,
                            detectSessionInUrl: true
                        }
                    });
                } catch (e) {
                    supaClient = null;
                }
                return supaClient;
            }

            function peekCloudSessionId() {
                try { return localStorage.getItem(CLOUD_SESSION_LS_KEY); } catch (e) { return null; }
            }

            function getCloudSessionId() {
                let id = peekCloudSessionId();
                if (!id) {
                    id = newUuid();
                    try { localStorage.setItem(CLOUD_SESSION_LS_KEY, id); } catch (e) {}
                }
                return id;
            }

            function resetCloudSession() {
                const id = newUuid();
                try { localStorage.setItem(CLOUD_SESSION_LS_KEY, id); } catch (e) {}
                return id;
            }

            function deriveTitle(messages) {
                for (let i = 0; i < messages.length; i++) {
                    if (messages[i].role === 'user' && messages[i].text) {
                        const t = String(messages[i].text).replace(/\s+/g, ' ').trim();
                        return t.length > 60 ? t.slice(0, 60) + '...' : t;
                    }
                }
                return 'Untitled';
            }

            function buildSessionData(messages) {
                const base = Date.now();
                return {
                    id: getCloudSessionId(),
                    title: deriveTitle(messages),
                    messages: messages.map(function(m, i) {
                        const record = {
                            id: m.id || newUuid(),
                            role: (m.role === 'user') ? 'user' : 'assistant',
                            content: m.text || '',
                            rawContent: (typeof m.raw === 'string') ? m.raw : null,
                            createdAt: m.createdAt || new Date(base + i).toISOString()
                        };
                        // Generated images travel as a data URL alongside the
                        // text. Dropping them here meant a signed-in user's
                        // pictures were silently absent after a reload on
                        // another device, while their text was not.
                        if (m.image) record.image = m.image;
                        return record;
                    })
                };
            }

            // Pushes a local thread to Supabase. Idempotent (upsert by UUID), so it
            // is safe to call repeatedly. Never throws into the caller.
            async function syncToCloud(sessionData) {
                const client = initSupabase();
                if (!client || !supaUser || !sessionData) return false;
                const messages = sessionData.messages || [];
                if (!messages.length) return false;
                try {
                    const sessionRes = await client.from('chat_sessions').upsert({
                        id: sessionData.id,
                        user_id: supaUser.id,
                        title: sessionData.title || 'Untitled',
                        updated_at: new Date().toISOString()
                    }, { onConflict: 'id' });
                    if (sessionRes && sessionRes.error) throw sessionRes.error;

                    const rows = messages.map(function(m) {
                        // Message records carry `text`; the cloud column is
                        // `content`. Reading `m.content` silently wrote
                        // undefined and shipped every message as empty.
                        const body = typeof m.text === 'string' ? m.text
                            : (typeof m.content === 'string' ? m.content : '');
                        return {
                            id: m.id,
                            session_id: sessionData.id,
                            role: m.role,
                            content: body,
                            raw_content: typeof m.raw === 'string' ? m.raw : m.rawContent,
                            created_at: m.createdAt || new Date().toISOString()
                        };
                    });
                    const msgRes = await client.from('chat_messages').upsert(rows, { onConflict: 'id' });
                    if (msgRes && msgRes.error) throw msgRes.error;

                    setCloudStatus('Synced Â· ' + messages.length + ' message' + (messages.length === 1 ? '' : 's'));
                    return true;
                } catch (e) {
                    setCloudStatus('Sync failed - will retry');
                    return false;
                }
            }

            // Pushes every locally stored conversation, not just the open one.
            // The previous version synced `chatHistory`, which is only the
            // active thread, so any conversation the user had switched away
            // from was never uploaded. Clearing the browser cache then lost
            // them permanently even though the account was signed in.
            async function syncAllSessionsToCloud() {
                if (!supaUser) return false;

                const list = (typeof sessions !== 'undefined' && Array.isArray(sessions) && sessions.length)
                    ? sessions.slice()
                    : [{ id: null, messages: (typeof chatHistory !== 'undefined' ? chatHistory.slice() : []) }];

                let ok = false;
                let pushed = 0;
                for (let i = 0; i < list.length; i++) {
                    const s = list[i];
                    // Owner scoping: never upload the guest's conversations into
                    // the account, and never upload another account's.
                    if (s && s.owner && s.owner !== activeOwner()) continue;
                    const data = s && s.id ? s : buildSessionData((s && s.messages) || []);
                    if (!(data && data.messages && data.messages.length)) continue;
                    if (await syncToCloud(data)) { ok = true; pushed++; }
                }

                if (ok) {
                    try { localStorage.setItem(CLOUD_SESSION_LS_KEY, String(Date.now())); } catch (e) {}
                    setCloudStatus('Synced ' + pushed + ' chat' + (pushed === 1 ? '' : 's'));
                }
                return ok;
            }

            function scheduleSync() {
                if (!supaUser) return;
                if (syncTimer) clearTimeout(syncTimer);
                syncTimer = setTimeout(function() {
                    syncTimer = null;
                    syncAllSessionsToCloud();
                }, 1200);
            }


            // Pulls the most recent session for the signed-in user and mirrors it
            // into IndexedDB (same key/shape the UI already reads).
async function fetchFromCloud() {
                const client = initSupabase();
                if (!client || !supaUser) return false;
                try {
                    // Every conversation, not just the newest: the previous
                    // limit(1) meant a signed-in user on a new device could
                    // only ever restore a single thread and the rest looked
                    // permanently lost.
                    const sRes = await client.from('chat_sessions')
                        .select('*')
                        .order('updated_at', { ascending: false });
                    if (sRes && sRes.error) throw sRes.error;

                    const all = (sRes && sRes.data) || [];
                    if (!all.length) { setCloudStatus('No cloud chats yet'); return false; }

                    let restored = 0;
                    let added = 0;

                    for (let i = 0; i < all.length; i++) {
                        const s = all[i];
                        if (!s || !s.id) continue;

                        const mRes = await client.from('chat_messages')
                            .select('*')
                            .eq('session_id', s.id)
                            .order('created_at', { ascending: true });
                        if (mRes && mRes.error) throw mRes.error;

                        const rows = (mRes && mRes.data) || [];
                        if (!rows.length) continue;

                        const messages = rows.map(function(r) {
                            return {
                                id: r.id,
                                role: r.role === 'user' ? 'user' : 'assistant',
                                text: r.content || '',
                                raw: r.raw_content || undefined,
                                createdAt: r.created_at
                            };
                        });

                        restored += messages.length;

                        // Written through the real session store so the sidebar,
                        // owner scoping and persistence all behave normally.
                        const existing = typeof findSessionIndex === 'function'
                            ? findSessionIndex(s.id)
                            : -1;
                        const session = {
                            id: s.id,
                            title: s.title || 'Untitled',
                            model: s.model || null,
                            owner: activeOwner(),
                            createdAt: s.created_at || s.updated_at || new Date().toISOString(),
                            updatedAt: s.updated_at || s.created_at || new Date().toISOString(),
                            messages: messages
                        };

                        if (existing >= 0) {
                            if (typeof sessions !== 'undefined' && sessions[existing]) {
                                sessions[existing] = session;
                            }
                            await saveSession(session);
                        } else {
                            if (typeof sessions !== 'undefined' && Array.isArray(sessions)) sessions.push(session);
                            await saveSession(session);
                            added++;
                        }
                    }

                    if (typeof refreshConversations === 'function') await refreshConversations();

                    try { localStorage.setItem(CLOUD_SESSION_LS_KEY, all[0].id); } catch (e) {}
                    setCloudStatus('Restored ' + added + ' chat' + (added === 1 ? '' : 's')
                        + ' from the cloud');
return restored > 0;
                } catch (e) {
                    setCloudStatus('Cloud restore failed');
                    return false;
                }
            }

            function setCloudStatus(text) {
                const el = document.getElementById('cloudSyncStatus');
                if (el && typeof text === 'string') el.textContent = text;
            }

            function updateCloudUI() {
                const login = document.getElementById('btnGoogleLogin');
                const now = document.getElementById('btnCloudSyncNow');
                const logout = document.getElementById('btnGoogleLogout');
                const signedIn = !!supaUser;
                if (login) login.hidden = signedIn;
                if (now) now.hidden = !signedIn;
                if (logout) logout.hidden = !signedIn;
                if (signedIn) {
                    setCloudStatus('Signed in as ' + (supaUser.email || supaUser.id));
                } else {
                    setCloudStatus('Not connected - chats stay on this device.');
                }
            }

            function loginWithGoogle() {
                const client = initSupabase();
                if (!client) { setCloudStatus('Cloud not configured yet.'); return; }
                try {
                    const redirectTo = window.location.origin + window.location.pathname;
                    client.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: redirectTo } });
                } catch (e) {}
            }

            function logoutCloud() {
                const client = initSupabase();
                if (!client) return;
                try { client.auth.signOut(); } catch (e) {}
            }

            async function handleSignedIn() {
                // Always pull. The previous guard only fetched when the local
                // store was empty, so signing in on a device that already held
                // one guest chat never merged the account's history in - the
                // sidebar kept showing only local threads and the cloud chats
                // stayed invisible until every local chat was deleted.
                await fetchFromCloud();

                // Push whatever exists locally but was never uploaded, so a
                // first sign-in on a new account does not lose this device's
                // history. Idempotent, and safe to run on every sign-in.
                if (!peekCloudSessionId()) scheduleSync();
            }

            function initCloudSync() {
                if (supaReady) return;
                supaReady = true;

                const login = document.getElementById('btnGoogleLogin');
                const now = document.getElementById('btnCloudSyncNow');
                const logout = document.getElementById('btnGoogleLogout');
                if (login) login.addEventListener('click', loginWithGoogle);
                if (logout) logout.addEventListener('click', logoutCloud);
                if (now) now.addEventListener('click', async function() {
                    // "Sync now" must cover every stored conversation, not the
                    // one currently open.
                    const ok = await syncAllSessionsToCloud();
                    if (!ok) await fetchFromCloud();
                });

                const client = initSupabase();
                updateCloudUI();
                if (!client) return;

                client.auth.getSession().then(function(res) {
                    const session = res && res.data ? res.data.session : null;
                    supaUser = session && session.user ? session.user : null;
                    updateCloudUI();
                    if (supaUser) handleSignedIn();
                }).catch(function() {});

                client.auth.onAuthStateChange(function(event, session) {
                    supaUser = session && session.user ? session.user : null;
                    updateCloudUI();
                    // Deferred: awaiting inside this callback can deadlock the auth lock.
                    setTimeout(function() {
                        if (event === 'SIGNED_IN') handleSignedIn();
                        // Signing out must empty the view: the sidebar is a
                        // projection of the session store, and those records
                        // belong to the account that just left. Nothing is
                        // deleted here, so signing back in restores them.
                        else if (event === 'SIGNED_OUT') {
                            supaClient = null;
                            supaReady = false;
                            resetChatView();
                            sessions = [];
                            if (typeof conversations !== 'undefined') conversations = [];
                            refreshConversations();
                        }
                    }, 0);
                });
            }

            // Public bridge (also used by the test harness).
            window.ChatBotSync = {
                init: initCloudSync,
                scheduleSync: scheduleSync,
                syncToCloud: syncToCloud,
                fetchFromCloud: fetchFromCloud,
                buildSessionData: buildSessionData,
                onNewChat: resetCloudSession,
                isSignedIn: function() { return !!supaUser; },
                configured: cloudConfigured
            };

            initCloudSync();

            async function deleteConversation(id) {
                if (!id) return;
                const wasActive = activeConversationId === id;
                // Remove locally first: this is what makes delete instant and
                // reliable with no account backend.
                await deleteSession(id);
                sessions = sessions.filter(function(s) { return s && s.id !== id; });
                syncConversationList();
                if (wasActive) {
                    startNewChat();
                } else {
                    renderHistory();
                }
                // Best-effort server mirror (ignored when there is no backend).
                try {
                    await fetch(API_BASE + '/conversations/' + encodeURIComponent(id), {
                        method: 'DELETE',
                        credentials: 'same-origin'
                    });
                } catch (e) {}
            }

            function startRename(item, id) {
                let convo = null;
                for (let i = 0; i < conversations.length; i++) {
                    if (conversations[i].id === id) convo = conversations[i];
                }
                const textSpan = item.querySelector('.history-item-text');
                if (!convo || !textSpan || item.querySelector('.history-rename-input')) return;
                const input = document.createElement('input');
                input.type = 'text';
                input.className = 'history-rename-input';
                input.value = convo.title || '';
                input.setAttribute('aria-label', 'Rename conversation');
                let done = false;
                async function commit(save) {
                    if (done) return;
                    done = true;
                    const title = input.value.trim();
                    if (save && title && title !== convo.title) {
                        // Local-first: rename in the session store, then mirror.
                        const idx = findSessionIndex(id);
                        if (idx >= 0) {
                            sessions[idx].title = title;
                            sessions[idx].updatedAt = new Date().toISOString();
                            await saveSession(sessions[idx]);
                            syncConversationList();
                        }
                        try {
                            await fetch(API_BASE + '/conversations/' + encodeURIComponent(id), {
                                method: 'PATCH',
                                headers: { 'Content-Type': 'application/json' },
                                credentials: 'same-origin',
                                body: JSON.stringify({ title: title })
                            });
                        } catch (e) {}
                    }
                    renderHistory();
                }
                input.addEventListener('click', function(ev) { ev.stopPropagation(); });
                input.addEventListener('keydown', function(ev) {
                    ev.stopPropagation();
                    if (ev.key === 'Enter') commit(true);
                    else if (ev.key === 'Escape') commit(false);
                });
                input.addEventListener('blur', function() { commit(true); });
                textSpan.textContent = '';
                textSpan.appendChild(input);
                input.focus();
                input.select();
            }

            // ===== API KEY REQUIRED POPUP =====
            const keyAlertOverlay = document.getElementById('keyAlertOverlay');
            const keyAlertDesc = document.getElementById('keyAlertDesc');
            const btnKeyAlertSettings = document.getElementById('btnKeyAlertSettings');
            const btnKeyAlertClose = document.getElementById('btnKeyAlertClose');

            function closeKeyAlert() {
                if (keyAlertOverlay) keyAlertOverlay.hidden = true;
            }

            /**
             * Names the model the way the picker does.
             *
             * The server reports a missing key against the label it was sent
             * ("GPT-4o"), and the key panel calls it by its internal key, so
             * this accepts either.
             */
            function showKeyAlert(model) {
                const label = modelLabelFor(model);
                if (keyAlertDesc) {
                    keyAlertDesc.textContent = label + ' needs an API key before it can be used. Add it in Settings - API Key, then try again.';
                }
                if (keyAlertOverlay) keyAlertOverlay.hidden = false;
            }

            if (btnKeyAlertClose) {
                btnKeyAlertClose.addEventListener('click', closeKeyAlert);
            }
            if (keyAlertOverlay) {
                keyAlertOverlay.addEventListener('click', function(e) {
                    if (e.target === keyAlertOverlay) closeKeyAlert();
                });
            }
            if (btnKeyAlertSettings) {
                btnKeyAlertSettings.addEventListener('click', function() {
                    closeKeyAlert();
                    if (window.ChatBotSettings && typeof window.ChatBotSettings.openPanel === 'function') {
                        window.ChatBotSettings.openPanel('api-key');
                    }
                });
            }
            document.addEventListener('keydown', function(e) {
                if (e.key === 'Escape' && keyAlertOverlay && !keyAlertOverlay.hidden) {
                    closeKeyAlert();
                }
            });

            // ===== SEND MESSAGE =====
            // Runs one assistant turn: paints the streaming bubble, honours Stop
            // and reports errors. Shared by send, regenerate and message edit.
            async function runAssistant(raw, filesSnapshot, ragText, mmAttachment, intent) {
                // The assistant bubble is created on the first delta, so a turn
                // that never produces one leaves no empty shell behind.
                let bubble = null;
                function ensureBubble() {
                    if (!bubble) bubble = addMessage('assistant', '');
                    return bubble;
                }

                sending = true;
                activeAbort = new AbortController();
                const signal = activeAbort.signal;
                updateSendState();
                setComposerBusy(true);
                typingIndicator.classList.add('visible');
                isPinnedToBottom = true;
                scrollToBottom(true);

                const typer = createTypewriter(function(partial) {
                    ensureBubble().setText(partial + '\u258d');
                });

                try {
                    const turn = await callAssistant(currentModelKey, raw, filesSnapshot, function(chunk) {
                        typingIndicator.classList.remove('visible');
                        typer.push(chunk);
                        scrollToBottom();
                    }, signal, ragText, mmAttachment);
                    typer.finish();
                    // Adopt the server's id when it created the thread; with a
                    // stateless backend (no DB) mint a local id instead, so the
                    // turn lands in a session and shows up in the sidebar.
                    setActiveConversationId(turn.conversationId || activeConversationId || newUuid());
                    // With the tree engine the bubble gains a `< 1/N >` switcher
                    // once its siblings are known.
                    if (bubble && turn.messageId) {
                        bubble.element.dataset.messageId = turn.messageId;
                    }
                    if (window.ChatBotChats && bubble && turn.messageId) {
                        window.ChatBotChats.decorate(bubble.element, turn);
                    }
                    // Grounded answers carry the sources they actually used.
                    if (window.ChatBotKnowledge && bubble && turn.citations) {
                        window.ChatBotKnowledge.renderCitations(bubble.element, turn.citations);
                    }
                    // "Used memory" badge with clickable details, plus a review
                    // link when this turn produced pending candidates.
                    if (bubble && typeof bubble.setMemories === 'function') {
                        bubble.setMemories(turn.memoriesUsed, turn.memoryCandidates);
                    }
                } catch (error) {
                    typer.finish();
                    if (error && error.name === 'AbortError') {
                        // Keep whatever streamed before the user hit Stop.
                        if (bubble) bubble.setText(bubble.getText() + '\n\n- stopped by you.');
                    } else if (error && error.code === 'missing_api_key') {
                        // The server refused before writing anything, so point
                        // at the setting that fixes it and keep the alert as the
                        // only feedback.
                        showKeyAlert(error.model);
                    } else {
                        // A busy free tier also rate limits: the toast carries the
                        // countdown while the card keeps a one-click retry, since
                        // a toast alone would leave nothing behind in the thread.
                        reportTurnError(error);
                        renderTurnFailure(ensureBubble(), error, function () {
                            const failed = bubble ? bubble.element : null;
                            if (failed) failed.remove();
                            runAssistant(raw, filesSnapshot, ragText, mmAttachment, intent);
                        });
                    }
                } finally {
                    typingIndicator.classList.remove('visible');
                    sending = false;
                    activeAbort = null;
                    setComposerBusy(false);
                    updateSendState();
                    // Persist the finished turn locally (survives refresh/offline).
                    persistHistory();
                    // Auto-focus: cursor is ready for the next prompt the moment
                    // the reply finishes (or is stopped) - no manual click needed.
                    chatInput.focus();
                }

                // Titles and ordering belong to the server, so re-read them.
                await refreshConversations();
                scrollToBottom(true);
            }

            // Re-runs the most recent user turn without adding a new user bubble.
            async function regenerate() {
                if (sending) return;
                if (lastTurn.image && lastTurn.raw) {
                    await generateImageTurn(lastTurn.raw);
                    return;
                }
                if (!lastTurn.raw && !(lastTurn.files && lastTurn.files.length)) return;
                // A selected catalog model is served with a server-side key, so
                // the browser-local key check does not apply to it.
                const catalogTurn = !!(window.ChatBotChats && window.ChatBotChats.canStream());
                // The Image model resolves its own credential server-side (a
                // stored key, the deployment's key, or the offline renderer), so a
                // missing browser key is not a reason to block the turn.
                if (!catalogTurn && currentModelKey !== 'image' && !modelHasKey(currentModelKey)) {
                    showKeyAlert(currentModelKey);
                    return;
                }
                if (!chatStarted) {
                    chatStarted = true;
                    welcomeScreen.style.display = 'none';
                    messagesWrapper.classList.add('visible');
                }
                // Regenerate keeps its dedicated server endpoint: it adds a
                // sibling answer instead of a second user message.
                await runAssistant(lastTurn.raw, lastTurn.files, lastTurn.rag, undefined, 'regenerate');
            }

            async function sendMessage(text) {
                if (sending) return;
                const raw = (text || '').trim();
                const hasFiles = attachedFiles.length > 0 || !!ragDoc || mmAttachments.length > 0;
                if (!raw && !hasFiles) return;

                // Fast path: the key panel already knows this model has no key,
                // so don't spend a round trip proving it. The server re-checks
                // and is the real enforcement.
                // A selected catalog model is served with a server-side key, so
                // the browser-local key check does not apply to it.
                const catalogTurn = !!(window.ChatBotChats && window.ChatBotChats.canStream());
                // The Image model resolves its own credential server-side (a
                // stored key, the deployment's key, or the offline renderer), so a
                // missing browser key is not a reason to block the turn.
                if (!catalogTurn && currentModelKey !== 'image' && !modelHasKey(currentModelKey)) {
                    showKeyAlert(currentModelKey);
                    return;
                }

                if (!chatStarted) {
                    chatStarted = true;
                    welcomeScreen.style.display = 'none';
                    messagesWrapper.classList.add('visible');
                }

                // An image turn skips the streaming chat path entirely.
                const imagePrompt = imagePromptFrom(raw);
                if (imagePrompt !== null) {
                    // Generating a picture has nothing to do with attached
                    // files, so they are dropped rather than silently sent.
                    attachedFiles.length = 0;
                    clearRagDoc();
                    clearMmAttachments();
                    const preview = document.getElementById('filePreviewArea');
                    if (preview) {
                        preview.innerHTML = '';
                        preview.hidden = true;
                    }
                    chatInput.value = '';
                    chatInput.style.height = 'auto';
                    if (imagePrompt !== '') await generateImageTurn(imagePrompt);
                    return;
                }

                // Deep research is a run of its own, not a chat turn: it searches,
                // reads pages and writes a cited report into the research panel.
                const webSearch = window.ChatBotWebSearch;
                if (webSearch && typeof webSearch.wantsResearch === 'function' && webSearch.wantsResearch()) {
                    chatInput.value = '';
                    chatInput.style.height = 'auto';
                    attachedFiles.length = 0;
                    clearRagDoc();
                    clearMmAttachments();
                    await webSearch.research(raw);
                    return;
                }

                // The backend accepts no file bytes, so the turn carries the
                // attachment names and nothing else.
                const filesSnapshot = attachedFiles.map(function(f) {
                    return { name: f.name, type: f.type };
                });
                // Multimodal entries ride along as real bytes; the legacy
                // name-only files stay names-only so old turns are unchanged.
                const mmSnapshot = mmPayload();
                const mmNameSnapshot = mmNames();
                const allNames = filesSnapshot.map(function(f) { return f.name; }).concat(mmNameSnapshot);
                const displayText = buildUserText(raw, allNames);
                // The RAG context is consumed by this one turn: snapshot the text
                // (so regenerate can reuse it) and clear the indicator right away.
                const ragSnapshot = ragDoc ? ragDoc.text : '';
                attachedFiles.length = 0;
                clearRagDoc();
                clearMmAttachments();
                const filePreviewArea = document.getElementById('filePreviewArea');
                if (filePreviewArea) {
                    filePreviewArea.innerHTML = '';
                    filePreviewArea.hidden = true;
                }

                addMessage('user', displayText);
                persistHistory();
                chatInput.value = '';
                chatInput.style.height = 'auto';
                lastTurn = { raw: raw, files: filesSnapshot, rag: ragSnapshot };

                // A chosen vision mode sends the attached images to the analysis
                // endpoint, which keeps that mode's instruction and any region
                // citations. The default mode stays an ordinary chat turn.
                const visionImages = (mmSnapshot && Array.isArray(mmSnapshot.images))
                    ? mmSnapshot.images.map(function (entry) { return entry.data; }).filter(Boolean)
                    : [];
                const imagesApi = window.ChatBotImages;
                if (visionImages.length > 0 && imagesApi &&
                        typeof imagesApi.visionMode === 'function' && imagesApi.visionMode() !== 'general') {
                    await runVisionAnalysis(raw, visionImages, imagesApi);
                    return;
                }

                await runAssistant(raw, filesSnapshot, ragSnapshot, mmSnapshot);
            }

            // An image turn is requested either by selecting the Image model or
            // by typing "/image <prompt>". Returns the prompt, or null when this
            // is a normal chat turn.
            function imagePromptFrom(raw) {
                const match = /^\/image\b\s*([\s\S]*)$/i.exec(raw);
                if (match) return (match[1] || '').trim();
                if (currentModelKey === 'image') return raw.trim();
                return null;
            }

            // Generates one image and paints it into an assistant bubble. Unlike
            // chat this is not streamed: POST /api/image answers with JSON.
            async function generateImageTurn(prompt) {
                // The image module owns the modern path: inline card, settings,
                // variations and the studio. Without it (a blocked script), the
                // legacy one-shot request below still works.
                const imagesApi = window.ChatBotImages;
                if (imagesApi && typeof imagesApi.generate === 'function') {
                    await imageCardTurn(prompt, imagesApi);
                    return;
                }
                const backend = imageBackend();
                if (!backend) {
                    showKeyAlert('image');
                    return;
                }
                // The prompt is a real user turn, so the conversation exists even
                // if generation later fails.
                setActiveConversationId(activeConversationId || newUuid());

                if (!chatStarted) {
                    chatStarted = true;
                    welcomeScreen.style.display = 'none';
                    messagesWrapper.classList.add('visible');
                }

                addMessage('user', prompt);
                persistHistory();
                lastTurn = { raw: prompt, files: [], image: true };

                sending = true;
                activeAbort = new AbortController();
                const signal = activeAbort.signal;
                updateSendState();
                setComposerBusy(true);
                typingIndicator.classList.add('visible');
                isPinnedToBottom = true;
                scrollToBottom(true);

                const bubble = addMessage('assistant', 'Generating image...');

                try {
                    const res = await fetch(API_BASE + '/image', {
                        method: 'POST',
                        credentials: 'same-origin',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-Provider-Key': backend.key
                        },
                        body: JSON.stringify({ prompt: prompt, provider: backend.provider }),
                        signal: signal
                    });
                    if (!res.ok) throw await backendError(res);
                    const data = await res.json();
                    const url = data && data.image ? data.image.dataUrl : '';
                    if (!url) throw new Error('The image service returned no image.');
                    bubble.setImage(url, prompt);
                } catch (error) {
                    if (error && error.name === 'AbortError') {
                        bubble.setText('- stopped by you.');
                    } else if (error && error.code === 'missing_api_key') {
                        bubble.element.remove();
                        showKeyAlert(error.model || 'image');
                    } else {
                        const message = (error && error.message) ? error.message : 'request failed.';
                        bubble.setText('Sorry - ' + message);
                    }
                } finally {
                    typingIndicator.classList.remove('visible');
                    sending = false;
                    activeAbort = null;
                    setComposerBusy(false);
                    updateSendState();
                    persistHistory();
                    chatInput.focus();
                }

                await refreshConversations();
                await maybeSmartTitle();
                scrollToBottom(true);
            }

            /**
             * A chat image turn with controls, not a blind one-shot request.
             *
             * The user keeps the aspect ratio, resolution, count and style
             * controls in the bubble, sees a progress line and a real error state,
             * and can regenerate or ask for a variation without retyping the
             * prompt. The result is written to the message so a reload shows it.
             */
            async function imageCardTurn(prompt, imagesApi) {
                setActiveConversationId(activeConversationId || newUuid());

                if (!chatStarted) {
                    chatStarted = true;
                    welcomeScreen.style.display = 'none';
                    messagesWrapper.classList.add('visible');
                }

                addMessage('user', prompt);
                persistHistory();
                lastTurn = { raw: prompt, files: [], image: true };

                const bubble = addMessage('assistant', '');
                openImageCard(prompt, bubble, imagesApi);

                persistHistory();
                chatInput.focus();
                await refreshConversations();
                await maybeSmartTitle();
                scrollToBottom(true);
            }

            /** Builds the inline generator card and its request cycle. */
            function openImageCard(prompt, bubble, imagesApi) {
                const body = bubble.element.querySelector('.message-body');
                const actionsRow = bubble.element.querySelector('.message-actions');
                if (!body) return;

                const previous = body.querySelector('.im-inline');
                if (previous) previous.remove();

                const card = document.createElement('div');
                card.className = 'im-inline';
                card.setAttribute('data-image-card', 'inline');

                const controls = document.createElement('div');
                controls.className = 'im-inline-controls';

                function makeSelect(role, labelText, options, selected) {
                    const field = document.createElement('label');
                    field.className = 'im-inline-field';
                    const caption = document.createElement('span');
                    caption.className = 'im-label';
                    caption.textContent = labelText;
                    const select = document.createElement('select');
                    select.className = 'custom-select im-inline-select';
                    select.setAttribute('data-image-field', role);
                    select.setAttribute('aria-label', labelText);
                    options.forEach(function (value) {
                        const option = document.createElement('option');
                        option.value = value;
                        option.textContent = value.charAt(0).toUpperCase() + value.slice(1);
                        if (value === selected) option.selected = true;
                        select.appendChild(option);
                    });
                    field.appendChild(caption);
                    field.appendChild(select);
                    controls.appendChild(field);
                    return select;
                }

                const aspect = makeSelect('aspect', 'Ratio', ['1:1', '16:9', '9:16', '4:3', '3:4'], '1:1');
                const resolution = makeSelect('resolution', 'Size', ['standard', 'hd', 'max'], 'hd');
                const count = makeSelect('count', 'Count', ['1', '2', '3', '4'], '1');
                const style = makeSelect('style', 'Style', [
                    'none', 'photographic', 'illustration', 'digital-art', 'watercolor', 'three-d', 'anime', 'minimal', 'cinematic'
                ], 'none');

                const enhanceLabel = document.createElement('label');
                enhanceLabel.className = 'im-check im-inline-check';
                const enhance = document.createElement('input');
                enhance.type = 'checkbox';
                enhance.setAttribute('data-image-field', 'enhance');
                enhance.setAttribute('aria-label', 'Enhance the prompt before generating');
                const enhanceText = document.createElement('span');
                enhanceText.textContent = 'Enhance prompt';
                enhanceLabel.appendChild(enhance);
                enhanceLabel.appendChild(enhanceText);
                controls.appendChild(enhanceLabel);

                const runButton = document.createElement('button');
                runButton.type = 'button';
                runButton.className = 'btn primary im-inline-run';
                runButton.textContent = 'Generate';
                controls.appendChild(runButton);

                const status = document.createElement('p');
                status.className = 'im-inline-status';
                status.setAttribute('role', 'status');
                status.setAttribute('aria-live', 'polite');

                const results = document.createElement('div');
                results.className = 'im-inline-results';

                let running = false;

                async function run() {
                    if (running) return;
                    running = true;
                    runButton.disabled = true;
                    status.textContent = 'Generating…';
                    results.textContent = '';

                    try {
                        const payload = await imagesApi.generate(prompt, {
                            aspectRatio: aspect.value,
                            resolution: resolution.value,
                            count: Number.parseInt(count.value, 10) || 1,
                            style: style.value,
                            enhance: enhance.checked,
                            conversationId: activeConversationId || undefined
                        });

                        imagesApi.renderCard(results, payload, {
                            onRegenerate: run,
                            onVariation: function (image) {
                                imagesApi.variations(image, 2).then(function (next) {
                                    results.textContent = '';
                                    imagesApi.renderCard(results, next, { onRegenerate: run });
                                }).catch(function (error) {
                                    status.textContent = error.message;
                                });
                            }
                        });

                        const first = payload.images && payload.images[0] ? payload.images[0] : null;
                        const source = first ? imagesApi.safeImageSource(first.data_url || first.url || '') : '';
                        if (source) {
                            bubble.element.__image = source;
                            bubble.element.__sourceText = prompt;
                            persistHistory();
                        }

                        if (payload.demo) status.textContent = 'Rendered offline (no image provider key configured).';
                        else if (payload.saved === false) status.textContent = 'Generated · sign in to keep it in your library.';
                        else status.textContent = 'Generated ' + payload.images.length + ' image' + (payload.images.length === 1 ? '' : 's') + '.';

                        if (payload.warnings && payload.warnings.length > 0) {
                            status.textContent += ' ' + payload.warnings[0];
                        }
                    } catch (error) {
                        status.textContent = error && error.message ? error.message : 'Image generation failed.';
                        if (error && error.code === 'missing_image_key') showKeyAlert('image');
                    } finally {
                        running = false;
                        runButton.disabled = false;
                        scrollToBottom();
                    }
                }

                runButton.addEventListener('click', run);

                card.appendChild(controls);
                card.appendChild(status);
                card.appendChild(results);
                if (actionsRow) body.insertBefore(card, actionsRow);
                else body.appendChild(card);

                run();
            }

            /**
             * Image understanding with a mode (OCR, chart, screenshot, compare…).
             *
             * Routed to /api/images/vision so the mode's instruction and any
             * region citations the model returns survive; a general question
             * still goes through the ordinary chat path.
             */
            async function runVisionAnalysis(question, images, imagesApi) {
                sending = true;
                activeAbort = new AbortController();
                updateSendState();
                setComposerBusy(true);
                typingIndicator.classList.add('visible');
                isPinnedToBottom = true;
                scrollToBottom(true);

                const bubble = addMessage('assistant', '');
                try {
                    const payload = await imagesApi.analyze({
                        images: images,
                        question: question,
                        mode: imagesApi.visionMode()
                    });
                    bubble.setText(payload.answer || '');
                    imagesApi.renderVision(
                        bubble.element.querySelector('.message-body'),
                        payload.answer || '',
                        payload.regions || [],
                        images[0] || ''
                    );
                    bubble.element.__sourceText = payload.answer || '';
                } catch (error) {
                    bubble.setText('- the image could not be analysed: ' +
                        (error && error.message ? error.message : 'unknown error'));
                    reportTurnError(error);
                } finally {
                    typingIndicator.classList.remove('visible');
                    sending = false;
                    activeAbort = null;
                    setComposerBusy(false);
                    updateSendState();
                    persistHistory();
                    chatInput.focus();
                }

                scrollToBottom(true);
            }

            // ===== SMART TITLING =====
            // The sidebar used to show the first user message cut at 60
            // characters, which produced entries like "te" or "please write a".
            // After the first complete turn this replaces that with a real
            // label: an AI summary when a model is reachable, and a local
            // keyword extraction when it is not.
            let titleAttempted = false;

            function resetSmartTitleGuard() {
                titleAttempted = false;
            }

            function isPlaceholderTitle(title) {
                const value = String(title || '').trim();
                return value === '' || value === 'New chat' || value === 'Untitled';
            }

            async function maybeSmartTitle() {
                if (titleAttempted || !activeConversationId) return;
                const api = window.ChatBotTitle;
                if (!api) return;

                const idx = findSessionIndex(activeConversationId);
                const session = idx >= 0 ? sessions[idx] : null;

                // Only a placeholder is worth replacing. A title the user chose
                // by renaming is never overwritten.
                if (session && session.title && !isPlaceholderTitle(session.title)
                        && session.title !== deriveTitle([])) {
                    titleAttempted = true;
                    return;
                }

                let prompt = '';
                let reply = '';
                for (let i = 0; i < chatHistory.length; i++) {
                    const m = chatHistory[i];
                    if (!m) continue;
                    if (!prompt && m.role === 'user' && m.text) prompt = String(m.text);
                    if (prompt && !reply && m.role === 'assistant' && m.text) reply = String(m.text);
                }
                if (prompt === '') return;

                // Set the local title first so the sidebar is never blank, then
                // upgrade it if the model answers.
                titleAttempted = true;
                applyTitle(api.keywordTitle(prompt));

                const improved = await api.aiTitle(prompt, reply);
                if (improved && activeConversationId) applyTitle(improved);
            }

            function applyTitle(title) {
                const clean = String(title || '').trim();
                if (clean === '') return;

                const idx = findSessionIndex(activeConversationId);
                if (idx < 0) return;

                sessions[idx] = Object.assign({}, sessions[idx], { title: clean });
                saveSession(sessions[idx]);

                // Repaint the sidebar in place; no reload, no losing the thread.
                syncConversationList();
                renderHistory();
            }

            function addMessage(role, text, options) {
                const msg = document.createElement('div');
                msg.className = 'message ' + role;
                const image = (options && options.image) ? String(options.image) : '';

                const avatarIcon = role === 'user'
                    ? 'U'
                    : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';

                const senderName = role === 'user' ? 'You' : 'OpenRouter Free';
                const formattedText = formatText(text);

                const copyAction = '<button class="btn-msg-action" type="button" data-action="copy" aria-label="Copy">'
                    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> Copy</button>';
                const regenerateAction = '<button class="btn-msg-action" type="button" data-action="regenerate" aria-label="Regenerate">'
                    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg> Regenerate</button>';
                const likeAction = '<button class="btn-msg-action" type="button" data-action="like" aria-label="Good response">'
                    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10v12M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2h0a3.13 3.13 0 0 1 3 3.88"/></svg></button>';
                const dislikeAction = '<button class="btn-msg-action" type="button" data-action="dislike" aria-label="Bad response">'
                    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 14V2M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22h0a3.13 3.13 0 0 1-3-3.88"/></svg></button>';
                const editAction = '<button class="btn-msg-action" type="button" data-action="edit" aria-label="Edit message">'
                    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.85 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg> Edit</button>';

                // Read aloud. The raw text travels in data-tts-text (escaped for attribute
                // context) because the rendered body is sanitised HTML that no
                // speech engine can read sensibly. Offered on assistant replies
                // only: hearing your own question back is never what anyone wants.
                const speakAction = '<button class="btn-msg-action" type="button" data-tts-toggle'
                    + ' data-tts-text="' + escapeHtmlAttr(text) + '" aria-pressed="false" aria-label="Read aloud">'
                    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg> Read aloud</button>';

                // Long replies and anything with a code fence can be opened in
                // the split-screen editor without copy-pasting (Section 12).
                const canvasAction = (role === 'assistant' && (String(text || '').length > 400 || /```/.test(String(text || ''))))
                    ? '<button class="btn-msg-action" type="button" data-action="canvas" aria-label="Open in Canvas">'
                        + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><path d="M3 9h18M9 21V9"/></svg> Canvas</button>'
                    : '';

                const reportAction = role === 'assistant'
                    ? '<button class="btn-msg-action" type="button" data-action="report" aria-label="Report this response">'
                        + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg> Report</button>'
                    : '';

                const actions = role === 'user'
                    ? copyAction + editAction
                    : copyAction + speakAction + canvasAction + regenerateAction + likeAction + dislikeAction + reportAction;

                // Format waktu pesan (HH:mm) untuk ditampilkan di setiap bubble
                var msgTime = '';
                try {
                    var _d = new Date(msg.__createdAt || new Date().toISOString());
                    msgTime = _d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                } catch (e) {}

                msg.innerHTML = '<div class="message-content">'
                    + '<div class="message-avatar">' + avatarIcon + '</div>'
                    + '<div class="message-body">'
                    + '<div class="message-sender">' + senderName
                    + '<span class="message-time">' + msgTime + '</span></div>'
                    + '<div class="message-text">' + formattedText + '</div>'
                    + '<div class="message-actions">' + actions + '</div>'
                    + '</div></div>';

                messagesWrapper.appendChild(msg);

                // Streaming replies grow after insertion, so keep the source text
                // here and re-render on each update. __sourceText mirrors it for
                // the IndexedDB persistence layer.
                let currentText = text;
                msg.__sourceText = currentText;
                // Stable identity + timestamp for cloud sync (additive; IndexedDB
                // remains the single source of truth for the UI).
                if (!msg.__clientId) msg.__clientId = newUuid();
                if (!msg.__createdAt) msg.__createdAt = new Date().toISOString();
                const textNode = msg.querySelector('.message-text');

                if (image) {
                    const img = document.createElement('img');
                    img.className = 'message-image';
                    img.src = image;
                    img.alt = (String(text || '').trim() || 'Generated image').slice(0, 120);
                    img.loading = 'lazy';
                    msg.querySelector('.message-body').insertBefore(img, msg.querySelector('.message-actions'));
                    msg.__image = image;
                }

                // Copy button
                const copyBtn = msg.querySelector('[data-action="copy"]');
                copyBtn.addEventListener('click', function() {
                    navigator.clipboard.writeText(currentText).then(function() {
                        copyBtn.classList.add('active');
                        copyBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> Copied!';
                        setTimeout(function() {
                            copyBtn.classList.remove('active');
                            copyBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> Copy';
                        }, 2000);
                    });
                });

                // Read-aloud is opt-in per session and delegated to the voice module, which
                // owns the speech synthesiser. Attached after the markup exists.
                if (typeof window !== 'undefined' && window.ChatBotVoice) {
                    var speakBtn = msg.querySelector('[data-tts-toggle]');
                    if (speakBtn) window.ChatBotVoice.attach(speakBtn);
                }

                // Thumbs up / down are mutually exclusive toggles.
                const likeBtn = msg.querySelector('[data-action="like"]');
                const dislikeBtn = msg.querySelector('[data-action="dislike"]');
                if (likeBtn) likeBtn.addEventListener('click', function() {
                    likeBtn.classList.toggle('active');
                    if (dislikeBtn) dislikeBtn.classList.remove('active');
                    if (msg.dataset.messageId && window.ChatBotFeedback) {
                        window.ChatBotFeedback.submitRating(likeBtn.classList.contains('active') ? 'like' : 'dislike', msg.dataset.messageId);
                    }
                });
                if (dislikeBtn) dislikeBtn.addEventListener('click', function() {
                    dislikeBtn.classList.toggle('active');
                    if (likeBtn) likeBtn.classList.remove('active');
                    if (msg.dataset.messageId && window.ChatBotFeedback) {
                        window.ChatBotFeedback.submitRating(dislikeBtn.classList.contains('active') ? 'dislike' : 'like', msg.dataset.messageId);
                    }
                });

                const reportBtn = msg.querySelector('[data-action="report"]');
                if (reportBtn) reportBtn.addEventListener('click', function() {
                    if (window.ChatBotFeedback) {
                        window.ChatBotFeedback.openReport(msg.dataset.messageId || '');
                    }
                });

                // Open in Canvas hands the reply to the document editor.
                const canvasBtn = msg.querySelector('[data-action="canvas"]');
                if (canvasBtn) canvasBtn.addEventListener('click', function() {
                    if (!window.ChatBotCanvas) return;
                    window.ChatBotCanvas.openFromText(currentText, {
                        title: 'Reply from ' + new Date().toLocaleDateString(),
                        mode: /```/.test(currentText) ? 'markdown' : 'markdown'
                    });
                });

                // Regenerate replays the last user turn (assistant messages only).
                const regenBtn = msg.querySelector('[data-action="regenerate"]');
                if (regenBtn) regenBtn.addEventListener('click', function() { regenerate(); });

                // Edit rewrites a user message and re-runs the turn.
                const editBtn = msg.querySelector('[data-action="edit"]');
                if (editBtn) editBtn.addEventListener('click', function() {
                    enterEditMode(msg, textNode, function(nextText) {
                        currentText = nextText;
                        textNode.innerHTML = formatText(currentText);
                        lastTurn = { raw: nextText, files: [] };
                        runAssistant(nextText, []);
                    });
                });

                return {
                    element: msg,
                    append: function(chunk) {
                        currentText += chunk;
                        msg.__sourceText = currentText;
                        textNode.innerHTML = formatText(currentText);
                    },
                    setText: function(next) {
                        currentText = next;
                        msg.__sourceText = currentText;
                        const old = msg.querySelector('.message-image');
                        if (old) old.remove();
                        msg.__image = '';
                        textNode.innerHTML = formatText(currentText);
                    },
                    setImage: function(url, alt) {
                        currentText = '';
                        msg.__sourceText = '';
                        textNode.innerHTML = '';
                        let img = msg.querySelector('.message-image');
                        if (!img) {
                            img = document.createElement('img');
                            img.className = 'message-image';
                            img.loading = 'lazy';
                            msg.querySelector('.message-body').insertBefore(img, msg.querySelector('.message-actions'));
                        }
                        img.src = url;
                        img.alt = (String(alt || '').trim() || 'Generated image').slice(0, 120);
                        msg.__image = url;
                    },
                    getText: function() {
                        return currentText;
                    },
                    /** Renders the "Used memory" badge and any pending candidates. */
                    setMemories: function(memories, candidates) {
                        if (!window.ChatBotMemory) return;
                        const body = msg.querySelector('.message-body');
                        if (!body) return;
                        const used = Array.isArray(memories) ? memories : [];
                        const pending = Array.isArray(candidates) ? candidates : [];
                        if (used.length === 0 && pending.length === 0) return;

                        const holder = document.createElement('div');
                        holder.className = 'memory-badge-holder';
                        holder.innerHTML = window.ChatBotMemory.badgeHtml(used);
                        if (pending.length > 0) {
                            const review = document.createElement('button');
                            review.type = 'button';
                            review.className = 'memory-badge';
                            review.setAttribute('aria-label', 'Review suggested memories');
                            review.innerHTML = '<i class="fa-solid fa-brain" aria-hidden="true"></i>'
                                + ' Memory updated (' + pending.length + ')';
                            review.addEventListener('click', function() {
                                window.ChatBotMemory.openDrawer();
                            });
                            holder.appendChild(review);
                        }
                        body.insertBefore(holder, msg.querySelector('.message-actions'));
                        window.ChatBotMemory.attachBadge(holder, used);
                        msg.__memories = used;
                        msg.__memoryCandidates = pending;
                    }
                };
            }

            // Inline editor for a user message. Save rewrites the bubble and
            // re-runs the assistant; Escape / Cancel restores the original.
            function enterEditMode(msg, textNode, onSave) {
                if (msg.querySelector('.edit-composer')) return;
                const body = msg.querySelector('.message-body');
                const actionsRow = msg.querySelector('.message-actions');
                const source = textNode.textContent;

                const wrap = document.createElement('div');
                wrap.className = 'edit-composer';

                const ta = document.createElement('textarea');
                ta.className = 'edit-textarea';
                ta.value = source;
                ta.rows = Math.min(12, Math.max(2, Math.ceil(source.length / 60)));

                const row = document.createElement('div');
                row.className = 'edit-actions';
                const saveBtn = document.createElement('button');
                saveBtn.type = 'button';
                saveBtn.className = 'btn primary';
                saveBtn.textContent = 'Save & Submit';
                const cancelBtn = document.createElement('button');
                cancelBtn.type = 'button';
                cancelBtn.className = 'btn';
                cancelBtn.textContent = 'Cancel';
                row.appendChild(saveBtn);
                row.appendChild(cancelBtn);
                wrap.appendChild(ta);
                wrap.appendChild(row);

                textNode.style.display = 'none';
                body.insertBefore(wrap, actionsRow);

                function close() {
                    wrap.remove();
                    textNode.style.display = '';
                }
                cancelBtn.addEventListener('click', close);
                saveBtn.addEventListener('click', function() {
                    const next = ta.value.trim();
                    if (!next) { ta.focus(); return; }
                    close();
                    onSave(next);
                });
                ta.addEventListener('keydown', function(e) {
                    if (e.key === 'Escape') {
                        e.preventDefault();
                        close();
                    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                        e.preventDefault();
                        saveBtn.click();
                    }
                });
                ta.focus();
                ta.setSelectionRange(ta.value.length, ta.value.length);
            }

            // ===== MARKDOWN =====
            function escapeHtml(s) {
                return String(s)
                    .replace(/&/g, '&amp;')
                    .replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;');
            }

            // Defense-in-depth for model-generated content: every string that
            // reaches .innerHTML passes through here. DOMPurify strips scripts,
            // event handlers and javascript: URLs while preserving the safe
            // markup our Markdown renderer emits (classes, data-* hooks, links).
            function sanitizeHtml(html) {
                if (typeof window !== 'undefined' && window.DOMPurify && typeof window.DOMPurify.sanitize === 'function') {
                    return window.DOMPurify.sanitize(html, {
                        ADD_ATTR: ['target', 'rel', 'data-code-copy', 'data-action', 'aria-hidden',
                            'data-tts-toggle', 'data-tts-text'],
                        // KaTeX emits an <annotation encoding="application/x-tex">
                        // copy of the source inside its MathML. Nothing renders
                        // it, so it is dropped along with any other injected node.
                        FORBID_TAGS: ['annotation', 'annotation-xml'],
                        // MathML and SVG are not in the default HTML profile, so
                        // the katex-mathml / katex-svg wrappers are allowed here.
                        USE_PROFILES: { html: true, mathMl: true, svg: true }
                    });
                }

                // FAIL CLOSED. Returning `html` here would be an XSS hole: the
                // sanitizer is loaded from a CDN, and an ad blocker, corporate
                // proxy, regional block or CDN outage is enough to leave it
                // undefined. Every reply would then be injected as raw HTML,
                // and a reply can be steered by content the model reads
                // (prompt injection via an attachment or a shared link).
                //
                // Degrading to escaped plain text costs the reader formatting for
                // the duration of the outage and closes the hole entirely.
                const asText = String(html)
                    .replace(/&/g, '&amp;')
                    .replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;');
                return '<div class="message-plain">' + asText + '</div>';
            }

            // Lightweight syntax tint for fenced code. Operates on already
            // escaped text and matches each token once via one alternation, so
            // a character is never wrapped twice.
            function highlightCode(code, lang) {
                const escaped = escapeHtml(code);
                const known = /^(js|javascript|ts|typescript|jsx|tsx|python|py|java|c|cpp|cs|csharp|go|rust|rb|ruby|php|sh|bash|shell|sql|json|html|xml|css|yaml|yml)$/i.test(lang || '');
                if (!known) return escaped;
                const token = /(?:\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)|(?:'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`)|(\b\d+(?:\.\d+)?\b)|(\b(?:function|return|const|let|var|if|else|elif|for|while|do|done|fi|then|class|new|import|from|export|default|async|await|try|catch|finally|throw|typeof|instanceof|this|super|extends|def|lambda|None|True|False|print|self|and|or|not|in|is|package|public|private|protected|static|void|int|float|double|struct|impl|fn|pub|use|mut|match|select|where|insert|update|delete|end)\b)/g;
                return escaped.replace(token, function(m, num, kw) {
                    if (num) return '<span class="tok-num">' + num + '</span>';
                    if (kw) return '<span class="tok-key">' + kw + '</span>';
                    if (m.charAt(0) === '/' || m.charAt(0) === '#') return '<span class="tok-com">' + m + '</span>';
                    return '<span class="tok-str">' + m + '</span>';
                });
            }

            const CODE_COPY_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

            function buildCodeBlock(block) {
                const rawLang = block.lang ? block.lang : '';
                const langClass = rawLang ? escapeHtml(rawLang.toLowerCase()) : 'plaintext';
                const label = rawLang ? escapeHtml(rawLang) : 'code';
                return '<div class="code-block">'
                    + '<div class="code-block-header">'
                    + '<span class="code-lang">' + label + '</span>'
                    + '<button class="btn-code-canvas" type="button" data-code-canvas'
                    + ' data-code-lang="' + langClass + '" aria-label="Open code in Canvas">Canvas</button>'
                    + '<button class="btn-code-copy" type="button" data-code-copy aria-label="Copy code">'
                    + CODE_COPY_ICON + '<span>Copy</span>'
                    + '</button>'
                    + '</div>'
                    + '<pre><code class="language-' + langClass + '">' + highlightCode(block.code, rawLang) + '</code></pre>'
                    + '</div>';
            }

            // ===== MATH (KaTeX) =====
            // The delimiter rules live in js/markdown-math.js so they can be unit
            // tested; this section only wires them into the parser below.
            //
            // Math is lifted out of the Markdown source *before* escapeHtml runs.
            // That ordering is not cosmetic: LaTeX uses & for alignment and
            // escapeHtml would turn it into &amp;, silently corrupting every
            // matrix, array and aligned equation.
            //
            // KaTeX itself is optional and loaded with `defer`, so its presence
            // is tested at render time rather than captured at module scope.
            const ChatBotMath = window.ChatBotMath;

            /** Renders one expression, or escaped source when KaTeX is absent. */
            function renderMath(tex, displayMode) {
                return ChatBotMath
                    ? ChatBotMath.render(tex, displayMode)
                    : '<code class="math-raw">' + escapeHtml(tex) + '</code>';
            }

            function inlineMarkdown(s) {
                const codes = [];
                // Pull inline code out first so emphasis rules cannot touch its body.
                let t = s.replace(/`([^`]+)`/g, function(_, c) {
                    codes.push(c);
                    return '\u0002IC' + (codes.length - 1) + '\u0002';
                });

                // Then math, so a `$` inside a code span is already protected.
                const inlines = [];
                if (ChatBotMath) t = ChatBotMath.extractInline(t, inlines);

                t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, function(_, label, href) {
                    const safe = href.replace(/["']/g, '');
                    return '<a href="' + safe + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
                });
                t = t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
                t = t.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
                t = t.replace(/~~(.+?)~~/g, '<del>$1</del>');
                t = t.replace(/\u0002IC(\d+)\u0002/g, function(_, n) {
                    return '<code>' + codes[Number(n)] + '</code>';
                });
                return ChatBotMath ? ChatBotMath.restore(t, [], inlines) : t;
            }

            function splitTableRow(line) {
                let s = line.trim();
                if (s.charAt(0) === '|') s = s.slice(1);
                if (s.charAt(s.length - 1) === '|') s = s.slice(0, -1);
                return s.split('|');
            }

            function isTableStart(lines, idx) {
                if (idx + 1 >= lines.length) return false;
                if (lines[idx].indexOf('|') === -1) return false;
                const sep = splitTableRow(lines[idx + 1]);
                if (!sep.length) return false;
                for (let k = 0; k < sep.length; k++) {
                    if (!/^:?-{1,}:?$/.test(sep[k].trim())) return false;
                }
                return true;
            }

            function isBlockStart(line) {
                return /^\u0001CODE\d+\u0001$/.test(line)
                    || (ChatBotMath && ChatBotMath.isBlockPlaceholder(line))
                    || /^(#{1,6})\s+/.test(line)
                    || /^\s*([-*_])\s*(\1\s*){2,}$/.test(line)
                    || /^\s*&gt;\s?/.test(line)
                    || /^\s*[-*+]\s+/.test(line)
                    || /^\s*\d+[.)]\s+/.test(line);
            }

            // The Canvas preview needs the same Markdown pipeline the chat uses
            // (sanitizer, tables, code highlighting), so it is published here
            // rather than reimplemented in js/canvas.js.
            window.ChatBotMarkdown = { render: formatText };

            function formatText(text) {
                if (text == null) return '';
                const src = String(text);

                // Fenced code blocks are lifted out before escaping so their
                // bodies stay verbatim; they return as one-line placeholders.
                const codeBlocks = [];
                const stripped = src.replace(/```([^\n`]*)\n?([\s\S]*?)```/g, function(_, lang, code) {
                    codeBlocks.push({ lang: (lang || '').trim(), code: String(code).replace(/\n$/, '') });
                    return '\n\u0001CODE' + (codeBlocks.length - 1) + '\u0001\n';
                });

                // Display math next, so `$$` inside an already-lifted code block
                // is never seen here and LaTeX escapes before escapeHtml does.
                const mathBlocks = [];
                const withoutMath = ChatBotMath
                    ? ChatBotMath.extractBlocks(stripped, mathBlocks)
                    : stripped;

                const lines = escapeHtml(withoutMath).split('\n');
                const html = [];
                let i = 0;

                while (i < lines.length) {
                    const line = lines[i];
                    const ph = line.match(/^\u0001CODE(\d+)\u0001$/);
                    const blank = line.trim() === '';

                    if (ph) {
                        html.push(buildCodeBlock(codeBlocks[Number(ph[1])]));
                        i++;
                        continue;
                    }

                    if (ChatBotMath && ChatBotMath.isBlockPlaceholder(line)) {
                        const rendered = renderMath(mathBlocks[ChatBotMath.blockIndex(line)], true);
                        html.push('<div class="math-block">' + rendered + '</div>');
                        i++;
                        continue;
                    }

                    if (blank) { i++; continue; }

                    const heading = line.match(/^(#{1,6})\s+(.*)$/);
                    if (heading) {
                        const level = Math.min(heading[1].length + 1, 4);
                        html.push('<h' + level + '>' + inlineMarkdown(heading[2].trim()) + '</h' + level + '>');
                        i++;
                        continue;
                    }

                    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) {
                        html.push('<hr>');
                        i++;
                        continue;
                    }

                    if (/^\s*&gt;\s?/.test(line)) {
                        const buf = [];
                        while (i < lines.length && /^\s*&gt;\s?/.test(lines[i])) {
                            buf.push(lines[i].replace(/^\s*&gt;\s?/, ''));
                            i++;
                        }
                        html.push('<blockquote>' + inlineMarkdown(buf.join('\n')).replace(/\n/g, '<br>') + '</blockquote>');
                        continue;
                    }

                    if (isTableStart(lines, i)) {
                        const header = splitTableRow(line);
                        let r = i + 2;
                        const rows = [];
                        while (r < lines.length && lines[r].indexOf('|') !== -1 && lines[r].trim() !== '') {
                            rows.push(splitTableRow(lines[r]));
                            r++;
                        }
                        let table = '<table><thead><tr>';
                        header.forEach(function(c) { table += '<th>' + inlineMarkdown(c.trim()) + '</th>'; });
                        table += '</tr></thead><tbody>';
                        rows.forEach(function(row) {
                            table += '<tr>';
                            for (let c = 0; c < header.length; c++) {
                                table += '<td>' + inlineMarkdown((row[c] || '').trim()) + '</td>';
                            }
                            table += '</tr>';
                        });
                        table += '</tbody></table>';
                        html.push(table);
                        i = r;
                        continue;
                    }

                    if (/^\s*[-*+]\s+/.test(line)) {
                        const items = [];
                        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
                            items.push('<li>' + inlineMarkdown(lines[i].replace(/^\s*[-*+]\s+/, '')) + '</li>');
                            i++;
                        }
                        html.push('<ul>' + items.join('') + '</ul>');
                        continue;
                    }

                    if (/^\s*\d+[.)]\s+/.test(line)) {
                        const items = [];
                        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
                            items.push('<li>' + inlineMarkdown(lines[i].replace(/^\s*\d+[.)]\s+/, '')) + '</li>');
                            i++;
                        }
                        html.push('<ol>' + items.join('') + '</ol>');
                        continue;
                    }

                    const buf = [line];
                    i++;
                    while (i < lines.length && lines[i].trim() !== '' && !isBlockStart(lines[i]) && !isTableStart(lines, i)) {
                        buf.push(lines[i]);
                        i++;
                    }
                    html.push('<p>' + inlineMarkdown(buf.join('\n')).replace(/\n/g, '<br>') + '</p>');
                }

                return sanitizeHtml(html.join(''));
            }

            // Code-block copy buttons are delegated: replies are re-rendered on
            // every streamed chunk, so binding per block would leak listeners.
            if (messagesWrapper) {
                messagesWrapper.addEventListener('click', function(e) {
                    const btn = e.target.closest('[data-code-copy]');
                    if (!btn) return;
                    const codeEl = btn.closest('.code-block').querySelector('code');
                    const code = codeEl ? codeEl.textContent : '';
                    navigator.clipboard.writeText(code).then(function() {
                        const label = btn.querySelector('span');
                        if (label) label.textContent = 'Copied!';
                        setTimeout(function() {
                            if (label) label.textContent = 'Copy';
                        }, 2000);
                    });
                });
            }

            // ===== TYPEWRITER =====
            // Reveals streamed text at a steady pace instead of dumping whole
            // chunks, so a long reply paints smoothly. `paint` receives the
            // visible slice on every frame.
            function createTypewriter(paint) {
                let full = '';
                let shown = 0;
                let timer = null;
                let isDone = false;

                function tick() {
                    if (shown >= full.length) {
                        if (isDone) stop();
                        return;
                    }
                    const backlog = full.length - shown;
                    const step = Math.max(1, Math.ceil(backlog / 6));
                    shown = Math.min(full.length, shown + step);
                    paint(full.slice(0, shown));
                }

                function start() {
                    if (timer === null && shown < full.length) {
                        timer = setInterval(tick, 20);
                    }
                }

                function stop() {
                    if (timer !== null) {
                        clearInterval(timer);
                        timer = null;
                    }
                }

                return {
                    push: function(chunk) {
                        if (chunk) full += chunk;
                        start();
                    },
                    finish: function() {
                        isDone = true;
                        shown = full.length;
                        stop();
                        paint(full);
                    },
                    stop: stop
                };
            }

            // ===== SCROLL (pinned-to-bottom + jump button) =====
            function nearBottom() {
                return chatArea.scrollHeight - chatArea.scrollTop - chatArea.clientHeight < 80;
            }

            function updateScrollFab() {
                if (!btnScrollBottom) return;
                btnScrollBottom.hidden = isPinnedToBottom || messagesWrapper.children.length === 0;
            }

            // `force` is used when the view must follow (new turn, load, send);
            // without it the view only follows while the user is at the bottom.
            function scrollToBottom(force) {
                if (!force && !isPinnedToBottom) {
                    updateScrollFab();
                    return;
                }
                requestAnimationFrame(function() {
                    chatArea.scrollTop = chatArea.scrollHeight;
                    updateScrollFab();
                });
            }

            if (chatArea) {
                chatArea.addEventListener('scroll', function() {
                    isPinnedToBottom = nearBottom();
                    updateScrollFab();
                });
            }

            if (btnScrollBottom) {
                btnScrollBottom.addEventListener('click', function() {
                    isPinnedToBottom = true;
                    scrollToBottom(true);
                });
            }

            // Send button: doubles as Stop while a reply is streaming.
            btnSend.addEventListener('click', function() {
                if (sending) {
                    stopGeneration();
                    return;
                }
                sendMessage(chatInput.value);
            });

            // Enter to send (Shift+Enter for newline)
            chatInput.addEventListener('keydown', function(e) {
                // Shift+Enter is always a newline. Enter-to-send is a
                // preference, not a constant, because plenty of people prefer
                // a newline key in a chat box.
                if (e.key === 'Enter' && !e.shiftKey) {
                    const sendOnEnter = settings ? settings.get().sendOnEnter !== false : true;
                    if (!sendOnEnter) return;

                    e.preventDefault();
                    if (this.value.trim()) {
                        sendMessage(this.value);
                    }
                }
            });

            // ===== QUICK ACTIONS =====
            quickActions.forEach(function(btn) {
                btn.addEventListener('click', function() {
                    chatInput.value = this.textContent;
                    updateSendState();
                    sendMessage(this.textContent);
                });
            });
            updateSendState();

            // ===== HISTORY: select / rename / delete (delegated, server-backed) =====
            if (chatHistoryNav) {
                chatHistoryNav.addEventListener('click', function(e) {
                    if (e.target.closest('.history-rename-input')) return;
                    const item = e.target.closest('.history-item');
                    if (!item) return;
                    const id = item.getAttribute('data-id');
                    const actionBtn = e.target.closest('.btn-item-action');
                    if (actionBtn) {
                        e.stopPropagation();
                        if (actionBtn.getAttribute('aria-label') === 'Delete') {
                            deleteConversation(id);
                        } else {
                            startRename(item, id);
                        }
                        return;
                    }
                    loadConversation(id);
                    if (getBreakpoint() !== 'desktop') {
                        closeSidebar();
                    }
                });
            }

            // ===== NEW CHAT (real: resets view, next message starts a new thread) =====
            btnNewChat.addEventListener('click', function() {
                startNewChat();
            });

            // Initial paint: the sidebar itself is filled by refreshAuth(), which
            // re-reads it once the server has said who is asking.
            setModelPicker('default');
            renderHistory();

            // ===== SERVER STATUS =====
            // Surfaces the demo-mode banner when the deployment has no AI key.
            // Best-effort: an unreachable server must not block the first paint.
            if (window.ChatBotUI && typeof window.ChatBotUI.checkServerStatus === 'function') {
                window.ChatBotUI.checkServerStatus();
            }

            // ===== IMAGE LIGHTBOX =====
            // Delegated once over the whole transcript rather than bound per
            // image: replies re-render on every streamed chunk, so a bound
            // listener would accumulate on the same node and fire repeatedly.
            if (window.ChatBotLightbox && messagesWrapper) {
                window.ChatBotLightbox.delegate(messagesWrapper);
            }

            // ===== PWA: SERVICE WORKER =====
            if ('serviceWorker' in navigator) {
                window.addEventListener('load', function() {
                    navigator.serviceWorker.register('sw.js').catch(function() {
                        // Registration is best-effort: the app works without it.
                    });
                });
            }

            // ===== SEARCH POPUP (icon -> popup bar + conversation list) =====
            const btnSearchPopup = document.getElementById('btnSearchPopup');
            const searchPopup = document.getElementById('searchPopup');
            const searchPopupInput = document.getElementById('searchPopupInput');
            const searchPopupList = document.getElementById('searchPopupList');
            const searchPopupEmpty = document.getElementById('searchPopupEmpty');
            const btnPopupClear = document.getElementById('btnPopupClear');

            function closeSearchPopup() {
                if (searchPopup) searchPopup.hidden = true;
            }

            function renderSearchResults(query) {
                query = (query || '').trim().toLowerCase();
                if (!searchPopupList) return;
                searchPopupList.innerHTML = '';
                const items = Array.from(document.querySelectorAll('.history-item'));
                const matches = items.filter(function(item) {
                    const t = item.querySelector('.history-item-text');
                    return t && (!query || t.textContent.toLowerCase().indexOf(query) !== -1);
                });
                if (btnPopupClear) btnPopupClear.hidden = !query;
                if (searchPopupEmpty) searchPopupEmpty.hidden = matches.length !== 0;
                matches.forEach(function(item) {
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = 'search-popup-item' + (item.classList.contains('active') ? ' active' : '');
                    const label = document.createElement('span');
                    label.className = 'search-popup-item-text';
                    label.textContent = item.querySelector('.history-item-text').textContent;
                    btn.appendChild(label);
                    btn.addEventListener('click', function() {
                        item.click();
                        closeSearchPopup();
                    });
                    searchPopupList.appendChild(btn);
                });
            }

            function openSearchPopup() {
                if (!searchPopup) return;
                searchPopup.hidden = false;
                renderSearchResults(searchPopupInput ? searchPopupInput.value : '');
                if (searchPopupInput) searchPopupInput.focus();
            }

            if (btnSearchPopup) {
                btnSearchPopup.addEventListener('click', function(e) {
                    e.stopPropagation();
                    if (searchPopup && !searchPopup.hidden) {
                        closeSearchPopup();
                    } else {
                        openSearchPopup();
                    }
                });
            }

            if (searchPopup) {
                searchPopup.addEventListener('click', function(e) {
                    e.stopPropagation();
                });
            }

            if (searchPopupInput) {
                searchPopupInput.addEventListener('input', function() {
                    renderSearchResults(this.value);
                });
                searchPopupInput.addEventListener('keydown', function(e) {
                    if (e.key === 'Escape') {
                        this.value = '';
                        renderSearchResults('');
                        closeSearchPopup();
                    }
                });
            }

            if (btnPopupClear) {
                btnPopupClear.addEventListener('click', function() {
                    if (searchPopupInput) {
                        searchPopupInput.value = '';
                        renderSearchResults('');
                        searchPopupInput.focus();
                    }
                });
            }

            // ===== THEME =====
            // Persisted preferences live in js/settings.js. This block only
            // mirrors them onto the DOM and wires the two controls, so the
            // theme has exactly one owner.
            const settings = window.ChatBotSettings || null;

            const THEME_LABELS = { dark: 'Dark', light: 'Light', system: 'System' };

            function syncAppearanceSelect(theme) {
                if (!appearanceSelect) return;
                // The stored value is 'system'; the select's option is a label.
                const wanted = THEME_LABELS[theme] || 'Dark';
                const has = Array.prototype.some.call(appearanceSelect.options, function(o) {
                    return o.value === wanted;
                });
                if (has) {
                    appearanceSelect.value = wanted;
                } else if (theme !== 'system') {
                    appearanceSelect.value = theme === 'light' ? 'Light' : 'Dark';
                }
            }

            /** Applies the current preference; returns whether dark is in effect. */
            // Declared explicitly rather than relying on legacy window[id] named access,
// which happens to expose this element today and is not guaranteed. Without
// the declaration every use below is an undeclared identifier.
const appearanceSelect = document.getElementById('appearanceSelect');

function applyTheme() {
                if (!settings) return false;
                const dark = settings.applyTheme();
                syncAppearanceSelect(settings.get().theme);
                return dark;
            }

            if (appearanceSelect) {
                appearanceSelect.addEventListener('change', function() {
                    if (!settings) return;
                    const value = this.value;
                    const theme = value === 'Light' ? 'light' : value === 'System' ? 'system' : 'dark';
                    settings.set({ theme: theme });
                    applyTheme();
                });
            }

            // Restore the saved preference on load, then keep following the OS
            // while the page is open if the user chose "System".
            if (settings) {
                applyTheme();
                settings.watchSystemTheme();
                settings.subscribe(applyTheme);
            }

            // Topbar shortcut cycles dark -> light -> system.
            if (btnThemeToggle) {
                btnThemeToggle.addEventListener('click', function() {
                    if (!settings) return;
                    const next = settings.cycleTheme();
                    applyTheme();
                    notify('Theme: ' + (THEME_LABELS[next] || next), { type: 'info', duration: 1600 });
                });
            }

            // ===== SHARE =====
            // Produces a self-contained read-only link. See js/share.js for why
            // the conversation travels in the URL rather than a server-side id.
            const btnShareChat = document.getElementById('btnShareChat');

            async function shareActiveConversation() {
                if (!window.ChatBotShare) return;

                let title = '';
                const session = activeConversationId ? findSession(activeConversationId) : null;
                if (session && session.title) title = session.title;

                const result = window.ChatBotShare.createShareLink({
                    messages: chatHistory,
                    title: title || deriveTitle(chatHistory) || 'Shared conversation'
                });

                if (!result.ok) {
                    notify(result.message, { type: 'warn', duration: 6000 });
                    return;
                }

                try {
                    await navigator.clipboard.writeText(result.url);
                    notify('Share link copied - it opens read-only in any browser.', {
                        type: 'success',
                        duration: 5000
                    });
                } catch (e) {
                    // Clipboard access is blocked in some contexts; still move to
                    // the shared view so the link can be copied from the address bar.
                    notify('Copying was blocked. The link is in the address bar.', {
                        type: 'warn',
                        duration: 6000
                    });
                    window.location.hash = result.url.split('#')[1];
                }
            }

            if (btnShareChat) {
                btnShareChat.addEventListener('click', shareActiveConversation);
            }

            // ===== MODEL DROPDOWN =====
            function closeModelDropdown() {
                modelDropdown.hidden = true;
                btnModelDropdown.parentElement.classList.remove('open');
            }

            if (btnModelDropdown) {
                btnModelDropdown.addEventListener('click', function(e) {
                    e.stopPropagation();
                    const isOpen = !modelDropdown.hidden;
                    closeModelDropdown();
                    closePlusDropdown();
                    closeSearchPopup();
                    if (!isOpen) {
                        modelDropdown.hidden = false;
                        btnModelDropdown.parentElement.classList.add('open');
                    }
                });
            }

            if (modelDropdown) {
                modelOptions.forEach(function(opt) {
                    opt.addEventListener('click', function() {
                        const key = modelKeyFromLabel(this.getAttribute('data-model'));
                        // Fast path: a keyless cloud model cannot be picked. The
                        // server re-checks on send and is the real gate.
                        if (!modelHasKey(key)) {
                            closeModelDropdown();
                            showKeyAlert(key);
                            return;
                        }
                        // The choice is only sent with the next turn, so nothing
                        // changes server-side here.
                        setModelPicker(key);
                        closeModelDropdown();
                    });
                });
            }

            // A catalog pick (Free / BYOK) is routed by id on the server, so the
            // local picker only has to stop claiming a legacy label.
            // A knowledge-base file chosen with "Use" becomes a text attachment
            // for the next turn, using the same chip and pre-send removal path
            // as any other document.
            document.addEventListener('chatbot:attach-document', function (event) {
                const detail = (event && event.detail) || {};
                if (!detail.name || typeof detail.text !== 'string' || detail.text.trim() === '') return;
                if (mmAttachments.some(function (entry) { return entry.name === detail.name; })) return;

                mmAttachments.push({
                    name: detail.name,
                    mimeType: 'text/plain',
                    bytes: detail.text.length,
                    dataUrl: null,
                    text: detail.text.slice(0, MM_MAX_DOC_CHARS)
                });
                renderMmPreview(mmAttachments[mmAttachments.length - 1]);
                updateSendState();
            });

            document.addEventListener('chatbot:catalog-model', function (event) {
                const detail = (event && event.detail) || {};
                if (!detail.catalogId) return;
                currentModelKey = 'default';
            });

            // ===== PLUS TOOL DROPDOWN (opens upward) =====
            const btnPlus = document.getElementById('btnPlus');
            const plusDropdown = document.getElementById('plusDropdown');

            function plusDropdownIsOpen() {
                return plusDropdown && !plusDropdown.hidden;
            }

            function closeAllSubmenus() {
                if (!plusDropdown) return;
                plusDropdown.querySelectorAll('.plus-submenu.open').forEach(function(m) {
                    m.classList.remove('open');
                });
                plusDropdown.querySelectorAll('.plus-option-wrapper.open').forEach(function(w) {
                    w.classList.remove('open');
                });
            }

            function closePlusDropdown() {
                if (plusDropdown) {
                    plusDropdown.hidden = true;
                    if (btnPlus) btnPlus.classList.remove('open');
                    closeAllSubmenus();
                }
            }

// Instruction presets. Each one writes the same system-prompt field the
            // Model & Behaviour panel edits, so the two controls can never
            // disagree about what the model is being told.
            var SKILL_PROMPTS = {
                'concise': 'Answer as briefly as possible. Skip preamble, filler and summaries. Give only the substance.',
                'code-review': 'You are a meticulous code reviewer. Point out correctness bugs, security issues, race conditions and unhandled error paths first. Quote the specific line, then give the fix.',
                'explain': 'Explain like the reader is smart but new to this topic. Define jargon on first use and give one concrete example.',
                'translate': 'Translate the user\'s text into the language they ask for. Preserve formatting and tone. Reply with the translation only.'
            };

            function applySkill(key) {
                var settings = window.ChatBotSettings;
                if (!settings) return;

                var prompt = Object.prototype.hasOwnProperty.call(SKILL_PROMPTS, key)
                    ? SKILL_PROMPTS[key]
                    : '';
                settings.set({ systemPrompt: prompt });

                var field = document.getElementById('systemPromptInput');
                if (field) field.value = prompt;

                var count = document.getElementById('systemPromptCount');
                if (count) count.textContent = prompt.length + ' / 8000';

                if (typeof notify === 'function') {
                    notify(prompt === ''
                        ? 'Skill cleared'
                        : 'Skill applied: ' + key.replace(/-/g, ' '));
                }
            }

            function handlePlusChoice(item) {
                // A skill rewrites the system prompt; it is never injected into
                // the user's message as literal text.
                var skill = item.getAttribute('data-skill');
                if (skill !== null && skill !== '') {
                    applySkill(skill);
                    return;
                }

                var label = (item.textContent || '').trim();
                if (!label) return;
                chatInput.value = (chatInput.value ? chatInput.value.replace(/\s+$/, '') + ' ' : '') + '[' + label + '] ';
                updateSendState();
                chatInput.focus();
            }

            if (btnPlus && plusDropdown) {
                btnPlus.addEventListener('click', function(e) {
                    e.stopPropagation();
                    const isOpen = !plusDropdown.hidden;
                    closeModelDropdown();
                    closeSearchPopup();
                    closePlusDropdown();
                    if (!isOpen) {
                        plusDropdown.hidden = false;
                        btnPlus.classList.add('open');
                    }
                });

                plusDropdown.addEventListener('click', function(e) {
                    e.stopPropagation();
                    const submenuTrigger = e.target.closest('[data-submenu]');
                    if (submenuTrigger && plusDropdown.contains(submenuTrigger)) {
                        const menu = document.getElementById(submenuTrigger.getAttribute('data-submenu'));
                        const wrapper = submenuTrigger.closest('.plus-option-wrapper');
                        const willOpen = menu && !menu.classList.contains('open');
                        closeAllSubmenus();
                        if (menu && wrapper && willOpen) {
                            menu.classList.add('open');
                            wrapper.classList.add('open');
                        }
                        return;
                    }
                    if (e.target.closest('.dropdown-item')) {
                        handlePlusChoice(e.target.closest('.dropdown-item'));
                        closePlusDropdown();
                        return;
                    }
                    // Leaf actions (upload / voice / create image) have their own
                    // handlers below; just close the menu here.
                    closePlusDropdown();
                });
            }

            // ===== PLUS ACTIONS: upload / voice / create image =====
            const uploadBtn = document.getElementById('btnUploadFile');
            const fileInput = document.getElementById('fileInput');

            if (uploadBtn && fileInput) {
                uploadBtn.addEventListener('click', function() {
                    fileInput.click();
                });
            }

            if (fileInput) {
                fileInput.addEventListener('change', function(e) {
                    const files = Array.from(e.target.files || []);
                    // Only the names travel: the backend takes no file bytes, so
                    // the file is never read here at all.
                    files.forEach(function(file) {
                        attachedFiles.push({
                            name: file.name,
                            type: file.type || ''
                        });
                        renderFilePreview(file);
                    });
                    fileInput.value = '';
                });
            }

            function renderFilePreview(file) {
                const filePreviewArea = document.getElementById('filePreviewArea');
                if (!filePreviewArea) return;
                filePreviewArea.hidden = false;
                const chip = document.createElement('div');
                chip.className = 'file-chip';
                const name = document.createElement('span');
                name.textContent = file.name;
                name.title = file.name;
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'file-chip-remove';
                remove.setAttribute('aria-label', 'Remove attachment');
                remove.textContent = '\u00d7';
                remove.addEventListener('click', function() {
                    const idx = attachedFiles.findIndex(function(f) { return f.name === file.name; });
                    if (idx !== -1) attachedFiles.splice(idx, 1);
                    chip.remove();
                    if (!filePreviewArea.hasChildNodes()) filePreviewArea.hidden = true;
                    updateSendState();
                });
                chip.appendChild(name);
                chip.appendChild(remove);
                filePreviewArea.appendChild(chip);
                updateSendState();
            }

            // ===== RAG: CLIENT-SIDE DOCUMENT EXTRACTION (PDF / TXT) =====
            // A lightweight, in-browser "retrieval" step: the chosen file's text is
            // extracted locally and folded into the next prompt as hidden context.
            // Nothing is uploaded, and only the capped *text* is retained - the
            // source File/ArrayBuffer is released as soon as extraction ends, so a
            // large PDF cannot pin memory.
            const RAG_MAX_CHARS = 120000;                 // ~30k tokens of context, hard cap
            const RAG_MAX_PAGES = 50;                     // stop early on very long PDFs
            const RAG_MAX_BYTES = 25 * 1024 * 1024;       // refuse files above 25 MB

            // js/pdfjs-init.js starts the ESM import and stores the promise on
            // `window.pdfjsReady`. Awaiting it means a PDF attached before the
            // module finishes loading still works instead of reporting that
            // pdf.js is unavailable.
            async function getPdfjsLib() {
                if (window.pdfjsLib && typeof window.pdfjsLib.getDocument === 'function') {
                    return window.pdfjsLib;
                }
                if (window.pdfjsReady && typeof window.pdfjsReady.then === 'function') {
                    return await window.pdfjsReady;
                }
                return null;
            }

            const btnAttachDoc = document.getElementById('btnAttachDoc');
            const docInput = document.getElementById('docInput');
            const docIndicator = document.getElementById('docIndicator');
            const docIndicatorName = document.getElementById('docIndicatorName');
            const docIndicatorStatus = document.getElementById('docIndicatorStatus');
            const docIndicatorRemove = document.getElementById('docIndicatorRemove');
            let docReading = false;

            function renderDocIndicator(name, status, state) {
                if (!docIndicator) return;
                docIndicator.hidden = false;
                docIndicator.classList.toggle('is-loading', state === 'loading');
                docIndicator.classList.toggle('is-error', state === 'error');
                if (docIndicatorName) docIndicatorName.textContent = name || '';
                if (docIndicatorStatus) docIndicatorStatus.textContent = status || '';
                if (docIndicatorRemove) docIndicatorRemove.hidden = (state === 'loading');
                if (btnAttachDoc) btnAttachDoc.classList.toggle('has-doc', state !== 'error');
            }

            function clearRagDoc() {
                ragDoc = null;
                if (docIndicator) {
                    docIndicator.hidden = true;
                    docIndicator.classList.remove('is-loading', 'is-error');
                }
                if (btnAttachDoc) btnAttachDoc.classList.remove('has-doc');
                updateSendState();
            }

            function flashDocError(message) {
                renderDocIndicator(message, '', 'error');
                window.setTimeout(function() {
                    // Only auto-clear if this error chip is still the current one.
                    if (docIndicator && docIndicator.classList.contains('is-error')) {
                        clearRagDoc();
                    }
                }, 4000);
            }

            // pdf.js text items -> a plain string. Items may carry their own EOL.
            function pdfItemsToText(items) {
                let out = '';
                for (let i = 0; i < items.length; i++) {
                    const it = items[i];
                    if (it && typeof it.str === 'string') out += it.str;
                    if (it && it.hasEOL) out += '\n';
                    if (out.length >= RAG_MAX_CHARS) break;
                }
                return out;
            }

            // Extracts text from a PDF with pdf.js. The document (and its worker)
            // are always torn down in `finally`, and the source buffer is dropped.
            async function extractPdfText(file) {
                const lib = await getPdfjsLib();
                if (!lib || typeof lib.getDocument !== 'function') {
                    throw new Error('pdf.js unavailable');
                }
                const buffer = await file.arrayBuffer();
                let pdf = null;
                try {
                    // Text extraction never decodes images. Disable the WASM
                    // decoders so an unusual PDF cannot trigger a request for
                    // assets this deployment does not ship.
                    pdf = await lib.getDocument({
                        data: new Uint8Array(buffer),
                        useWasm: false
                    }).promise;
                    const pageCount = Math.min(pdf.numPages, RAG_MAX_PAGES);
                    let text = '';
                    for (let p = 1; p <= pageCount; p++) {
                        const page = await pdf.getPage(p);
                        try {
                            const content = await page.getTextContent();
                            text += pdfItemsToText(content.items) + '\n';
                        } finally {
                            page.cleanup();
                        }
                        if (text.length >= RAG_MAX_CHARS) break;
                    }
                    return text.slice(0, RAG_MAX_CHARS).trim();
                } finally {
                    if (pdf) {
                        try { await pdf.destroy(); } catch (e) {}
                    }
                }
            }

            async function extractDocText(file) {
                const name = (file.name || '').toLowerCase();
                const isPdf = name.endsWith('.pdf') || file.type === 'application/pdf';
                if (isPdf) return await extractPdfText(file);
                // Everything else is treated as plain text (.txt / text/plain).
                return (await file.text()).slice(0, RAG_MAX_CHARS).trim();
            }

            async function handleDocFile(file) {
                if (!file || docReading) return;
                if (file.size > RAG_MAX_BYTES) {
                    flashDocError(file.name + ' - too large');
                    if (docInput) docInput.value = '';
                    return;
                }
                docReading = true;
                renderDocIndicator(file.name, 'readingÃ¢â‚¬Â¦', 'loading');
                if (docInput) docInput.disabled = true;
                try {
                    const text = await extractDocText(file);
                    if (!text) {
                        flashDocError(file.name + ' - no text found');
                        return;
                    }
                    ragDoc = { name: file.name, text: text };
                    renderDocIndicator(file.name, 'attached', 'ready');
                    updateSendState();
                } catch (e) {
                    flashDocError(file.name + ' - could not read');
                } finally {
                    docReading = false;
                    if (docInput) {
                        docInput.disabled = false;
                        docInput.value = ''; // allow re-selecting the same file
                    }
                }
            }

            if (btnAttachDoc && docInput) {
                btnAttachDoc.addEventListener('click', function() {
                    docInput.click();
                });
            }

// The RAG reader owns the PDF/TXT paperclip, so a document picked there is
            // not also routed through the multimodal path. It extracts text
            // client-side instead, which keeps large PDFs off the wire entirely.
            if (docInput) {
                docInput.addEventListener('change', function(e) {
                    const file = e.target.files && e.target.files[0];
                    if (file) handleDocFile(file);
                    else docInput.value = '';
                });
            }

            if (docIndicatorRemove) {
                docIndicatorRemove.addEventListener('click', function() {
                    clearRagDoc();
                });
            }

            const btnVoiceInput = document.getElementById('btnVoiceInput');
            if (btnVoiceInput) {
                btnVoiceInput.addEventListener('click', function() {
                    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
                    if (!SR) {
                        chatInput.focus();
                        return;
                    }
                    try {
                        const rec = new SR();
                        rec.lang = (navigator.language || 'en-US');
                        rec.interimResults = false;
                        rec.maxAlternatives = 1;
                        rec.onresult = function(ev) {
                            const transcript = Array.from(ev.results).map(function(r) { return r[0].transcript; }).join(' ');
                            chatInput.value = (chatInput.value ? chatInput.value.replace(/\s+$/, '') + ' ' : '') + transcript;
                            updateSendState();
                            chatInput.focus();
                        };
                        rec.start();
                    } catch (err) {}
                });
            }

            const btnCreateImage = document.getElementById('btnCreateImage');
            if (btnCreateImage) {
                btnCreateImage.addEventListener('click', function() {
                    const prefix = '/image ';
                    if (chatInput.value.indexOf(prefix) !== 0) {
                        chatInput.value = prefix + chatInput.value;
                    }
                    updateSendState();
                    chatInput.focus();
                });
            }

            document.addEventListener('click', function() {
                if (modelDropdown && !modelDropdown.hidden) closeModelDropdown();
                if (plusDropdownIsOpen()) closePlusDropdown();
                closeSearchPopup();
                closeUserMenu();
            });

            // ===== KEYBOARD SHORTCUT =====
            document.addEventListener('keydown', function(e) {
                if (e.ctrlKey && e.key === 'b') {
                    e.preventDefault();
                    toggleSidebar();
                }
            });

        // ===== SETTINGS MODAL =====
        // Runs in the same scope as the chat engine on purpose: the Data &
        // privacy and Usage panels read the very same session list
        // (loadSessions/clearSessions) and reset the same chat DOM. When this
        // was a second IIFE it could not see those bindings; the resulting
        // ReferenceError aborted every handler declared after it, so Send and
        // the settings panels silently stopped working.
        {
            const settingsModalOverlay = document.getElementById('settingsModalOverlay');
            const btnOpenSettings = document.getElementById('btnOpenSettings');
            const btnCloseSettings = document.getElementById('btnCloseSettings');
            const settingsPageTitle = document.getElementById('settingsPageTitle');
            const settingsMenuItems = document.querySelectorAll('.settings-menu-item');
            const mfaBanner = document.getElementById('mfaBanner');
            const btnCloseBanner = document.getElementById('btnCloseBanner');
            const btnSetupMfa = document.getElementById('btnSetupMfa');
            const settingsMenuSearch = document.getElementById('settingsMenuSearch');
            const accentColorSelect = document.getElementById('accentColorSelect');
            const accentDot = document.getElementById('accentDot');
            const contrastSelect = document.getElementById('contrastSelect');
            const languageSelect = document.getElementById('languageSelect');

            // Open Settings Modal
            if (btnOpenSettings) {
                btnOpenSettings.addEventListener('click', () => {
                    settingsModalOverlay.classList.add('active');
                });
            }

            // Close Settings Modal
            if (btnCloseSettings) {
                btnCloseSettings.addEventListener('click', () => {
                    settingsModalOverlay.classList.remove('active');
                });
            }

            // Close on overlay click
            if (settingsModalOverlay) {
                settingsModalOverlay.addEventListener('click', (e) => {
                    if (e.target === settingsModalOverlay) {
                        settingsModalOverlay.classList.remove('active');
                    }
                });
            }

            // Close on Escape key
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && settingsModalOverlay.classList.contains('active')) {
                    settingsModalOverlay.classList.remove('active');
                }
            });

            // Sidebar Menu Navigation & Panel Switch
            const settingsPanels = document.querySelectorAll('.settings-panel');

            function showSettingsPanel(key) {
                settingsPanels.forEach(panel => {
                    panel.classList.toggle('active', panel.getAttribute('data-panel') === key);
                });
            }

            settingsMenuItems.forEach(item => {
                item.addEventListener('click', () => {
                    settingsMenuItems.forEach(el => el.classList.remove('active'));
                    item.classList.add('active');
                    if (settingsPageTitle) {
                        settingsPageTitle.textContent = item.getAttribute('data-title');
                    }
                    showSettingsPanel(item.getAttribute('data-panel'));
                });
            });

            // Public bridge: open the modal directly on a panel
            // (used by the API-key gate in the chat engine).
            window.ChatBotSettings = window.ChatBotSettings || {};
            window.ChatBotSettings.openPanel = function(key) {
                if (settingsModalOverlay) settingsModalOverlay.classList.add('active');
                var activeItem = null;
                settingsMenuItems.forEach(function(el) {
                    var match = el.getAttribute('data-panel') === key;
                    el.classList.toggle('active', match);
                    if (match) activeItem = el;
                });
                showSettingsPanel(key);
                if (settingsPageTitle) {
                    settingsPageTitle.textContent = activeItem
                        ? activeItem.getAttribute('data-title')
                        : (key.charAt(0).toUpperCase() + key.slice(1));
                }
                if (key === 'account') refreshAccountPanel();
                // The stats listener sits on the menu, so opening the panel
                // through the public bridge (deep links, the usage shortcut)
                // used to leave the placeholders unresolved forever.
                if (key === 'usage' || key === 'analytics') refreshUsageStats();
                // Server-backed sections load on demand, not at boot: an account
                // that never opens them never pays for the requests.
                if (key === 'integrations' && window.ChatBotIntegrations) window.ChatBotIntegrations.load();
                if (key === 'subscription' && window.ChatBotBilling) window.ChatBotBilling.load();
                if (key === 'help-feedback' && window.ChatBotFeedback) window.ChatBotFeedback.load();
            };

            // Sidebar footer gear button - quick access to the Safety panel.
            const btnSidebarSettings = document.getElementById('btnSidebarSettings');
            if (btnSidebarSettings) {
                btnSidebarSettings.addEventListener('click', function() {
                    window.ChatBotSettings.openPanel('safety');
                });
            }

            // ===== ACCOUNT PANEL (email + sign out everywhere + delete) =====
            const accountEmail = document.getElementById('accountEmail');
            const btnSignOutAll = document.getElementById('btnSignOutAll');
            const btnDeleteAccount = document.getElementById('btnDeleteAccount');

            function refreshAccountPanel() {
                const user = window.ChatBotAuth ? window.ChatBotAuth.getUser() : null;
                if (accountEmail) {
                    accountEmail.textContent = user ? (user.email || user.name || 'Signed in') : 'Not signed in';
                }
                if (btnSignOutAll) btnSignOutAll.disabled = !user;
                if (btnDeleteAccount) btnDeleteAccount.disabled = !user;
            }

            if (window.ChatBotAuth) window.ChatBotAuth.refreshAccountPanel = refreshAccountPanel;
            refreshAccountPanel();

            if (btnSignOutAll) {
                btnSignOutAll.addEventListener('click', function() {
                    if (window.ChatBotAuth) window.ChatBotAuth.signOut(true);
                });
            }

            if (btnDeleteAccount) {
                btnDeleteAccount.addEventListener('click', function() {
                    if (confirm('Delete your account permanently? Its saved conversations are deleted with it.')) {
                        if (window.ChatBotAuth) window.ChatBotAuth.deleteAccount();
                    }
                });
            }

            // Sidebar Menu Search Filter
            if (settingsMenuSearch) {
                settingsMenuSearch.addEventListener('input', (e) => {
                    const query = e.target.value.toLowerCase();
                    settingsMenuItems.forEach(item => {
                        const text = item.textContent.toLowerCase();
                        if (text.includes(query)) {
                            item.style.display = 'flex';
                        } else {
                            item.style.display = 'none';
                        }
                    });
                });
            }

            // MFA Banner Close
            // Both elements are optional (the banner is not always rendered),
            // and the click handler touches mfaBanner, so it is guarded too -
            // a close button without a banner would otherwise throw on click.
            if (btnCloseBanner && mfaBanner) {
                btnCloseBanner.addEventListener('click', () => {
                    mfaBanner.classList.add('dismissed');
                });
            }

            if (btnSetupMfa) {
                btnSetupMfa.addEventListener('click', () => {
                    alert('Setup MFA initiated. This feature will be implemented soon.');
                });
            }

            // Accent Color: dot + body theme class (persisted)
            const colorMap = {
                'Default': '#8e8e8e',
                'Blue': '#3b82f6',
                'Green': '#10a37f',
                'Purple': '#a855f7',
                'Orange': '#f97316'
            };
            const accentClassMap = {
                'Default': '',
                'Blue': 'accent-blue',
                'Green': 'accent-green',
                'Purple': 'accent-purple',
                'Orange': 'accent-orange'
            };

            function applyAccent(value) {
                document.body.classList.remove('accent-blue', 'accent-green', 'accent-purple', 'accent-orange');
                const cls = accentClassMap[value];
                if (cls) document.body.classList.add(cls);
                if (accentDot) {
                    accentDot.style.backgroundColor = colorMap[value] || '#8e8e8e';
                }
                try {
                    sessionStorage.setItem('chatbot-accent', value);
                } catch (e) {}
            }

            if (accentColorSelect) {
                accentColorSelect.addEventListener('change', (e) => {
                    applyAccent(e.target.value);
                });
                let savedAccent = null;
                try {
                    savedAccent = sessionStorage.getItem('chatbot-accent');
                } catch (e) {}
                if (savedAccent && colorMap[savedAccent]) {
                    accentColorSelect.value = savedAccent;
                    applyAccent(savedAccent);
                }
            }

            // Contrast setting: toggles high-contrast body class (persisted)
            function applyContrast(value) {
                document.body.classList.toggle('contrast-high', value === 'High');
                try {
                    sessionStorage.setItem('chatbot-contrast', value);
                } catch (e) {}
            }

            if (contrastSelect) {
                contrastSelect.addEventListener('change', (e) => {
                    applyContrast(e.target.value);
                });
                try {
                    const savedContrast = sessionStorage.getItem('chatbot-contrast');
                    if (savedContrast) {
                        contrastSelect.value = savedContrast;
                        applyContrast(savedContrast);
                    }
                } catch (e) {}
            }

            // Language setting: persisted, applied on next load (no i18n engine yet)
            if (languageSelect) {
                try {
                    const savedLang = sessionStorage.getItem('chatbot-lang');
                    if (savedLang) languageSelect.value = savedLang;
                } catch (e) {}
                languageSelect.addEventListener('change', (e) => {
                    try {
                        sessionStorage.setItem('chatbot-lang', e.target.value);
                    } catch (err) {}
                });
            }

            // ===== API KEY SETTINGS (6 providers, persisted in ChatBotStore) =====
            // These keys never leave the browser except as per-request headers on
            // POST /api/chat. The server holds them only for that request.
            function refreshApiStatus(card, has) {
                const st = card.querySelector('[data-api-status]');
                if (!st) return;
                if (card.getAttribute('data-provider') === 'default') {
                    st.textContent = 'Ready';
                    st.classList.add('saved');
                    return;
                }
                st.textContent = has ? 'Saved' : 'Not set';
                st.classList.toggle('saved', !!has);
            }

            function initApiKeys() {
                const panel = document.querySelector('.settings-panel[data-panel="api-key"]');
                if (!panel || !window.ChatBotStore) return;
                const keys = window.ChatBotStore.loadKeys();
                panel.querySelectorAll('.api-card').forEach(function(card) {
                    const provider = card.getAttribute('data-provider');
                    const keyInput = card.querySelector('[data-api-field="key"]');
                    const baseInput = card.querySelector('[data-api-field="baseUrl"]');
                    const modelInput = card.querySelector('[data-api-field="model"]');

                    // Personal-provider cards store a key plus, optionally, a
                    // base URL and model override of their own.
                    if (keyInput) keyInput.value = keys[provider] || '';
                    if (baseInput) baseInput.value = keys[provider + 'BaseUrl'] || '';
                    if (modelInput) modelInput.value = keys[provider + 'Model'] || '';
                    refreshApiStatus(card, provider === 'default' ? true : !!(keys[provider] && keys[provider].trim()));

                    // Each card is a <form> so the password field is inside one
                    // (Chrome flags a type="password" input that is not), and so
                    // pressing Enter in a field saves instead of reloading the
                    // page. The save button's own click handler stays the single
                    // place the write happens.
                    card.addEventListener('submit', function(e) {
                        e.preventDefault();
                        const saveBtn = card.querySelector('[data-api-save]');
                        if (saveBtn) saveBtn.click();
                    });

                    const toggle = card.querySelector('[data-api-toggle]');
                    if (toggle && keyInput) {
                        toggle.addEventListener('click', function() {
                            keyInput.type = keyInput.type === 'password' ? 'text' : 'password';
                        });
                    }

                    const saveBtn = card.querySelector('[data-api-save]');
                    function doSave() {
                        const all = window.ChatBotStore.loadKeys();
                        if (keyInput) all[provider] = keyInput.value.trim();
                        if (baseInput) all[provider + 'BaseUrl'] = baseInput.value.trim();
                        if (modelInput) all[provider + 'Model'] = modelInput.value.trim();
                        const ok = window.ChatBotStore.saveKeys(all);
                        refreshApiStatus(card, provider === 'default' ? true : !!(keyInput && keyInput.value.trim()));
                        if (saveBtn) {
                            saveBtn.textContent = ok ? 'Saved \u2713' : 'Save failed';
                            setTimeout(function() { saveBtn.textContent = 'Save'; }, 1500);
                        }
                    }
                    if (saveBtn) {
                        saveBtn.addEventListener('click', doSave);
                    }
                    [keyInput, baseInput, modelInput].forEach(function(inp) {
                        if (inp) {
                            inp.addEventListener('keydown', function(e) {
                                if (e.key === 'Enter') {
                                    e.preventDefault();
                                    doSave();
                                }
                            });
                        }
                    });

                    const clearBtn = card.querySelector('[data-api-clear]');
                    if (clearBtn) {
                        clearBtn.addEventListener('click', function() {
                            const all = window.ChatBotStore.loadKeys();
                            all[provider] = '';
                            all[provider + 'BaseUrl'] = '';
                            all[provider + 'Model'] = '';
                            if (keyInput) keyInput.value = '';
                            if (baseInput) baseInput.value = '';
                            if (modelInput) modelInput.value = '';
                            window.ChatBotStore.saveKeys(all);
                            refreshApiStatus(card, provider === 'default');
                        });
                    }
                });
            }

            initApiKeys();

// ===== MODEL & BEHAVIOUR PANEL =====
            // Binds the settings store (js/settings.js) to the controls. The
            // store is the single source of truth: this only mirrors it, so a
            // change made here and one made anywhere else behave identically.
            function initBehaviourPanel() {
                const settings = window.ChatBotSettings || null;
                if (!settings) return;

                const toggle = document.getElementById('behaviourOverridesEnabled');
                const promptInput = document.getElementById('systemPromptInput');
                const promptCount = document.getElementById('systemPromptCount');
                const sendOnEnter = document.getElementById('sendOnEnterToggle');
                const sliders = {
                    temperature: {
                        input: document.getElementById('temperatureSlider'),
                        label: document.getElementById('temperatureValue')
                    },
                    topP: {
                        input: document.getElementById('topPSlider'),
                        label: document.getElementById('topPValue')
                    },
                    maxTokens: {
                        input: document.getElementById('maxTokensSlider'),
                        label: document.getElementById('maxTokensValue')
                    }
                };

                const overridesOn = function () {
                    return !!(toggle && toggle.checked);
                };

                function render() {
                    const s = settings.get();
                    if (toggle) toggle.checked = s.temperature !== null
                        || s.topP !== null || s.maxTokens !== null;
                    if (sendOnEnter) sendOnEnter.checked = s.sendOnEnter !== false;
                    if (promptInput && document.activeElement !== promptInput) promptInput.value = s.systemPrompt;
                    if (promptCount) promptCount.textContent = s.systemPrompt.length + ' / 8000';

                    Object.keys(sliders).forEach(function (key) {
                        const row = sliders[key];
                        if (!row.input) return;

                        // Greyed out while the overrides are off: the value is
                        // not being sent, so editing it would be a lie.
                        row.input.disabled = !overridesOn();

                        if (s[key] !== null && s[key] !== undefined) {
                            row.input.value = String(s[key]);
                            row.label.textContent = key === 'maxTokens'
                                ? Number(s[key]).toLocaleString()
                                : Number(s[key]).toFixed(2);
                        } else {
                            row.label.textContent = 'model default';
                        }
                    });

                    document.querySelectorAll('[data-requires-overrides]').forEach(function (row) {
                        row.classList.toggle('is-disabled', !overridesOn());
                    });
                }

                function writeSliders() {
                    if (!overridesOn()) {
                        // Turning the override off clears the values rather than
                        // leaving them stored-but-unsent.
                        settings.set({ temperature: null, topP: null, maxTokens: null });
                        return;
                    }
                    const patch = {};
                    Object.keys(sliders).forEach(function (key) {
                        const row = sliders[key];
                        if (!row.input) return;
                        const value = Number(row.input.value);
                        if (isFinite(value)) patch[key] = value;
                    });
                    settings.set(patch);
                }

                if (toggle) toggle.addEventListener('change', writeSliders);
                Object.keys(sliders).forEach(function (key) {
                    const row = sliders[key];
                    if (row.input) row.input.addEventListener('input', writeSliders);
                });
                if (promptInput) {
                    promptInput.addEventListener('input', function () {
                        settings.set({ systemPrompt: promptInput.value });
                        if (promptCount) promptCount.textContent = promptInput.value.length + ' / 8000';
                    });
                }
                if (sendOnEnter) {
                    sendOnEnter.addEventListener('change', function () {
                        settings.set({ sendOnEnter: sendOnEnter.checked });
                    });
                }

                settings.subscribe(render);
                render();
            }

            // ===== DATA & PRIVACY PANEL =====
            function downloadFile(filename, mime, contents) {
                const blob = new Blob([contents], { type: mime });
                const url = URL.createObjectURL(blob);
                const anchor = document.createElement('a');
                anchor.href = url;
                anchor.download = filename;
                document.body.appendChild(anchor);
                anchor.click();
                anchor.remove();
                // Revoking immediately can cancel the download in some browsers.
                setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
            }

            function exportFilename(extension) {
                const now = new Date().toISOString().slice(0, 10);
                return 'chatbot-conversations-' + now + '.' + extension;
            }

            async function collectSessions() {
                const list = [];
                try {
                    const stored = await loadSessions();
                    for (let i = 0; i < stored.length; i++) {
                        const s = stored[i];
                        list.push({
                            id: s.id,
                            title: s.title || 'Untitled',
                            model: s.model || null,
                            createdAt: s.createdAt || null,
                            updatedAt: s.updatedAt || null,
                            messages: Array.isArray(s.messages) ? s.messages : []
                        });
                    }
                } catch (e) {
                    // An unreadable store still exports as an empty set rather
                    // than throwing out of a button handler.
                }
                return list;
            }

            async function exportAsJson() {
                const sessions = await collectSessions();
                if (sessions.length === 0) {
                    notify('There are no conversations to export.', { type: 'warn' });
                    return;
                }
                const payload = {
                    exportedAt: new Date().toISOString(),
                    version: 1,
                    count: sessions.length,
                    conversations: sessions
                };
                downloadFile(exportFilename('json'), 'application/json', JSON.stringify(payload, null, 2));
                notify('Exported ' + sessions.length + ' conversation(s) as JSON.', { type: 'success' });
            }

            async function exportAsMarkdown() {
                const sessions = await collectSessions();
                if (sessions.length === 0) {
                    notify('There are no conversations to export.', { type: 'warn' });
                    return;
                }
                const parts = ['# Chat history', '', 'Exported ' + new Date().toLocaleString(), ''];
                sessions.forEach(function (session) {
                    const messages = Array.isArray(session.messages) ? session.messages : [];
                    const body = window.ChatBotShare
                        ? window.ChatBotShare.toMarkdown({ title: session.title, messages: messages })
                        : '# ' + session.title;
                    parts.push(body, '', '---', '');
                });
                downloadFile(exportFilename('md'), 'text/markdown', parts.join('\n'));
                notify('Exported ' + sessions.length + ' conversation(s) as Markdown.', { type: 'success' });
            }

            /**
             * Wipes everything this browser owns.
             *
             * Requires a typed confirmation because it destroys unsaved work and
             * there is no server-side copy to restore from.
             */
            function confirmAndClearLocalData() {
                const panel = document.querySelector('.settings-panel[data-panel="data-privacy"]');
                if (!panel) return;

                const existing = panel.querySelector('.confirm-clear');
                if (existing) { existing.remove(); return; }

                const box = document.createElement('div');
                box.className = 'confirm-clear';

                const label = document.createElement('label');
                label.className = 'setting-label';
                label.textContent = 'Type CLEAR to confirm';
                label.htmlFor = 'confirmClearInput';

                const input = document.createElement('input');
                input.type = 'text';
                input.id = 'confirmClearInput';
                input.className = 'settings-textarea';
                input.autocomplete = 'off';
                input.placeholder = 'CLEAR';

                const actions = document.createElement('div');
                actions.className = 'confirm-clear-actions';

                const cancel = document.createElement('button');
                cancel.type = 'button';
                cancel.className = 'btn';
                cancel.textContent = 'Cancel';
                cancel.addEventListener('click', function () { box.remove(); });

                const go = document.createElement('button');
                go.type = 'button';
                go.className = 'btn danger';
                go.textContent = 'Delete everything';
                go.disabled = true;

                // The exact token is required: a stray click must never wipe
                // a history the user cannot recover.
                input.addEventListener('input', function () {
                    go.disabled = input.value.trim().toUpperCase() !== 'CLEAR';
                });

                go.addEventListener('click', async function () {
                    go.disabled = true;
                    try {
                        await clearSessions();
                        await idbWrite(IDB_STORE, function (store) { store.clear(); });
                        try {
                            // The profile is namespaced per owner
                            // (`chatbot.profile.v1:guest`, `...:user:<id>`), and the
                            // translation cache is stored under `translationCache`.
                            // Removing the un-suffixed spellings used to be a no-op,
                            // leaving personal data behind after the confirmation.
                            const exactKeys = [
                                'chatbot.apikeys.v1',
                                'translationCache',
                                'chatbotai_cloud_session_id'
                            ];
                            Object.keys(localStorage).forEach(function (key) {
                                if (exactKeys.indexOf(key) !== -1
                                    || key.indexOf('chatbot.profile.v1:') === 0) {
                                    localStorage.removeItem(key);
                                }
                            });
                        } catch (e) {}

                        sessions = [];
                        chatHistory = [];
                        messagesWrapper.innerHTML = '';
                        messagesWrapper.classList.remove('visible');
                        welcomeScreen.style.display = '';
                        chatStarted = false;
                        setActiveConversationId(null);
                        renderHistory();
                        syncConversationList();

                        box.remove();
                        notify('All local data cleared from this browser.', { type: 'success', duration: 6000 });
                    } catch (e) {
                        go.disabled = false;
                        notify('Could not clear local data. Some items may remain.', { type: 'error' });
                    }
                });

                actions.appendChild(cancel);
                actions.appendChild(go);
                box.appendChild(label);
                box.appendChild(input);
                box.appendChild(actions);
                panel.appendChild(box);
                input.focus();
            }

            function initDataPrivacyPanel() {
                const exportSummary = document.getElementById('exportSummary');
                if (exportSummary && loadSessions) {
                    loadSessions().then(function (list) {
                        const n = Array.isArray(list) ? list.length : 0;
                        exportSummary.textContent = n === 1
                            ? '1 conversation stored on this device.'
                            : n + ' conversations stored on this device.';
                    }).catch(function () {});
                }

                const bind = function (id, handler) {
                    const node = document.getElementById(id);
                    if (node) node.addEventListener('click', handler);
                };

                bind('btnExportJson', exportAsJson);
                bind('btnExportMarkdown', exportAsMarkdown);
                bind('btnClearLocalData', confirmAndClearLocalData);
                bind('btnSettingsSignOut', function () { doSignOut(false); });
                bind('btnDeleteAccount', function () { deleteAccount(); });
                // The Data & privacy panel carries a second, separately
                // labelled control. It used to reuse the Account panel's id, so
                // getElementById only ever returned one of the two and this
                // button did nothing when clicked.
                bind('btnDeleteAccountPrivacy', function () { deleteAccount(); });
            }

// ===== USAGE / ANALYTICS =====
            // Computed from the IndexedDB store. Everything here is read locally;
            // there is no telemetry endpoint, and the panels say so rather than
            // showing invented numbers. formatBytes() is already declared above
            // and is reused rather than redefined.

            function setStat(id, text) {
                const node = document.getElementById(id);
                if (node) node.textContent = text;
            }

            async function refreshUsageStats() {
                let stored = [];
                try {
                    stored = (await loadSessions()) || [];
                } catch (e) {
                    stored = [];
                }

                let messages = 0;
                let images = 0;
                let bytes = 0;
                let userMessages = 0;
                let assistantMessages = 0;
                const byModel = {};
                const byDay = {};
                let earliest = null;
                let latest = null;

                stored.forEach(function (session) {
                    const list = Array.isArray(session.messages) ? session.messages : [];
                    messages += list.length;

                    const created = session.createdAt ? Date.parse(session.createdAt) : NaN;
                    if (!Number.isNaN(created)) {
                        if (earliest === null || created < earliest) earliest = created;
                        if (latest === null || created > latest) latest = created;
                        const day = new Date(created).toISOString().slice(0, 10);
                        byDay[day] = (byDay[day] || 0) + list.length;
                    }

                    const modelKey = session.model || 'unknown';
                    byModel[modelKey] = (byModel[modelKey] || 0) + list.length;

                    list.forEach(function (m) {
                        if (!m) return;
                        const text = typeof m.text === 'string' ? m.text : (typeof m.content === 'string' ? m.content : '');
                        const image = typeof m.image === 'string' ? m.image : '';
                        // Approximate the stored size without a second pass:
                        // UTF-16 in memory, and base64 is ~1.33x its binary.
                        bytes += text.length * 2 + (image ? image.length : 0);
                        if (image) images += 1;
                        if (m.role === 'user') userMessages += 1;
                        else assistantMessages += 1;
                    });
                });

                setStat('statConversations', stored.length === 0
                    ? 'No conversations stored yet.'
                    : stored.length === 1 ? '1 conversation.' : stored.length + ' conversations.');
                setStat('statMessages', messages === 0
                    ? 'No messages yet.'
                    : messages === 1 ? '1 message.' : messages + ' messages.');
                setStat('statStorage', formatBytes(bytes) + ' (including attached images)');
                setStat('statImages', images === 0 ? 'None attached.' : images + (images === 1 ? ' image.' : ' images.'));

                const days = Object.keys(byDay);
                if (days.length > 0) {
                    let best = days[0];
                    days.forEach(function (d) { if (byDay[d] > byDay[best]) best = d; });
                    setStat('statBusiest', best + ' - ' + byDay[best] + ' message(s)');
                } else {
                    setStat('statBusiest', 'No activity yet.');
                }

                // Storage bar against a soft 5 MB reference, so the bar means
                // something without claiming a quota the app does not enforce.
                const bar = document.getElementById('storageBar');
                if (bar) {
                    const percent = Math.min(100, Math.round((bytes / (5 * 1024 * 1024)) * 100));
                    bar.style.width = percent + '%';
                }

                const roleBar = document.getElementById('roleUserBar');
                if (roleBar) {
                    const total = userMessages + assistantMessages;
                    roleBar.style.width = (total > 0 ? Math.round((userMessages / total) * 100) : 0) + '%';
                }
                setStat('statByRole', (userMessages + assistantMessages) === 0
                    ? 'No messages yet.'
                    : userMessages + ' sent Ã‚Â· ' + assistantMessages + ' received');

                const modelKeys = Object.keys(byModel).filter(function (k) { return k !== 'unknown'; });
                setStat('statByModel', modelKeys.length === 0
                    ? 'No conversations yet.'
                    : modelKeys.sort(function (a, b) { return byModel[b] - byModel[a]; })
                        .slice(0, 4)
                        .map(function (k) { return modelLabelFor(k) + ' (' + byModel[k] + ')'; })
                        .join(' Ã‚Â· '));

                setStat('statFirstUsed', earliest === null ? 'No activity yet.' : new Date(earliest).toLocaleDateString());
                setStat('statLastUsed', latest === null ? 'No activity yet.' : new Date(latest).toLocaleDateString());
            }

            initBehaviourPanel();
            initDataPrivacyPanel();

            // Computed lazily: walking every stored message on boot would slow
            // first paint for a panel most visitors never open.
            //
            // The listener must sit on the MENU. The menu items live in
            // #settingsMenuList, which is a sibling of #settingsPanels, so a
            // listener on the panels never sees a menu click and both panels
            // stay stuck on their "Calculating." placeholders forever.
            const statsTrigger = document.getElementById('settingsMenuList')
                || document.getElementById('settingsPanels');
            if (statsTrigger) {
                statsTrigger.addEventListener('click', function (event) {
                    const item = event.target && event.target.closest
                        ? event.target.closest('.settings-menu-item')
                        : null;
                    if (!item) return;
                    const panel = item.getAttribute('data-panel');
                    if (panel === 'usage' || panel === 'analytics') refreshUsageStats();
                }, true);
            }
        }
        })();

        /**
         * Public hooks for js/voice.js (Section 11).
         *
         * The voice module owns the microphone, the speech engine and the
         * overlays, but it must not re-implement sending a message or opening a
         * thread. These four functions are the seam: the module can hand a
         * transcript to the real composer and put an audio-tool result into the
         * real conversation without knowing how either works.
         */
        window.ChatBotChat = window.ChatBotChat || {};
        window.ChatBotChat.activeConversationId = function () { return activeConversationId; };
        window.ChatBotChat.sendText = function (text) {
            if (typeof text !== 'string' || text.trim() === '') return false;
            chatInput.value = text;
            chatInput.dispatchEvent(new Event('input', { bubbles: true }));
            sendMessage(text);
            return true;
        };
        window.ChatBotChat.loadConversation = function (id) {
            if (!id) return Promise.resolve();
            return loadConversation(id);
        };
        window.ChatBotChat.appendVoiceResult = function (text) {
            if (typeof text !== 'string' || text.trim() === '') return false;
            welcomeScreen.style.display = 'none';
            messagesWrapper.classList.add('visible');
            chatStarted = true;
            addMessage('assistant', text);
            scrollToBottom(true);
            return true;
        };


        const select = document.getElementById("languageSelect");
const SOURCE_LANG = "en"; // bahasa asli konten yang kamu tulis di HTML
const CACHE_KEY = "translationCache";
const PREF_KEY = "preferredLanguage";

// Nilai <option> di dropdown adalah nama tampilan ("Auto-detect", "Bahasa Indonesia", ...),
// sedangkan API translate butuh kode ("auto", "id", ...). Petakan di sini agar tidak
// pernah terkirim nilai mentah seperti "Auto-detect" ke API (itu yang meracuni seluruh UI).
const LANG_CODE_MAP = {
  "auto": "auto", "Auto-detect": "auto",
  "en": "en", "English (US)": "en",
  "id": "id", "Bahasa Indonesia": "id",
  "es": "es", "EspaÃƒÂ±ol": "es",
  "fr": "fr", "FranÃƒÂ§ais": "fr",
  "de": "de", "Deutsch": "de",
  "ja": "ja", "\u65e5\u672c\u8a9e": "ja"
};

// Ciri respons error MyMemory (dulu sempat ditulis ke seluruh UI + cache).
const TRANSLATION_ERROR_RE = /invalid target language|invalid email|query length limit|no translation/i;

function resolveTargetLang(value) {
  const code = LANG_CODE_MAP[(value || "").trim()] || "auto";
  return code === "auto" ? detectBrowserLang() : code;
}

function isBadTranslation(data, text) {
  if (!data || data.responseStatus !== 200) return true;
  const t = (data.responseData && data.responseData.translatedText) || "";
  if (!t || t.trim() === "") return true;
  return TRANSLATION_ERROR_RE.test(t);
}

// Hapus entri cache yang berisi pesan error (pemulihan otomatis untuk browser
// yang sudah terlanjur keracunan sebelum fix ini dipasang).
function purgeBadCache() {
  try {
    const cache = getCache();
    let dirty = false;
    Object.keys(cache).forEach(k => {
      if (typeof cache[k] !== "string" || TRANSLATION_ERROR_RE.test(cache[k])) {
        delete cache[k];
        dirty = true;
      }
    });
    if (dirty) saveCache(cache);
  } catch (err) {}
}

// simpan teks asli tiap elemen, sekali aja, sebelum ada perubahan apapun
function captureOriginalText() {
  document.querySelectorAll("[data-i18n]").forEach(el => {
    if (!el.dataset.original) {
      el.dataset.original = el.textContent.trim();
    }
  });
}

function getCache() {
  return JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
}
function saveCache(cache) {
  localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
}

function detectBrowserLang() {
  const supported = ["en", "id", "es", "fr", "de", "ja"];
  const nav = (navigator.language || "en").slice(0, 2);
  return supported.includes(nav) ? nav : "en";
}

async function translateText(text, targetLang) {
  if (targetLang === SOURCE_LANG) return text;

  const cache = getCache();
  const cacheKey = `${targetLang}:${text}`;
  if (cache[cacheKey]) {
    // Jangan pernah pakai cache yang ternyata pesan error.
    if (TRANSLATION_ERROR_RE.test(cache[cacheKey])) {
      delete cache[cacheKey];
      try { saveCache(cache); } catch (err) {}
    } else {
      return cache[cacheKey];
    }
  }

  try {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${SOURCE_LANG}|${targetLang}`;
    const res = await fetch(url);
    const data = await res.json();
    // Respons error API (status != 200 / pesan INVALID ...) jangan dipakai & jangan di-cache.
    if (isBadTranslation(data, text)) return text;
    const translated = data.responseData.translatedText;

    cache[cacheKey] = translated;
    saveCache(cache);
    return translated;
  } catch (err) {
    console.error("Translation failed:", err);
    return text; // fallback ke teks asli kalau API gagal
  }
}

async function applyLanguage(lang) {
  const targetLang = resolveTargetLang(lang);
  const nodes = document.querySelectorAll("[data-i18n]");

  document.body.style.opacity = "0.6"; // indikator loading ringan

  await Promise.all(
    Array.from(nodes).map(async el => {
      if (!el.dataset.original) return;
      const translated = await translateText(el.dataset.original, targetLang);
      el.textContent = translated;
    })
  );

  document.documentElement.setAttribute("lang", targetLang);
  document.body.style.opacity = "1";
}

function initLanguage() {
  captureOriginalText();
  purgeBadCache();
  let saved = null;
  try {
    saved = localStorage.getItem(PREF_KEY) || "auto";
  } catch (err) {
    saved = "auto";
  }
  if (!LANG_CODE_MAP[(saved || "").trim()]) saved = "auto";
  if (select) {
    const hasOption = Array.from(select.options).some(o => o.value === saved);
    if (hasOption) select.value = saved;
  }
  applyLanguage(saved);
}

if (select) {
  select.addEventListener("change", (e) => {
    const value = e.target.value;
    try {
      localStorage.setItem(PREF_KEY, value);
    } catch (err) {}
    applyLanguage(value);
  });
}

initLanguage();

// ====== Custom dropdown enhancer ======
// Mengubah <select class="custom-select"> jadi dropdown custom bergaya gambar,
// tanpa mengubah value/behavior JS lama (i18n, dsb) - select asli tetap disinkronkan.

function enhanceSelect(select) {
  const wrapper = select.closest('.select-wrapper');
  if (!wrapper || wrapper.dataset.enhanced) return;
  wrapper.dataset.enhanced = "true";

  const options = Array.from(select.options);

  // Trigger button
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'dd-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  const valueSpan = document.createElement('span');
  valueSpan.className = 'select-value';

  const arrow = document.createElement('i');
  arrow.className = 'fa-solid fa-chevron-down select-arrow';

  trigger.appendChild(valueSpan);
  trigger.appendChild(arrow);

  // Menu
  const menu = document.createElement('ul');
  menu.className = 'dd-menu';
  menu.setAttribute('role', 'listbox');

  function renderMenu() {
    menu.innerHTML = '';
    options.forEach(opt => {
      const li = document.createElement('li');
      li.className = 'dd-option';
      li.setAttribute('role', 'option');
      li.dataset.value = opt.value;
      li.setAttribute('aria-selected', opt.value === select.value ? 'true' : 'false');

      const label = document.createElement('span');
      label.textContent = opt.textContent;

      const check = document.createElement('i');
      check.className = 'fa-solid fa-check check';

      li.appendChild(label);
      li.appendChild(check);
      menu.appendChild(li);
    });
  }

  function setValue(value, { silent = false } = {}) {
    select.value = value;
    const selectedOpt = options.find(o => o.value === value);
    valueSpan.textContent = selectedOpt ? selectedOpt.textContent : '';
    menu.querySelectorAll('.dd-option').forEach(li => {
      li.setAttribute('aria-selected', li.dataset.value === value ? 'true' : 'false');
    });
    if (!silent) {
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function openMenu() {
    wrapper.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
  }
  function closeMenu() {
    wrapper.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
  }

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    document.querySelectorAll('.select-wrapper.open').forEach(w => {
      if (w !== wrapper) w.classList.remove('open');
    });
    wrapper.classList.contains('open') ? closeMenu() : openMenu();
  });

  menu.addEventListener('click', (e) => {
    const li = e.target.closest('.dd-option');
    if (!li) return;
    setValue(li.dataset.value);
    closeMenu();
    trigger.focus();
  });

  // Keyboard support dasar
  trigger.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
      e.preventDefault();
      openMenu();
      menu.querySelector('.dd-option')?.focus();
    }
  });
  menu.setAttribute('tabindex', '-1');
  menu.addEventListener('keydown', (e) => {
    const items = Array.from(menu.querySelectorAll('.dd-option'));
    const idx = items.findIndex(i => i === document.activeElement);
    if (e.key === 'Escape') { closeMenu(); trigger.focus(); }
    if (e.key === 'ArrowDown') { e.preventDefault(); (items[idx + 1] || items[0]).focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); (items[idx - 1] || items[items.length - 1]).focus(); }
    if (e.key === 'Enter') { document.activeElement.click(); }
  });
  menu.querySelectorAll('.dd-option').forEach(li => li.tabIndex = -1);

  document.addEventListener('click', (e) => {
    if (!wrapper.contains(e.target)) closeMenu();
  });

  renderMenu();
  setValue(select.value, { silent: true });

  wrapper.appendChild(trigger);
  wrapper.appendChild(menu);
}

function enhanceAllSelects() {
  document.querySelectorAll('select.custom-select').forEach(enhanceSelect);
}

document.addEventListener('DOMContentLoaded', enhanceAllSelects);

function initSettingsMenu() {
  const items = document.querySelectorAll('#settingsMenuList .settings-menu-item');
  const panels = document.querySelectorAll('#settingsPanels .settings-panel');

  items.forEach(item => {
    item.addEventListener('click', () => {
      const target = item.dataset.panel;

      items.forEach(i => i.classList.remove('active'));
      item.classList.add('active');

      panels.forEach(panel => {
        panel.classList.toggle('active', panel.dataset.panel === target);
      });
    });
  });
}

document.addEventListener('DOMContentLoaded', initSettingsMenu);

