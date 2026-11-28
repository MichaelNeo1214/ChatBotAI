/**
 * Voice UI (Section 11) — markup, controls, wiring and the browser fallback.
 *
 * These are contract tests over the shipped files. They catch the failures a
 * static page makes easy: a button with no handler, a panel with no close, a
 * script loaded after the code that calls it, or a capability that only exists
 * in the server and never reaches the browser.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const root = process.cwd();
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');

const html = read('index.html');
const voiceJs = read('js/voice.js');
const scriptJs = read('js/script.js');
const css = read('css/style.css');
const sw = read('sw.js');

const ids = new Set([...html.matchAll(/id="([A-Za-z0-9_]+)"/g)].map((match) => match[1] ?? ''));

function hasId(id: string): void {
  assert.ok(ids.has(id), `index.html is missing #${id}`);
}

function referenced(rel: string): void {
  assert.match(scriptJs, new RegExp(rel.replace(/[/\\]/g, '\\/')), `js/script.js must load ${rel}`);
}

describe('composer voice input (11.1)', () => {
  it('has a microphone button, an editable transcript and an audio preview', () => {
    for (const id of [
      'btnMic',
      'voicePreviewBar',
      'voicePreviewStatus',
      'voiceTranscriptInput',
      'voicePreviewSend',
      'voicePreviewCancel',
      'voiceAttachment',
      'voiceAttachmentAudio',
      'voiceAttachmentName',
      'voiceAttachmentRemove',
    ]) hasId(id);

    assert.match(html, /id="voiceTranscriptInput"[^>]*aria-label="Edit the transcript before sending"/);
    assert.match(html, /id="btnMic"[\s\S]{0,120}aria-label="Start voice input"/);
    assert.match(html, /id="voiceAttachmentAudio"[^>]*controls/, 'audio player must be seekable');
  });

  it('uploads every supported container and records through MediaRecorder', () => {
    assert.match(html, /id="voiceToolFile"[^>]*accept="[^"]*\.mp3[^"]*\.wav[^"]*\.m4a[^"]*\.webm[^"]*\.ogg"/);
    assert.match(voiceJs, /navigator\.mediaDevices\.getUserMedia/);
    assert.match(voiceJs, /new global\.MediaRecorder/);
    assert.match(voiceJs, /audio\/webm;codecs=opus/);
    assert.match(voiceJs, /audio\/mp4/);
    assert.match(voiceJs, /\/voice\/transcribe/);
  });

  it('offers push-to-talk, VAD auto-stop and a real transcript review step', () => {
    assert.match(html, /id="voicePttToggle"/);
    assert.match(html, /id="voiceVadToggle"/);
    assert.match(voiceJs, /pref\('voicePtt'/);
    assert.match(voiceJs, /pref\('voiceVad'/);
    assert.match(voiceJs, /createAnalyser\(\)/, 'VAD needs a real analyser');
    assert.match(voiceJs, /stopRecording\(\)/, 'VAD must stop the recorder');
    assert.match(voiceJs, /function sendPreviewTranscript/, 'the transcript must be sent deliberately');
    assert.match(voiceJs, /function cancelPreview/);
    assert.match(voiceJs, /ChatBotChat\.sendText/, 'the transcript goes through the real composer');
  });

  it('falls back to the Web Speech API when no audio provider is configured', () => {
    assert.match(voiceJs, /global\.SpeechRecognition \|\| global\.webkitSpeechRecognition/);
    assert.match(voiceJs, /interimResults = true/);
    assert.match(voiceJs, /speechSynthesis/);
    assert.match(voiceJs, /serverMode\('transcription'\)/);
    assert.match(voiceJs, /\/voice\/capabilities/);
  });
});

describe('message voice output (11.2)', () => {
  it('has a player with pause, stop, speed, voice, language and history', () => {
    for (const id of [
      'voicePlayer',
      'voicePause',
      'voiceStop',
      'voiceSpeed',
      'voiceLang',
      'voicePick',
      'voiceHistoryOpen',
      'voiceHistoryPanel',
      'voiceHistoryList',
      'voiceHistoryClear',
      'voiceHistoryClose',
    ]) hasId(id);

    assert.match(html, /id="voicePlayer"[^>]*role="region"[^>]*aria-label="Read aloud controls"/);
    const speeds = [...html.matchAll(/id="voiceSpeed"[\s\S]*?<\/select>/g)][0]?.[0] ?? '';
    for (const speed of ['0.75', '1', '1.25', '1.5', '2']) {
      assert.match(speeds, new RegExp(`value="${speed}"`), `speed ${speed}x`);
    }
    assert.match(voiceJs, /function togglePause/);
    assert.match(voiceJs, /function stopReadAloud/);
    assert.match(voiceJs, /\/voice\/speak/);
    assert.match(voiceJs, /\/voice\/playback-history/);
    assert.match(voiceJs, /data-history-replay/);
    assert.match(voiceJs, /attachAudioPreview/);
  });

  it('reads every assistant reply through the existing message action', () => {
    assert.match(scriptJs, /data-tts-toggle/);
    assert.match(scriptJs, /ChatBotVoice\.attach\(speakBtn\)/);
    assert.match(voiceJs, /function attach\(button\)/);
    assert.match(voiceJs, /data-tts-text/);
  });
});

describe('live voice conversation (11.3)', () => {
  it('has the overlay, indicator states and every session control', () => {
    for (const id of [
      'liveVoiceOverlay',
      'liveVoiceStatus',
      'liveVoiceIndicator',
      'liveVoiceIndicatorLabel',
      'liveVoiceTranscript',
      'liveVoiceMic',
      'liveVoiceInterrupt',
      'liveVoiceMute',
      'liveVoiceToText',
      'liveVoiceVad',
      'liveVoiceClose',
    ]) hasId(id);

    assert.match(html, /id="liveVoiceOverlay"[^>]*role="dialog"[^>]*aria-modal="true"/);
    for (const state of ['listening', 'thinking', 'speaking']) {
      assert.match(css, new RegExp(`data-state="${state}"`), `indicator state ${state}`);
    }
    assert.match(voiceJs, /function sendLiveTurn/);
    assert.match(voiceJs, /new global\.AbortController/, 'barge-in must abort the turn');
    assert.match(voiceJs, /\.abort\(\)/);
    assert.match(voiceJs, /function interruptLive/);
    assert.match(voiceJs, /function switchLiveToText/);
    assert.match(voiceJs, /\/voice\/live-turn/);
    assert.match(scriptJs, /window\.ChatBotChat\.loadConversation/);
  });

  it('auto-interrupts when the microphone hears speech while speaking', () => {
    assert.match(voiceJs, /Barge-in: any words while the assistant is speaking/);
    assert.match(voiceJs, /interruptLive\(\)/);
    assert.match(voiceJs, /state\.live\.vad/);
  });
});

describe('audio tools (11.4)', () => {
  it('offers all seven workflows from the plus menu', () => {
    assert.match(html, /id="btnVoiceTools"/);
    assert.match(html, /aria-label="Voice and audio tools"/);
    assert.match(html, /id="voiceToolsPanel"[^>]*role="dialog"/);
    const select = html.match(/id="voiceToolOperation"[\s\S]*?<\/select>/g)?.[0] ?? '';
    for (const value of [
      'transcribe',
      'summarize',
      'meeting_notes',
      'diarize',
      'action_items',
      'translate',
      'podcast_summary',
    ]) {
      assert.match(select, new RegExp(`value="${value}"`), `missing tool ${value}`);
    }
    assert.match(voiceJs, /\/voice\/tools/);
    assert.match(voiceJs, /function runTool/);
    assert.match(voiceJs, /appendVoiceResult/);
  });

  it('records or uploads audio, then results land in the conversation', () => {
    assert.match(html, /id="voiceToolRecord"/);
    assert.match(html, /id="voiceToolFile"/);
    assert.match(html, /id="voiceToolAudio"[^>]*controls/);
    assert.match(voiceJs, /function setToolAudio/);
    assert.match(scriptJs, /appendVoiceResult = function/);
    assert.match(scriptJs, /addMessage\('assistant', text\)/, 'tool output must become a message');
  });
});

describe('load order, precache and styling', () => {
  it('loads js/voice.js before js/script.js and precaches it', () => {
    const voiceAt = html.indexOf('<script src="js/voice.js"></script>');
    const scriptAt = html.indexOf('<script src="js/script.js"></script>');
    assert.ok(voiceAt > 0, 'index.html must load js/voice.js');
    assert.ok(scriptAt > voiceAt, 'js/voice.js must load before js/script.js');
    assert.match(sw, /'\/js\/voice\.js'/);
  });

  it('styles the preview, player, history, overlay and tools with real hidden rules', () => {
    for (const selector of [
      '.voice-preview[hidden]',
      '.voice-player[hidden]',
      '.voice-history[hidden]',
      '.live-voice-overlay[hidden]',
      '.voice-tools[hidden]',
    ]) {
      assert.ok(css.includes(selector), `missing ${selector}`);
    }
    assert.match(css, /@keyframes liveListen/);
    assert.match(css, /@keyframes liveThink/);
    assert.match(css, /@keyframes liveSpeak/);
    assert.match(css, /@media \(max-width: 640px\)/);
  });

  it('exposes the hooks the voice module needs, and no invented globals', () => {
    for (const hook of ['activeConversationId', 'sendText', 'loadConversation', 'appendVoiceResult']) {
      assert.match(scriptJs, new RegExp(`window\\.ChatBotChat\\.${hook}`), `missing hook ${hook}`);
    }
    assert.match(voiceJs, /global\.ChatBotVoice = \{/);
    assert.match(voiceJs, /supported: state\.supported/);
    assert.match(voiceJs, /speechText: speechText/);
    assert.match(voiceJs, /init: init/);
  });

  it('does not reference support APIs before checking them', () => {
    // A browser without MediaRecorder must not throw while loading the module.
    assert.match(voiceJs, /function hasRecorder\(\)/);
    assert.match(voiceJs, /if \(!hasRecorder\(\)\) return false/);
    assert.match(voiceJs, /function recognitionCtor\(\)/);
    assert.match(voiceJs, /if \(!Recognition\) return false/);
  });
});
