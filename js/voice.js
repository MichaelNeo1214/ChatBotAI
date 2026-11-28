/**
 * Voice chat and audio (Section 11).
 *
 * Two audio paths, one UI:
 *
 *   1. Server: /api/voice/* transcribes, speaks and runs audio tools through a
 *      configured provider. When the deployment has a key, or the signed-in
 *      account stored one, this is used automatically.
 *   2. Browser: the Web Speech API (`SpeechRecognition`, `speechSynthesis`).
 *      It needs no key, so every control keeps working on a fresh clone.
 *
 * The module probes /api/voice/capabilities once and decides per operation, so
 * a provider that transcribes but cannot speak (Groq) still gets server
 * transcription while read-aloud stays local.
 *
 * Interactions with the rest of the app go through four hooks exposed by
 * js/script.js as `window.ChatBotChat`: sendText, activeConversationId,
 * loadConversation and appendVoiceResult. Nothing here reaches into the chat
 * module's internals.
 */
(function (global) {
    'use strict';

    if (!global.document) return;

    var doc = global.document;
    var API = '/api';
    var settings = global.ChatBotSettings || null;
    var synth = global.speechSynthesis || null;

    var state = {
        supported: !!synth && typeof global.SpeechSynthesisUtterance === 'function',
        voices: [],
        current: null,
        caps: null,
        capsPromise: null,

        recording: false,
        recorder: null,
        recorderStream: null,
        chunks: [],
        recordStartedAt: 0,
        recorderTimer: null,
        recorderPurpose: 'preview',
        audioCtx: null,
        vadTimer: null,
        vadSpoke: false,
        vadLastVoice: 0,

        recognition: null,
        finalTranscript: '',

        previewUrl: '',
        audio: null,
        speakingText: '',
        lastText: '',
        paused: false,
        requestToken: 0,

        historyOpen: false,
        history: [],

        toolFile: null,
        toolBlob: null,
        toolRecorder: null,
        toolStream: null,
        toolUrl: '',
        toolRecording: false,

        live: {
            open: false,
            listening: false,
            busy: false,
            muted: false,
            vad: true,
            controller: null,
            conversationId: null,
            finalText: '',
            entries: 0
        }
    };

    function byId(id) { return doc.getElementById(id); }

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function pref(key, fallback) {
        try {
            var value = global.localStorage.getItem('cbai.' + key);
            return value === null ? fallback : value;
        } catch (e) {
            return fallback;
        }
    }

    function setPref(key, value) {
        try { global.localStorage.setItem('cbai.' + key, String(value)); } catch (e) { /* storage may be blocked */ }
    }

    function currentLanguage() {
        return pref('voiceLanguage', 'en');
    }

    function currentSpeed() {
        var rate = settings ? settings.get('ttsRate') : 1;
        return (typeof rate === 'number' && isFinite(rate)) ? rate : 1;
    }

    function currentVoice() {
        var chosen = settings ? settings.get('ttsVoice') : '';
        if (chosen) return chosen;
        return state.caps && state.caps.defaultVoice ? state.caps.defaultVoice : 'alloy';
    }

    function activeConversationId() {
        return (global.ChatBotChat && typeof global.ChatBotChat.activeConversationId === 'function')
            ? global.ChatBotChat.activeConversationId()
            : null;
    }

    function notify(message, type) {
        if (global.ChatBotUI && typeof global.ChatBotUI.toast === 'function') {
            global.ChatBotUI.toast(message, type ? { type: type } : undefined);
            return;
        }
        var note = byId('voiceSupportNote');
        if (note) note.textContent = message;
    }

    /* ---------------------------------------------------------------- *
     * Capabilities
     * ---------------------------------------------------------------- */

    function refreshCapabilities() {
        if (state.capsPromise) return state.capsPromise;
        state.capsPromise = fetch(API + '/voice/capabilities', { credentials: 'same-origin' })
            .then(function (response) { return response.ok ? response.json() : null; })
            .then(function (caps) {
                state.caps = caps;
                paintSupport();
                return caps;
            })
            .catch(function () {
                state.caps = null;
                paintSupport();
                return null;
            })
            .then(function (caps) {
                // A later sign-in can add a stored audio key, so the probe is
                // allowed to run again after a short delay instead of caching
                // "no provider" for the whole session.
                global.setTimeout(function () { state.capsPromise = null; }, 30_000);
                return caps;
            });
        return state.capsPromise;
    }

    /** True when the server can run this audio operation for this caller. */
    function serverMode(operation) {
        var caps = state.caps;
        if (!caps || caps.available !== true) return false;
        if (operation === 'speech' && !(caps.supports && caps.supports.speech)) return false;
        if (operation === 'transcription' && !(caps.supports && caps.supports.transcription)) return false;
        if (caps.mode === 'mock') return true;
        if (caps.platformKeyConfigured === true) return true;
        return Array.isArray(caps.byokAudioProviders) && caps.byokAudioProviders.length > 0;
    }

    function hasRecorder() {
        return !!(global.MediaRecorder && global.navigator && global.navigator.mediaDevices
            && typeof global.navigator.mediaDevices.getUserMedia === 'function');
    }

    function recognitionCtor() {
        return global.SpeechRecognition || global.webkitSpeechRecognition || null;
    }

    function paintSupport() {
        var note = byId('voiceSupportNote');
        if (note) {
            if (!state.caps) {
                note.textContent = 'Voice capabilities could not be loaded. The browser voice and microphone still work where supported.';
            } else if (state.caps.mode === 'mock') {
                note.textContent = 'Offline audio adapter active: transcripts and speech are generated locally.';
            } else if (serverMode('speech') || serverMode('transcription')) {
                note.textContent = 'Audio provider connected: ' + (state.caps.provider || 'server') + '.';
            } else {
                note.textContent = 'No audio key is configured, so the browser speech engine handles voice.';
            }
        }

        var pick = byId('voicePick');
        if (pick && state.caps && Array.isArray(state.caps.voices)) {
            var saved = settings ? settings.get('ttsVoice') : '';
            pick.innerHTML = '';
            var auto = doc.createElement('option');
            auto.value = '';
            auto.textContent = 'Auto';
            pick.appendChild(auto);
            state.caps.voices.forEach(function (voice) {
                var option = doc.createElement('option');
                option.value = voice;
                option.textContent = voice;
                pick.appendChild(option);
            });
            pick.value = saved || '';
            if (pick.dataset.voiceWired !== 'true') {
                pick.dataset.voiceWired = 'true';
                pick.addEventListener('change', function () {
                    if (settings) settings.set({ ttsVoice: pick.value });
                    restartIfPlaying();
                });
            }
        }
    }

    /* ---------------------------------------------------------------- *
     * Speech text and browser synthesis
     * ---------------------------------------------------------------- */

    function refreshVoices() {
        if (!state.supported) return [];
        try {
            var list = synth.getVoices() || [];
            // Prefer English voices: the UI, and the model's output, are English.
            list.sort(function (a, b) {
                var ae = /^en/i.test(a.lang || '') ? 0 : 1;
                var be = /^en/i.test(b.lang || '') ? 0 : 1;
                if (ae !== be) return ae - be;
                return String(a.name).localeCompare(String(b.name));
            });
            state.voices = list;
        } catch (e) {
            state.voices = [];
        }
        notifyVoices();
        return state.voices;
    }

    function notifyVoices() {
        try {
            global.dispatchEvent(new CustomEvent('chatbot:voices', { detail: state.voices }));
        } catch (e) { /* no CustomEvent in this environment */ }
    }

    /** Resolves the configured voice name to a real browser voice, if it exists. */
    function resolveVoice() {
        var name = settings ? settings.get('ttsVoice') : '';
        if (!name) return null;
        var voices = state.voices.length ? state.voices : refreshVoices();
        for (var i = 0; i < voices.length; i++) {
            if (voices[i] && voices[i].name === name) return voices[i];
        }
        return null;
    }

    function speechText(text) {
        return String(text == null ? '' : text)
            // Inline code markers and fenced fences read badly aloud.
            .replace(/```[\s\S]*?```/g, ' code block ')
            .replace(/```/g, ' ')
            .replace(/`([^`]+)`/g, '$1')
            // Headings, emphasis and list bullets are visual, not phonetic.
            .replace(/^#{1,6}\s+/gm, '')
            .replace(/^\s*>\s?/gm, '')
            .replace(/^\s*[-*+]\s+/gm, '')
            .replace(/^\s*\d+\.\s+/gm, '')
            .replace(/(\*\*|__|\*|_)/g, '')
            .replace(/\|/g, ' ')
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
            .replace(/\s+/g, ' ')
            .trim();
    }

    /* ---------------------------------------------------------------- *
     * Player: pause / resume / stop / speed / history
     * ---------------------------------------------------------------- */

    function showPlayer(label) {
        var player = byId('voicePlayer');
        var text = byId('voicePlayerLabel');
        if (player) player.hidden = false;
        if (text) text.textContent = label || 'Read aloud';
    }

    function hidePlayer() {
        var player = byId('voicePlayer');
        if (player) player.hidden = true;
    }

    function paintPause() {
        var pause = byId('voicePause');
        if (!pause) return;
        var paused = state.audio ? state.audio.paused : !!(synth && synth.paused);
        pause.setAttribute('aria-pressed', paused ? 'true' : 'false');
        pause.setAttribute('aria-label', paused ? 'Resume reading' : 'Pause reading');
        pause.textContent = paused ? 'Resume' : 'Pause';
    }

    function stopReadAloud() {
        state.requestToken += 1;
        if (state.audio) {
            try {
                state.audio.pause();
                state.audio.src = '';
            } catch (e) { /* already detached */ }
            state.audio = null;
        }
        if (synth) {
            try { synth.cancel(); } catch (e) { /* nothing queued */ }
        }
        state.current = null;
        state.paused = false;
        state.speakingText = '';
        hidePlayer();
        paint();
        paintPause();
    }

    function togglePause() {
        if (state.audio) {
            if (state.audio.paused) {
                var playing = state.audio.play();
                if (playing && typeof playing.catch === 'function') playing.catch(function () { /* autoplay blocked */ });
            } else {
                state.audio.pause();
            }
            paintPause();
            return;
        }
        if (!synth) return;
        try {
            if (synth.paused) synth.resume();
            else if (synth.speaking) synth.pause();
        } catch (e) { /* engine has no pause */ }
        paintPause();
    }

    function restartIfPlaying() {
        if (state.lastText !== '' && (state.audio || (synth && synth.speaking))) {
            readAloud(state.lastText);
        }
    }

    function playServerAudio(dataUrl, meta) {
        stopBrowserAudioOnly();
        var audio = new global.Audio(dataUrl);
        state.audio = audio;
        state.paused = false;
        showPlayer(meta && meta.voice ? 'Read aloud · ' + meta.voice : 'Read aloud');

        audio.addEventListener('ended', function () {
            state.audio = null;
            state.speakingText = '';
            hidePlayer();
            paint();
        });
        audio.addEventListener('error', function () {
            state.audio = null;
            state.speakingText = '';
            hidePlayer();
            paint();
            notify('The generated audio could not be played.', 'error');
        });

        var playing = audio.play();
        if (playing && typeof playing.catch === 'function') {
            playing.catch(function () {
                // Autoplay is blocked until the page has been interacted with;
                // the click that produced this clip usually counts, but a
                // browser that disagrees still gets a usable player bar.
                notify('Press play again to start the audio.', 'error');
            });
        }
        paintPause();
    }

    function stopBrowserAudioOnly() {
        if (synth) {
            try { synth.cancel(); } catch (e) { /* nothing queued */ }
        }
        state.current = null;
    }

    function speakWithSynth(text, onEnd) {
        var spoken = speechText(text);
        if (spoken === '' || !state.supported) return false;

        try {
            stopBrowserAudioOnly();
            var utterance = new global.SpeechSynthesisUtterance(spoken);
            var voice = resolveVoice();
            if (voice) utterance.voice = voice;
            var rate = currentSpeed();
            utterance.rate = (typeof rate === 'number' && isFinite(rate)) ? rate : 1;
            utterance.lang = voice && voice.lang ? voice.lang : currentLanguage();
            utterance.onend = function () {
                state.current = null;
                state.speakingText = '';
                hidePlayer();
                paint();
                if (typeof onEnd === 'function') onEnd();
            };
            utterance.onerror = function () {
                state.current = null;
                state.speakingText = '';
                hidePlayer();
                paint();
                if (typeof onEnd === 'function') onEnd();
            };
            state.current = spoken;
            showPlayer('Read aloud · browser voice');
            synth.speak(utterance);
            paint();
            paintPause();
            return true;
        } catch (e) {
            state.current = null;
            hidePlayer();
            paint();
            return false;
        }
    }

    /** Reads one message aloud, preferring the server voice when available. */
    function readAloud(text, button) {
        var clean = speechText(text);
        if (clean === '') return false;
        stopReadAloud();

        state.speakingText = String(text == null ? '' : text);
        state.lastText = String(text == null ? '' : text);
        state.requestToken += 1;
        var token = state.requestToken;

        if (!serverMode('speech')) {
            if (speakWithSynth(text)) return true;
            notify('This browser has no speech synthesiser, and no audio provider is configured.', 'error');
            return false;
        }

        showPlayer('Preparing audio…');
        paint();
        fetch(API + '/voice/speak', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                text: clean,
                voice: currentVoice(),
                language: currentLanguage(),
                speed: currentSpeed(),
                ...(activeConversationId() ? { conversationId: activeConversationId() } : {}),
                ...(button && button.closest('.message') && button.closest('.message').__clientId
                    ? { messageId: button.closest('.message').__clientId }
                    : {})
            })
        })
            .then(function (response) {
                return response.json().then(function (body) {
                    if (!response.ok) {
                        var message = body && body.error ? body.error.message : 'Read aloud failed';
                        throw new Error(message);
                    }
                    return body;
                });
            })
            .then(function (body) {
                if (token !== state.requestToken) return;
                if (state.lastText !== '' && text !== state.lastText) return;
                playServerAudio(body.audio.dataUrl, body);
            })
            .catch(function (error) {
                if (token !== state.requestToken) return;
                if (speakWithSynth(text)) return;
                notify(error && error.message ? error.message : 'Read aloud failed.', 'error');
                hidePlayer();
            });

        return true;
    }

    /** Legacy entry kept for callers that only need browser speech. */
    function speak(text, onEnd) {
        if (serverMode('speech')) return readAloud(text);
        var started = speakWithSynth(text);
        if (started && typeof onEnd === 'function') {
            var timer = global.setInterval(function () {
                if (!synth || !synth.speaking) {
                    global.clearInterval(timer);
                    onEnd();
                }
            }, 250);
        }
        return started;
    }

    function stop() {
        stopReadAloud();
        stopRecording();
        stopLiveAudio();
    }

    var paint = (function () {
        var queued = null;
        return function () {
            // Batched so a rapid toggle() cannot interleave DOM writes.
            if (queued) return;
            queued = global.requestAnimationFrame(function () {
                queued = null;
                var nodes = doc.querySelectorAll('[data-tts-toggle]');
                for (var i = 0; i < nodes.length; i++) {
                    var btn = nodes[i];
                    var target = btn.getAttribute('data-tts-text') || '';
                    var speaking = state.current !== null && state.current === speechText(target);
                    btn.classList.toggle('is-speaking', speaking);
                    btn.setAttribute('aria-pressed', speaking ? 'true' : 'false');
                    btn.setAttribute('aria-label', speaking ? 'Stop reading aloud' : 'Read aloud');
                }
            });
        };
    })();

    /** Wire a button so it toggles playback for its own message. */
    function attach(button) {
        if (!button || button.dataset.ttsWired === 'true') return;
        button.dataset.ttsWired = 'true';
        button.setAttribute('aria-pressed', 'false');
        button.addEventListener('click', function () {
            var text = button.getAttribute('data-tts-text') || '';
            var busy = state.audio || state.current !== null || (synth && synth.speaking);
            if (state.speakingText !== '' && state.speakingText === text && busy) {
                stopReadAloud();
            } else {
                readAloud(text, button);
            }
        });
    }

    /* ---------------------------------------------------------------- *
     * Playback history
     * ---------------------------------------------------------------- */

    function historyElements() {
        return {
            panel: byId('voiceHistoryPanel'),
            list: byId('voiceHistoryList'),
            empty: byId('voiceHistoryEmpty'),
            open: byId('voiceHistoryOpen')
        };
    }

    function renderHistory(items) {
        var el = historyElements();
        state.history = Array.isArray(items) ? items : [];
        if (!el.list) return;

        el.list.innerHTML = state.history.map(function (entry) {
            return '<li class="voice-history-item">'
                + '<div class="voice-history-text">' + esc(entry.text.length > 160 ? entry.text.slice(0, 157) + '…' : entry.text) + '</div>'
                + '<div class="voice-history-meta">' + esc(entry.voice) + ' · ' + esc(String(entry.speed)) + 'x · ' + esc(entry.language) + '</div>'
                + '<div class="voice-history-actions">'
                + '<button type="button" class="btn voice-history-replay" data-history-replay="' + esc(entry.id) + '">Replay</button>'
                + '<button type="button" class="btn voice-history-remove" data-history-delete="' + esc(entry.id) + '" aria-label="Remove from history">Remove</button>'
                + '</div></li>';
        }).join('');

        if (el.empty) el.empty.hidden = state.history.length > 0;
        var clear = byId('voiceHistoryClear');
        if (clear) clear.disabled = state.history.length === 0;
    }

    function loadHistory() {
        return fetch(API + '/voice/playback-history', { credentials: 'same-origin' })
            .then(function (response) { return response.ok ? response.json() : { items: [] }; })
            .then(function (body) { renderHistory(body.items || []); })
            .catch(function () { renderHistory([]); });
    }

    function toggleHistory(force) {
        var el = historyElements();
        if (!el.panel) return;
        var open = typeof force === 'boolean' ? force : el.panel.hidden;
        el.panel.hidden = !open;
        state.historyOpen = open;
        if (el.open) el.open.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) loadHistory();
    }

    function replayHistory(id) {
        fetch(API + '/voice/playback-history/' + encodeURIComponent(id) + '/replay', {
            method: 'POST',
            credentials: 'same-origin'
        })
            .then(function (response) {
                return response.json().then(function (body) {
                    if (!response.ok) throw new Error(body && body.error ? body.error.message : 'Replay failed');
                    return body;
                });
            })
            .then(function (body) {
                state.lastText = body.text || '';
                state.speakingText = body.text || '';
                playServerAudio(body.audio.dataUrl, body);
            })
            .catch(function (error) { notify(error.message || 'Replay failed', 'error'); });
    }

    function removeHistory(id) {
        fetch(API + '/voice/playback-history/' + encodeURIComponent(id), {
            method: 'DELETE',
            credentials: 'same-origin'
        }).then(function () { loadHistory(); }).catch(function () { /* nothing else to do */ });
    }

    function clearHistory() {
        fetch(API + '/voice/playback-history', {
            method: 'DELETE',
            credentials: 'same-origin'
        }).then(function () { loadHistory(); }).catch(function () { /* nothing else to do */ });
    }

    /* ---------------------------------------------------------------- *
     * Recording, VAD and the transcript preview
     * ---------------------------------------------------------------- */

    function showPreview(statusText) {
        var bar = byId('voicePreviewBar');
        if (bar) bar.hidden = false;
        setPreviewStatus(statusText || 'Listening…');
    }

    function setPreviewStatus(text) {
        var node = byId('voicePreviewStatus');
        if (node) node.textContent = text;
    }

    function setTranscript(text, language) {
        var input = byId('voiceTranscriptInput');
        if (input) {
            input.value = text;
            input.focus();
            try { input.setSelectionRange(text.length, text.length); } catch (e) { /* input may not be focused yet */ }
        }
        setPreviewStatus(text ? 'Review the transcript, then send.' : 'No speech detected. Try again.');
        state.finalTranscript = text;
    }

    function setMicPressed(pressed) {
        var mic = byId('btnMic');
        if (!mic) return;
        mic.setAttribute('aria-pressed', pressed ? 'true' : 'false');
        mic.setAttribute('aria-label', pressed ? 'Stop voice input' : 'Start voice input');
        mic.classList.toggle('is-recording', pressed);
    }

    function startRecognition(forLive) {
        var Recognition = recognitionCtor();
        if (!Recognition) return false;

        var recognition = new Recognition();
        state.recognition = recognition;
        recognition.lang = currentLanguage();
        recognition.continuous = forLive === true;
        recognition.interimResults = true;

        var accumulated = forLive === true ? '' : state.finalTranscript;

        recognition.onresult = function (event) {
            var interim = '';
            for (var i = event.resultIndex; i < event.results.length; i += 1) {
                var result = event.results[i];
                var text = result[0] && result[0].transcript ? result[0].transcript : '';
                if (result.isFinal) accumulated += text + ' ';
                else interim += text;
            }

            if (forLive === true) {
                renderLiveTranscript(accumulated, interim);
                // Barge-in: any words while the assistant is speaking stop it.
                if ((state.live.busy || state.audio) && state.live.vad && (interim || accumulated.trim() !== '')) {
                    interruptLive();
                }
            } else {
                setTranscript(interim || accumulated, currentLanguage());
            }
        };

        recognition.onerror = function (event) {
            if (event && event.error === 'not-allowed') {
                setPreviewStatus('Microphone access was blocked.');
                notify('Allow microphone access to use voice input.', 'error');
            } else if (event && event.error === 'no-speech') {
                setPreviewStatus('No speech detected. Try again.');
            }
        };

        recognition.onend = function () {
            state.recognition = null;
            if (forLive === true) {
                state.live.listening = false;
                if (state.live.open && state.live.vad && !state.live.busy) {
                    var text = accumulated.trim();
                    if (text !== '') sendLiveTurn(text);
                }
                return;
            }
            state.recording = false;
            setMicPressed(false);
            if (accumulated.trim() !== '') setTranscript(accumulated.trim(), null);
            else setPreviewStatus('No speech detected. Try again.');
        };

        try {
            recognition.start();
            if (forLive !== true) {
                state.recording = true;
                setMicPressed(true);
            }
            return true;
        } catch (e) {
            state.recognition = null;
            return false;
        }
    }

    function pickRecorderMime() {
        var candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
        if (!global.MediaRecorder || typeof global.MediaRecorder.isTypeSupported !== 'function') return '';
        for (var i = 0; i < candidates.length; i += 1) {
            if (global.MediaRecorder.isTypeSupported(candidates[i])) return candidates[i];
        }
        return '';
    }

    function stopMediaStream(stream) {
        if (!stream) return;
        try {
            stream.getTracks().forEach(function (track) { track.stop(); });
        } catch (e) { /* already stopped */ }
    }

    function startVad(stream) {
        if (!state.caps || serverMode('transcription') !== true) return;
        if (pref('voiceVad', '1') !== '1') return;
        var Ctx = global.AudioContext || global.webkitAudioContext;
        if (!Ctx) return;

        try {
            state.audioCtx = new Ctx();
            var source = state.audioCtx.createMediaStreamSource(stream);
            var analyser = state.audioCtx.createAnalyser();
            analyser.fftSize = 1024;
            source.connect(analyser);
            var buffer = new Uint8Array(analyser.fftSize);
            state.vadSpoke = false;
            state.vadLastVoice = Date.now();

            state.vadTimer = global.setInterval(function () {
                analyser.getByteTimeDomainData(buffer);
                var peak = 0;
                for (var i = 0; i < buffer.length; i += 1) {
                    var deviation = Math.abs(buffer[i] - 128);
                    if (deviation > peak) peak = deviation;
                }
                var now = Date.now();
                if (peak > 12) {
                    state.vadSpoke = true;
                    state.vadLastVoice = now;
                } else if (state.vadSpoke && now - state.vadLastVoice > 1200) {
                    state.vadSpoke = false;
                    stopRecording();
                }
            }, 120);
        } catch (e) {
            state.audioCtx = null;
        }
    }

    function stopVad() {
        if (state.vadTimer) {
            global.clearInterval(state.vadTimer);
            state.vadTimer = null;
        }
        if (state.audioCtx) {
            try { state.audioCtx.close(); } catch (e) { /* already closed */ }
            state.audioCtx = null;
        }
    }

    function startMediaRecorder(purpose) {
        if (!hasRecorder()) return false;
        state.recorderPurpose = purpose === 'live' ? 'live' : 'preview';
        setPreviewStatus(state.recorderPurpose === 'live' ? 'Listening…' : 'Requesting microphone…');

        global.navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
            state.recorderStream = stream;
            var mimeType = pickRecorderMime();
            var recorder;
            try {
                recorder = mimeType ? new global.MediaRecorder(stream, { mimeType: mimeType }) : new global.MediaRecorder(stream);
            } catch (e) {
                stopMediaStream(stream);
                setPreviewStatus('This browser cannot record audio.');
                return;
            }

            state.recorder = recorder;
            state.chunks = [];
            state.recording = true;
            state.recordStartedAt = Date.now();
            setMicPressed(true);
            showPreview('Listening…');
            startVad(stream);

            recorder.addEventListener('dataavailable', function (event) {
                if (event.data && event.data.size > 0) state.chunks.push(event.data);
            });

            recorder.addEventListener('stop', function () {
                var type = recorder.mimeType || mimeType || 'audio/webm';
                var blob = new global.Blob(state.chunks, { type: type });
                state.chunks = [];
                stopVad();
                stopMediaStream(state.recorderStream);
                state.recorderStream = null;
                state.recorder = null;
                if (blob.size === 0) {
                    if (state.recorderPurpose === 'live') {
                        state.live.listening = false;
                        setLiveState('idle', 'No speech detected. Tap the microphone to try again.');
                    } else {
                        setPreviewStatus('No audio was captured. Try again.');
                    }
                    return;
                }
                if (state.recorderPurpose === 'live') transcribeForLive(blob);
                else handleRecording(blob);
            });

            recorder.start(250);
        }).catch(function () {
            setPreviewStatus('Microphone access was blocked.');
            notify('Allow microphone access to use voice input.', 'error');
            state.recording = false;
            setMicPressed(false);
        });
        return true;
    }

    function stopRecording() {
        if (state.recognition) {
            try { state.recognition.stop(); } catch (e) { /* already stopped */ }
        }
        if (state.recorder && state.recorder.state !== 'inactive') {
            try { state.recorder.stop(); } catch (e) { /* already stopped */ }
        }
        stopVad();
        state.recording = false;
        setMicPressed(false);
    }

    function toggleRecording() {
        if (state.recording) {
            stopRecording();
            return;
        }
        refreshCapabilities().then(function () {
            showPreview('Listening…');
            state.finalTranscript = '';
            var input = byId('voiceTranscriptInput');
            if (input) input.value = '';
            if (serverMode('transcription') && hasRecorder()) {
                if (!startMediaRecorder()) setPreviewStatus('Recording is unavailable in this browser.');
            } else if (!startRecognition(false)) {
                setPreviewStatus('This browser has no speech recognition. Upload an audio file instead.');
            }
        });
    }

    function blobToBase64(blob) {
        return new Promise(function (resolve, reject) {
            var reader = new global.FileReader();
            reader.onload = function () {
                var result = String(reader.result || '');
                resolve(result.indexOf(',') >= 0 ? result.slice(result.indexOf(',') + 1) : result);
            };
            reader.onerror = function () { reject(new Error('Could not read the recording.')); };
            reader.readAsDataURL(blob);
        });
    }

    function extensionFor(type) {
        if (/mp4|m4a/.test(type)) return 'm4a';
        if (/ogg/.test(type)) return 'ogg';
        if (/wav/.test(type)) return 'wav';
        if (/mpeg|mp3/.test(type)) return 'mp3';
        return 'webm';
    }

    function attachAudioPreview(blob, label) {
        var wrap = byId('voiceAttachment');
        var audio = byId('voiceAttachmentAudio');
        var name = byId('voiceAttachmentName');
        if (!wrap || !audio) return;
        if (state.previewUrl) {
            try { global.URL.revokeObjectURL(state.previewUrl); } catch (e) { /* already revoked */ }
        }
        state.previewUrl = global.URL.createObjectURL(blob);
        audio.src = state.previewUrl;
        if (name) name.textContent = label || 'Recording';
        wrap.hidden = false;
    }

    function handleRecording(blob) {
        attachAudioPreview(blob, 'Recording ready');
        setPreviewStatus('Transcribing…');
        transcribeBlob(blob);
    }

    function transcribeBlob(blob) {
        blobToBase64(blob).then(function (base64) {
            return fetch(API + '/voice/transcribe', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    audio: base64,
                    mimeType: blob.type || 'audio/webm',
                    filename: 'recording.' + extensionFor(blob.type || ''),
                    durationMs: state.recordStartedAt ? Math.max(0, Date.now() - state.recordStartedAt) : 0
                })
            });
        }).then(function (response) {
            return response.json().then(function (body) {
                if (!response.ok) throw new Error(body && body.error ? body.error.message : 'Transcription failed');
                return body;
            });
        }).then(function (body) {
            setTranscript(body.transcript || '', body.language);
        }).catch(function (error) {
            setPreviewStatus(error.message || 'Transcription failed.');
        });
    }

    /** Server-transcribed live utterance: feed the text straight into a turn. */
    function transcribeForLive(blob) {
        setLiveState('thinking', 'Transcribing…');
        blobToBase64(blob).then(function (base64) {
            return fetch(API + '/voice/transcribe', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    audio: base64,
                    mimeType: blob.type || 'audio/webm',
                    filename: 'live.' + extensionFor(blob.type || '')
                })
            });
        }).then(function (response) {
            return response.json().then(function (body) {
                if (!response.ok) throw new Error(body && body.error ? body.error.message : 'Transcription failed');
                return body;
            });
        }).then(function (body) {
            state.live.listening = false;
            sendLiveTurn(body.transcript || '');
        }).catch(function (error) {
            state.live.listening = false;
            setLiveState('idle', error.message || 'Transcription failed.');
        });
    }

    function sendPreviewTranscript() {
        var input = byId('voiceTranscriptInput');
        var text = input && input.value ? input.value.trim() : '';
        if (text === '') {
            setPreviewStatus('Type or record something first.');
            return;
        }
        if (global.ChatBotChat && typeof global.ChatBotChat.sendText === 'function') {
            global.ChatBotChat.sendText(text);
        } else {
            var composer = byId('chatInput');
            if (composer) {
                composer.value = text;
                composer.dispatchEvent(new Event('input', { bubbles: true }));
                var send = byId('btnSend');
                if (send) send.click();
            }
        }
        var bar = byId('voicePreviewBar');
        if (bar) bar.hidden = true;
        var name = byId('voiceAttachmentName');
        if (name && !byId('voiceAttachment').hidden) name.textContent = 'Sent audio';
    }

    function cancelPreview() {
        stopRecording();
        var bar = byId('voicePreviewBar');
        if (bar) bar.hidden = true;
        var input = byId('voiceTranscriptInput');
        if (input) input.value = '';
        state.finalTranscript = '';
        clearAttachment();
    }

    function clearAttachment() {
        var wrap = byId('voiceAttachment');
        var audio = byId('voiceAttachmentAudio');
        if (audio) {
            audio.pause();
            audio.removeAttribute('src');
            audio.load();
        }
        if (wrap) wrap.hidden = true;
        if (state.previewUrl) {
            try { global.URL.revokeObjectURL(state.previewUrl); } catch (e) { /* already revoked */ }
            state.previewUrl = '';
        }
    }

    /* ---------------------------------------------------------------- *
     * Live voice conversation
     * ---------------------------------------------------------------- */

    function liveElements() {
        return {
            overlay: byId('liveVoiceOverlay'),
            status: byId('liveVoiceStatus'),
            indicator: byId('liveVoiceIndicator'),
            label: byId('liveVoiceIndicatorLabel'),
            transcript: byId('liveVoiceTranscript'),
            mic: byId('liveVoiceMic'),
            mute: byId('liveVoiceMute'),
            vad: byId('liveVoiceVad'),
            hint: byId('liveVoiceHint')
        };
    }

    function setLiveState(next, labelText) {
        var el = liveElements();
        if (el.indicator) el.indicator.setAttribute('data-state', next);
        if (el.label) el.label.textContent = labelText;
        if (el.status) el.status.textContent = next.charAt(0).toUpperCase() + next.slice(1);
        if (el.mic) {
            const listening = next === 'listening';
            el.mic.setAttribute('aria-pressed', listening ? 'true' : 'false');
            el.mic.setAttribute('aria-label', listening ? 'Stop listening' : 'Start listening');
        }
    }

    function appendLiveEntry(role, text) {
        var el = liveElements();
        if (!el.transcript) return;
        var line = doc.createElement('div');
        line.className = 'live-voice-line ' + role;
        line.innerHTML = '<span class="live-voice-who">' + (role === 'user' ? 'You' : 'Assistant') + '</span>'
            + '<span class="live-voice-said">' + esc(text) + '</span>';
        el.transcript.appendChild(line);
        el.transcript.scrollTop = el.transcript.scrollHeight;
        state.live.entries += 1;
    }

    function renderLiveTranscript(finalText, interim) {
        var el = liveElements();
        if (!el.transcript) return;
        var existing = byId('liveVoicePartial');
        if (!existing) {
            existing = doc.createElement('div');
            existing.id = 'liveVoicePartial';
            existing.className = 'live-voice-line user partial';
            el.transcript.appendChild(existing);
        }
        existing.textContent = (finalText || '') + (interim || '');
        el.transcript.scrollTop = el.transcript.scrollHeight;
    }

    function clearLivePartial() {
        var existing = byId('liveVoicePartial');
        if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    }

    function startLiveListening() {
        if (!state.live.open || state.live.muted || state.live.busy) return;
        if (state.live.listening) return;
        state.live.finalText = '';
        clearLivePartial();
        setLiveState('listening', 'Listening…');
        state.live.listening = true;

        if (recognitionCtor()) {
            if (!startRecognition(true)) {
                state.live.listening = false;
                setLiveState('idle', 'Speech recognition is unavailable in this browser.');
            }
            return;
        }

        if (!serverMode('transcription') || !hasRecorder()) {
            state.live.listening = false;
            setLiveState('idle', 'This browser cannot listen. Use text instead.');
            return;
        }

        // No Web Speech API: record one utterance and let the server transcribe it.
        if (!startMediaRecorder('live')) {
            state.live.listening = false;
            setLiveState('idle', 'Microphone access is unavailable.');
        }
    }

    function stopLiveListening() {
        state.live.listening = false;
        if (state.recognition) {
            try { state.recognition.stop(); } catch (e) { /* already stopped */ }
        }
        stopRecording();
    }

    function stopLiveAudio() {
        if (state.audio) {
            try {
                state.audio.pause();
                state.audio.src = '';
            } catch (e) { /* already detached */ }
            state.audio = null;
        }
        if (synth) {
            try { synth.cancel(); } catch (e) { /* nothing queued */ }
        }
    }

    function sendLiveTurn(text) {
        if (state.live.busy) return;
        var clean = String(text || '').trim();
        if (clean === '') return;

        clearLivePartial();
        appendLiveEntry('user', clean);
        state.live.finalText = '';
        state.live.busy = true;
        stopLiveListening();
        setLiveState('thinking', 'Thinking…');

        var controller = typeof global.AbortController === 'function' ? new global.AbortController() : null;
        state.live.controller = controller;

        fetch(API + '/voice/live-turn', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            ...(controller ? { signal: controller.signal } : {}),
            body: JSON.stringify({
                transcript: clean,
                language: currentLanguage(),
                voice: currentVoice(),
                speed: currentSpeed(),
                ...(activeConversationId() ? { conversationId: activeConversationId() } : {})
            })
        })
            .then(function (response) {
                return response.json().then(function (body) {
                    if (!response.ok) throw new Error(body && body.error ? body.error.message : 'Live turn failed');
                    return body;
                });
            })
            .then(function (body) {
                state.live.busy = false;
                state.live.controller = null;
                if (body.conversationId) state.live.conversationId = body.conversationId;
                appendLiveEntry('assistant', body.reply || '');
                setLiveState('speaking', 'Speaking…');

                var resume = function () {
                    if (!state.live.open) return;
                    setLiveState('listening', 'Listening…');
                    if (state.live.vad && !state.live.muted) startLiveListening();
                    else setLiveState('idle', 'Tap the microphone to speak');
                };

                if (body.audio && body.audio.dataUrl) {
                    playServerAudio(body.audio.dataUrl, body);
                    var audio = state.audio;
                    if (audio) audio.addEventListener('ended', resume);
                } else if (speakWithSynth(body.reply || '', resume)) {
                    // A provider that transcribes but cannot speak: the reply is
                    // read with the browser voice, so the conversation still
                    // sounds like a conversation.
                } else {
                    resume();
                }
            })
            .catch(function (error) {
                state.live.busy = false;
                state.live.controller = null;
                if (error && error.name === 'AbortError') return;
                setLiveState('idle', error && error.message ? error.message : 'Live turn failed.');
            });
    }

    function interruptLive() {
        if (state.live.controller) {
            try { state.live.controller.abort(); } catch (e) { /* already aborted */ }
            state.live.controller = null;
        }
        state.live.busy = false;
        stopLiveAudio();
        if (state.live.open) {
            setLiveState('listening', 'Interrupted — listening…');
            startLiveListening();
        }
    }

    function toggleLiveMute() {
        state.live.muted = !state.live.muted;
        var el = liveElements();
        if (el.mute) {
            el.mute.setAttribute('aria-pressed', state.live.muted ? 'true' : 'false');
            el.mute.setAttribute('aria-label', state.live.muted ? 'Unmute microphone' : 'Mute microphone');
            el.mute.textContent = state.live.muted ? 'Unmute' : 'Mute';
        }
        if (state.live.muted) {
            stopLiveListening();
            setLiveState('idle', 'Muted');
        } else {
            startLiveListening();
        }
    }

    function openLive() {
        var el = liveElements();
        if (!el.overlay) return;
        state.live.open = true;
        state.live.entries = 0;
        state.live.conversationId = activeConversationId();
        if (el.transcript) el.transcript.innerHTML = '';
        if (el.vad) el.vad.checked = state.live.vad;
        el.overlay.hidden = false;
        doc.body.classList.add('live-voice-active');
        setLiveState('idle', 'Tap the microphone to start');

        refreshCapabilities().then(function () {
            if (!recognitionCtor() && !serverMode('transcription')) {
                if (el.hint) el.hint.textContent = 'This browser cannot listen. Switch to text and type instead.';
                return;
            }
            startLiveListening();
        });
    }

    function closeLive() {
        var el = liveElements();
        state.live.open = false;
        stopLiveListening();
        interruptLive();
        stopLiveAudio();
        if (el.overlay) el.overlay.hidden = true;
        doc.body.classList.remove('live-voice-active');
    }

    function switchLiveToText() {
        var conversationId = state.live.conversationId;
        closeLive();
        if (conversationId && global.ChatBotChat && typeof global.ChatBotChat.loadConversation === 'function') {
            global.ChatBotChat.loadConversation(conversationId);
        }
        var composer = byId('chatInput');
        if (composer) composer.focus();
    }

    /* ---------------------------------------------------------------- *
     * Audio tools
     * ---------------------------------------------------------------- */

    function toolElements() {
        return {
            panel: byId('voiceToolsPanel'),
            operation: byId('voiceToolOperation'),
            language: byId('voiceToolLanguage'),
            file: byId('voiceToolFile'),
            audio: byId('voiceToolAudio'),
            status: byId('voiceToolStatus'),
            result: byId('voiceToolsResult'),
            record: byId('voiceToolRecord'),
            run: byId('voiceToolRun')
        };
    }

    function openTools() {
        var el = toolElements();
        if (!el.panel) return;
        el.panel.hidden = false;
        if (el.result) el.result.textContent = '';
        if (el.status) el.status.textContent = state.toolFile || state.toolBlob ? 'Audio ready' : 'No audio selected';
        if (el.language) el.language.value = currentLanguage();
    }

    function closeTools() {
        var el = toolElements();
        if (el.panel) el.panel.hidden = true;
        if (state.toolRecorder && state.toolRecorder.state !== 'inactive') {
            try { state.toolRecorder.stop(); } catch (e) { /* already stopped */ }
        }
        stopMediaStream(state.toolStream);
        state.toolStream = null;
        state.toolRecorder = null;
        state.toolRecording = false;
    }

    function setToolAudio(blob, name) {
        var el = toolElements();
        state.toolBlob = blob;
        state.toolFile = null;
        if (state.toolUrl) {
            try { global.URL.revokeObjectURL(state.toolUrl); } catch (e) { /* already revoked */ }
        }
        state.toolUrl = global.URL.createObjectURL(blob);
        if (el.audio) {
            el.audio.src = state.toolUrl;
            el.audio.hidden = false;
        }
        if (el.status) el.status.textContent = name || 'Recording ready';
        attachAudioPreview(blob, name || 'Recording');
    }

    function startToolRecording() {
        if (!hasRecorder()) {
            notify('Recording is unavailable in this browser.', 'error');
            return;
        }
        global.navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
            state.toolStream = stream;
            var mimeType = pickRecorderMime();
            var recorder = mimeType ? new global.MediaRecorder(stream, { mimeType: mimeType }) : new global.MediaRecorder(stream);
            state.toolRecorder = recorder;
            state.toolRecording = true;
            state.chunks = [];
            var el = toolElements();
            if (el.record) {
                el.record.setAttribute('aria-pressed', 'true');
                el.record.textContent = 'Stop';
            }
            if (el.status) el.status.textContent = 'Recording…';

            recorder.addEventListener('dataavailable', function (event) {
                if (event.data && event.data.size > 0) state.chunks.push(event.data);
            });
            recorder.addEventListener('stop', function () {
                var blob = new global.Blob(state.chunks, { type: recorder.mimeType || mimeType || 'audio/webm' });
                state.chunks = [];
                stopMediaStream(stream);
                state.toolStream = null;
                state.toolRecorder = null;
                state.toolRecording = false;
                if (el.record) {
                    el.record.setAttribute('aria-pressed', 'false');
                    el.record.textContent = 'Record';
                }
                if (blob.size > 0) setToolAudio(blob, 'Recording ready');
            });
            recorder.start(250);
        }).catch(function () {
            notify('Allow microphone access to record audio.', 'error');
        });
    }

    function toggleToolRecording() {
        if (state.toolRecording) {
            if (state.toolRecorder && state.toolRecorder.state !== 'inactive') state.toolRecorder.stop();
            return;
        }
        startToolRecording();
    }

    function toolLabel(operation) {
        return ({
            transcribe: 'Transcription',
            summarize: 'Summary',
            meeting_notes: 'Meeting notes',
            diarize: 'Speaker diarization',
            action_items: 'Action items',
            translate: 'Translation',
            podcast_summary: 'Podcast summary'
        })[operation] || operation;
    }

    function bulletList(items, emptyText) {
        if (!Array.isArray(items) || items.length === 0) return emptyText ? '\n' + emptyText + '\n' : '';
        return '\n' + items.map(function (item) { return '- ' + item; }).join('\n') + '\n';
    }

    function formatToolResult(operation, result) {
        if (!result || typeof result !== 'object') return String(result || '');

        if (operation === 'transcribe') return String(result.transcript || '');
        if (operation === 'summarize') {
            return String(result.summary || '') + bulletList(result.keyPoints);
        }
        if (operation === 'meeting_notes') {
            return '**' + String(result.title || 'Meeting notes') + '**\n\n'
                + '### Agenda\n' + bulletList(result.agenda, 'No agenda items found.')
                + '\n### Decisions\n' + bulletList(result.decisions, 'No decisions found.')
                + '\n### Attendees\n' + bulletList(result.attendees, 'No named attendees found.')
                + '\n### Notes\n' + bulletList(result.notes);
        }
        if (operation === 'diarize') {
            return '**' + String(result.speakerCount || 0) + ' speakers** (' + String(result.method || 'inferred') + ')\n\n'
                + (Array.isArray(result.speakers) ? result.speakers.map(function (line) {
                    var seconds = Math.round((line.startMs || 0) / 1000);
                    return '**' + String(line.speaker) + '** · ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') + '\n' + String(line.text);
                }).join('\n\n') : '');
        }
        if (operation === 'action_items') {
            if (!Array.isArray(result.items) || result.items.length === 0) return 'No action items found.';
            return result.items.map(function (item) {
                var meta = [item.owner ? 'Owner: ' + item.owner : '', item.deadline ? 'Due: ' + item.deadline : ''].filter(Boolean).join(' · ');
                return '- ' + String(item.task) + (meta ? ' _(' + meta + ')_' : '');
            }).join('\n');
        }
        if (operation === 'translate') {
            return String(result.translatedText || '') + (result.note ? '\n\n> ' + String(result.note) : '');
        }
        if (operation === 'podcast_summary') {
            return '### Key takeaways\n' + bulletList(result.takeaways)
                + '\n### Timestamps\n' + (Array.isArray(result.timestamps) ? result.timestamps.map(function (stamp) {
                    return '- **' + String(stamp.at) + '** ' + String(stamp.note);
                }).join('\n') : '');
        }
        return JSON.stringify(result, null, 2);
    }

    function runTool() {
        var el = toolElements();
        if (!el.operation) return;
        var operation = el.operation.value;
        var language = el.language && el.language.value ? el.language.value.trim() : '';
        var el2 = toolElements();
        if (el2.run) el2.run.disabled = true;
        if (el.result) el.result.textContent = 'Working…';

        var source = state.toolBlob;
        var finish = function (payload) {
            return fetch(API + '/voice/tools', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            }).then(function (response) {
                return response.json().then(function (body) {
                    if (!response.ok) throw new Error(body && body.error ? body.error.message : 'Audio tool failed');
                    return body;
                });
            });
        };

        var request;
        if (source) {
            request = blobToBase64(source).then(function (base64) {
                return finish({
                    operation,
                    audio: base64,
                    mimeType: source.type || 'audio/webm',
                    filename: 'audio.' + extensionFor(source.type || ''),
                    ...(operation === 'translate'
                        ? { targetLanguage: language || 'en' }
                        : (language ? { language } : {}))
                });
            });
        } else {
            var composer = byId('chatInput');
            var text = composer && composer.value ? composer.value.trim() : '';
            if (text === '') {
                if (el.result) el.result.textContent = 'Choose an audio file, record, or type a transcript in the composer first.';
                if (el2.run) el2.run.disabled = false;
                return;
            }
            request = finish({
                operation,
                transcript: text,
                ...(language ? { language } : {}),
                ...(operation === 'translate' ? { targetLanguage: language || 'en' } : {})
            });
        }

        request.then(function (body) {
            var markdown = formatToolResult(operation, body.result);
            if (el.result) el.result.textContent = markdown;
            if (global.ChatBotChat && typeof global.ChatBotChat.appendVoiceResult === 'function') {
                global.ChatBotChat.appendVoiceResult('**Audio tools · ' + toolLabel(operation) + '**\n\n' + markdown);
            }
            closeTools();
        }).catch(function (error) {
            if (el.result) el.result.textContent = error && error.message ? error.message : 'Audio tool failed.';
        }).then(function () {
            if (el2.run) el2.run.disabled = false;
        });
    }

    /* ---------------------------------------------------------------- *
     * Init
     * ---------------------------------------------------------------- */

    function wireSettings() {
        var voiceSelect = byId('voiceSelect');
        if (voiceSelect) {
            voiceSelect.innerHTML = '';
            var auto = doc.createElement('option');
            auto.value = '';
            auto.textContent = 'Automatic';
            voiceSelect.appendChild(auto);
            var list = state.voices.length ? state.voices : refreshVoices();
            for (var i = 0; i < list.length; i++) {
                var v = list[i];
                var opt = doc.createElement('option');
                opt.value = v.name;
                opt.textContent = v.name + ' (' + (v.lang || 'unknown') + ')';
                voiceSelect.appendChild(opt);
            }
            var saved = settings ? settings.get('ttsVoice') : '';
            voiceSelect.value = saved || '';
            voiceSelect.addEventListener('change', function () {
                if (settings) settings.set({ ttsVoice: voiceSelect.value });
            });
        }

        var speedSelect = byId('speedSelect');
        if (speedSelect) {
            var rate = settings ? settings.get('ttsRate') : 1;
            speedSelect.value = String(typeof rate === 'number' ? rate : 1);
            speedSelect.addEventListener('change', function () {
                if (settings) settings.set({ ttsRate: Number(speedSelect.value) });
            });
        }

        var languageSelect = byId('voiceLanguageSelect');
        if (languageSelect) {
            languageSelect.value = currentLanguage();
            languageSelect.addEventListener('change', function () {
                setPref('voiceLanguage', languageSelect.value);
                var lang = byId('voiceLang');
                if (lang) lang.value = languageSelect.value;
            });
        }

        var vadToggle = byId('voiceVadToggle');
        if (vadToggle) {
            vadToggle.checked = pref('voiceVad', '1') === '1';
            vadToggle.addEventListener('change', function () {
                setPref('voiceVad', vadToggle.checked ? '1' : '0');
                state.live.vad = vadToggle.checked;
            });
        }

        var pttToggle = byId('voicePttToggle');
        if (pttToggle) {
            pttToggle.checked = pref('voicePtt', '0') === '1';
            pttToggle.addEventListener('change', function () {
                setPref('voicePtt', pttToggle.checked ? '1' : '0');
            });
        }
    }

    function wireComposer() {
        var mic = byId('btnMic');
        if (mic) {
            var ptt = function () { return pref('voicePtt', '0') === '1'; };
            mic.addEventListener('click', function () {
                if (ptt()) return;
                toggleRecording();
            });
            mic.addEventListener('mousedown', function () {
                if (ptt() && !state.recording) toggleRecording();
            });
            mic.addEventListener('mouseup', function () {
                if (ptt() && state.recording) stopRecording();
            });
            mic.addEventListener('touchstart', function (event) {
                if (!ptt()) return;
                event.preventDefault();
                if (!state.recording) toggleRecording();
            }, { passive: false });
            mic.addEventListener('touchend', function () {
                if (ptt() && state.recording) stopRecording();
            });
        }

        var previewSend = byId('voicePreviewSend');
        if (previewSend) previewSend.addEventListener('click', sendPreviewTranscript);

        var previewCancel = byId('voicePreviewCancel');
        if (previewCancel) previewCancel.addEventListener('click', cancelPreview);

        var transcript = byId('voiceTranscriptInput');
        if (transcript) {
            transcript.addEventListener('keydown', function (event) {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    sendPreviewTranscript();
                }
                if (event.key === 'Escape') cancelPreview();
            });
        }

        var attachmentRemove = byId('voiceAttachmentRemove');
        if (attachmentRemove) attachmentRemove.addEventListener('click', clearAttachment);

        var plusVoice = byId('btnVoiceInput');
        if (plusVoice) plusVoice.addEventListener('click', toggleRecording);

        var liveButton = byId('btnLiveVoice');
        if (liveButton) liveButton.addEventListener('click', openLive);

        var toolsButton = byId('btnVoiceTools');
        if (toolsButton) toolsButton.addEventListener('click', openTools);
    }

    function wirePlayer() {
        var pause = byId('voicePause');
        if (pause) pause.addEventListener('click', togglePause);

        var stopButton = byId('voiceStop');
        if (stopButton) stopButton.addEventListener('click', stopReadAloud);

        var speed = byId('voiceSpeed');
        if (speed) {
            speed.value = String(currentSpeed());
            speed.addEventListener('change', function () {
                if (settings) settings.set({ ttsRate: Number(speed.value) });
                var settingsSpeed = byId('speedSelect');
                if (settingsSpeed) settingsSpeed.value = speed.value;
                restartIfPlaying();
            });
        }

        var lang = byId('voiceLang');
        if (lang) {
            lang.value = currentLanguage();
            lang.addEventListener('change', function () {
                setPref('voiceLanguage', lang.value);
                var settingsLang = byId('voiceLanguageSelect');
                if (settingsLang) settingsLang.value = lang.value;
                restartIfPlaying();
            });
        }

        var historyOpen = byId('voiceHistoryOpen');
        if (historyOpen) historyOpen.addEventListener('click', function () { toggleHistory(); });
        var historyClose = byId('voiceHistoryClose');
        if (historyClose) historyClose.addEventListener('click', function () { toggleHistory(false); });
        var historyClear = byId('voiceHistoryClear');
        if (historyClear) historyClear.addEventListener('click', clearHistory);

        var list = byId('voiceHistoryList');
        if (list) {
            list.addEventListener('click', function (event) {
                var target = event.target && event.target.closest ? event.target.closest('button') : null;
                if (!target) return;
                var replay = target.getAttribute('data-history-replay');
                var remove = target.getAttribute('data-history-delete');
                if (replay) replayHistory(replay);
                else if (remove) removeHistory(remove);
            });
        }
    }

    function wireLive() {
        var el = liveElements();
        if (el.mic) {
            el.mic.addEventListener('click', function () {
                if (state.live.listening) stopLiveListening();
                else startLiveListening();
            });
        }
        var interrupt = byId('liveVoiceInterrupt');
        if (interrupt) interrupt.addEventListener('click', interruptLive);
        if (el.mute) el.mute.addEventListener('click', toggleLiveMute);
        var toText = byId('liveVoiceToText');
        if (toText) toText.addEventListener('click', switchLiveToText);
        var close = byId('liveVoiceClose');
        if (close) close.addEventListener('click', closeLive);
        if (el.vad) {
            el.vad.checked = pref('voiceVad', '1') === '1';
            state.live.vad = el.vad.checked;
            el.vad.addEventListener('change', function () {
                state.live.vad = el.vad.checked;
                setPref('voiceVad', el.vad.checked ? '1' : '0');
                var settingsVad = byId('voiceVadToggle');
                if (settingsVad) settingsVad.checked = el.vad.checked;
            });
        }
        doc.addEventListener('keydown', function (event) {
            if (event.key === 'Escape' && state.live.open) closeLive();
        });
    }

    function wireTools() {
        var el = toolElements();
        if (el.file) {
            el.file.addEventListener('change', function () {
                var file = el.file.files && el.file.files[0];
                if (!file) return;
                state.toolFile = file;
                state.toolBlob = null;
                setToolAudio(file, file.name);
            });
        }
        if (el.record) el.record.addEventListener('click', toggleToolRecording);
        if (el.run) el.run.addEventListener('click', runTool);
        var close = byId('voiceToolClose');
        if (close) close.addEventListener('click', closeTools);
        var useComposer = byId('voiceToolUseComposer');
        if (useComposer) {
            useComposer.addEventListener('click', function () {
                var composer = byId('chatInput');
                if (composer && composer.value.trim() !== '') {
                    state.toolBlob = null;
                    state.toolFile = null;
                    if (el.status) el.status.textContent = 'Using the composer transcript';
                }
            });
        }
    }

    function init() {
        if (!state.supported) {
            var note = doc.getElementById('voiceSupportNote');
            if (note) note.textContent = 'This browser has no speech synthesiser. Server read-aloud still works when an audio provider is configured.';
        } else {
            refreshVoices();
            // getVoices() is empty until the engine loads; this event fires later.
            if (typeof synth.addEventListener === 'function') {
                synth.addEventListener('voiceschanged', refreshVoices);
            } else {
                synth.onvoiceschanged = refreshVoices;
            }
        }

        wireSettings();
        wireComposer();
        wirePlayer();
        wireLive();
        wireTools();
        refreshCapabilities();
    }

    global.ChatBotVoice = {
        supported: state.supported,
        refreshVoices: refreshVoices,
        voices: function () { return state.voices; },
        speak: speak,
        stop: stop,
        attach: attach,
        isSpeaking: function () { return state.audio !== null || state.current !== null; },
        speechText: speechText,
        init: init,

        // Composer voice input (11.1)
        toggleRecording: toggleRecording,
        stopRecording: stopRecording,
        setTranscript: setTranscript,
        sendTranscript: sendPreviewTranscript,
        cancelTranscript: cancelPreview,

        // Read aloud (11.2)
        readAloud: readAloud,
        pause: togglePause,
        resume: togglePause,
        stopReadAloud: stopReadAloud,
        setSpeed: function (value) {
            if (settings) settings.set({ ttsRate: Number(value) });
            var speed = byId('voiceSpeed');
            if (speed) speed.value = String(value);
            restartIfPlaying();
        },
        setLanguage: function (value) {
            setPref('voiceLanguage', value);
            var lang = byId('voiceLang');
            if (lang) lang.value = value;
            restartIfPlaying();
        },
        setVoice: function (value) {
            if (settings) settings.set({ ttsVoice: value });
            restartIfPlaying();
        },

        // History
        openHistory: function () { toggleHistory(true); },
        closeHistory: function () { toggleHistory(false); },
        loadHistory: loadHistory,
        clearHistory: clearHistory,

        // Live conversation (11.3)
        live: {
            open: openLive,
            close: closeLive,
            start: startLiveListening,
            stop: stopLiveListening,
            interrupt: interruptLive,
            mute: toggleLiveMute,
            switchToText: switchLiveToText,
            isOpen: function () { return state.live.open; },
            state: function () { return state.live; }
        },

        // Audio tools (11.4)
        tools: {
            open: openTools,
            close: closeTools,
            run: runTool,
            record: toggleToolRecording,
            format: formatToolResult
        },

        capabilities: function () { return state.caps; },
        refreshCapabilities: refreshCapabilities,
        state: state
    };

    if (doc.readyState === 'loading') {
        doc.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})(typeof window !== 'undefined' ? window : this);
