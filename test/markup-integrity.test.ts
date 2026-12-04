import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const root = process.cwd();
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');

const html = read('index.html');
const scriptJs = read('js/script.js');
const authHtml = read('components/auth/signup.html');
const privacyHtml = read('privacy.html');

/** Every id attribute in a document. */
function idsOf(source: string): string[] {
  return [...source.matchAll(/\sid="([A-Za-z0-9_:.-]+)"/g)].map((m) => m[1] ?? '');
}

describe('element ids are unique', () => {
  // Regression: "Delete account" appeared in both the Account panel and the
  // Data & privacy panel with the same id. getElementById returns only the
  // first match, so the second button was never bound and did nothing when
  // clicked - a control that looked live and was inert.
  for (const [name, source] of [
    ['index.html', html],
    ['components/auth/signup.html', authHtml],
  ] as const) {
    it(`${name} has no duplicate ids`, () => {
      const seen = new Map<string, number>();
      for (const id of idsOf(source)) seen.set(id, (seen.get(id) ?? 0) + 1);
      const dupes = [...seen.entries()].filter(([, n]) => n > 1).map(([id, n]) => `${id} x${n}`);
      assert.deepEqual(dupes, [], `${name} has duplicate ids: ${dupes.join(', ')}`);
    });
  }
});

describe('every button is bound to something', () => {
  it('the privacy delete button is wired', () => {
    assert.match(html, /id="btnDeleteAccountPrivacy"/, 'index.html');
    assert.match(scriptJs, /bind\('btnDeleteAccountPrivacy'/, 'js/script.js');
  });

  it('the account delete button is still wired', () => {
    assert.match(html, /id="btnDeleteAccount"/, 'index.html');
    assert.match(scriptJs, /bind\('btnDeleteAccount'/, 'js/script.js');
  });

  it('no control is left with an id nothing references', () => {
    const scripts = ['script.js', 'settings.js', 'ui.js', 'title.js', 'lightbox.js', 'share.js', 'share-view.js', 'chats.js', 'knowledge.js', 'search.js', 'images.js', 'voice.js', 'memory.js', 'canvas.js', 'tasks.js', 'notifications.js', 'projects.js', 'global-search.js', 'assistants.js', 'tools-sandbox.js', 'integrations.js', 'billing-feedback.js', 'admin.js', 'developer-api.js', 'account-security.js']
      .map((f) => read(`js/${f}`))
      .join('\n');

    // Ids addressed only through data-* attributes or a captured local are
    // legitimately not looked up by name.
    const exempt = new Set([
      'main',
      'settingsModal',
      'profileTitle',
      'keyAlertTitle',
      // Target of aria-labelledby only; no script needs to look it up.
      'shareDialogTitle',
      'searchResultsTitle',
      'citationTitle',
      // Target of the studio dialog's aria-labelledby only.
      'imageStudioTitle',
      // New workspace navigation entries (Section 26.1) wired by memory.js/canvas.js.
      'workspaceNav',
      'wsMemory',
      'wsImageLibrary',
      'wsCanvas',
      // Target of the Memory drawer's aria-labelledby only.
      'memoryDrawerTitle',
    // Targets of aria-labelledby only (voice panels).
    'voiceHistoryTitle',
    'voiceToolsTitle',
    'liveVoiceTitle',
    // Targets of the task, notification and activity drawers' aria-labelledby only.
    'tasksDrawerTitle',
    'notificationsDrawerTitle',
    'activityDrawerTitle',
    // Target of the projects drawer's aria-labelledby only.
    'projectsDrawerTitle',
          // Targets of aria-labelledby only on the new panels and drawers.
      'integrationLogsTitle',
      'feedbackFormTitle',
      'qualityTitle',
      'suggestionsTitle',
      'whatsNewTitle',
      'reportDrawerTitle',
      'changelogTitle',
      // Targets of the admin and developer drawers' aria-labelledby only.
      'adminTitle',
      'adminBody',
      'devTitle',
      'devBody',
]);

    const orphans = [...new Set(idsOf(html))]
      .filter((id) => !exempt.has(id))
      .filter((id) => {
        const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`'${esc}'|"${esc}"|#${esc}`).test(scripts)) return false;
        if (new RegExp(`data-[a-z-]+="${esc}"`).test(html)) return false;
        return true;
      });

    assert.deepEqual(orphans, [], `controls wired to nothing: ${orphans.join(', ')}`);
  });
});

describe('form controls are labelled', () => {
  it('every input has a placeholder or an associated label', () => {
    // A field with neither is invisible to a screen reader.
    const inputs = [...html.matchAll(/<input\b[^>]*>/g)].map((m) => m[0]);
    const unlabelled = inputs.filter(
      (tag) =>
        !/aria-label=/.test(tag) &&
        !/placeholder=/.test(tag) &&
        !/\sid="[^"]+"/.test(tag) &&
        !/type="(hidden|checkbox|radio)"/.test(tag),
    );
    assert.deepEqual(unlabelled, [], `inputs with no accessible name: ${unlabelled.join(' | ')}`);
  });

  it('icon-only buttons carry an aria-label', () => {
    const buttons = [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map((m) => ({
      tag: m[0],
      inner: (m[1] ?? '').trim(),
    }));
    const iconOnly = buttons.filter(
      (b) => b.inner.length > 0 && !/[A-Za-z0-9]/.test(b.inner.replace(/<[^>]*>/g, '')),
    );
    const missing = iconOnly.filter((b) => !/aria-label=/.test(b.tag));
    assert.deepEqual(
      missing.map((b) => b.tag.slice(0, 80)),
      [],
      'icon-only buttons need aria-label',
    );
  });
});

describe('UI polish contracts', () => {
  const css = read('css/style.css');

  // Live-browser audit: the workspace entries rendered as browser-default
  // white buttons with intrinsic-size SVGs. They are now a themed nav block
  // with a hard icon cap, sized like the Settings/New-chat rows.
  it('workspace navigation is themed, scrollable and icon-capped', () => {
    assert.match(css, /\.workspace-nav\s*\{[^}]*max-height:\s*38vh/);
    assert.match(css, /\.workspace-nav\s*\{[^}]*overflow-y:\s*auto/);
    assert.match(css, /\.workspace-nav\s*\{[^}]*flex:\s*0 1 auto/);
    assert.match(css, /\.workspace-item\s*\{[^}]*background:\s*transparent/);
    assert.match(css, /\.workspace-item\s*\{[^}]*font-size:\s*14px/);
    assert.match(css, /\.workspace-item\s*\{[^}]*color:\s*var\(--text-secondary\)/);
    assert.match(css, /#workspaceNav svg[\s\S]{0,400}width:\s*16px/);
    assert.match(css, /#workspaceNav svg[\s\S]{0,400}height:\s*16px/);
    assert.match(css, /#workspaceNav svg[\s\S]{0,400}stroke:\s*currentColor/);

    // Every workspace entry uses the shared class, so no button can miss it.
    const start = html.indexOf('id="workspaceNav"');
    const nav = html.slice(start, html.indexOf('</nav>', start));
    const buttons = [...nav.matchAll(/<button\b[^>]*>/g)].map((m) => m[0]);
    assert.ok(buttons.length >= 7, 'workspace nav has its entries');
    assert.deepEqual(
      buttons.filter((b) => !/class="workspace-item"/.test(b)),
      [],
      'every workspace button carries .workspace-item',
    );
  });

  // Live-browser audit: Settings and drawer fields without a bespoke class
  // fell back to stark white browser defaults. The shared rule covers them
  // while :where() keeps the custom controls and the composer untouched.
  it('settings, drawers and panels theme their form controls', () => {
    assert.match(
      css,
      /\.settings-modal, \.drawer-card, \.side-drawer[\s\S]{0,400}background:\s*var\(--bg-input/,
    );
    assert.match(
      css,
      /\.settings-modal, \.drawer-card, \.side-drawer[\s\S]{0,400}border:\s*1px solid var\(--settings-input-border/,
    );
    assert.match(
      css,
      /\.settings-modal, \.drawer-card, \.side-drawer[\s\S]{0,600}font-size:\s*13\.5px/,
    );
    // Exclusions keep checkboxes, radios, ranges, colour pickers and file
    // inputs on their native rendering.
    assert.match(css, /input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\)/);
  });

  it('the MFA and feedback forms are stacked with breathing room', () => {
    assert.match(css, /\.mfa-disable-form\s*\{[^}]*flex-direction:\s*column/);
    assert.match(css, /\.mfa-disable-form\s*\{[^}]*gap:\s*10px/);
    assert.match(css, /\.mfa-disable-form \.settings-input,[\s\S]{0,120}width:\s*100%/);
    assert.match(css, /\.feedback-section\s*\{[^}]*gap:\s*10px/);
    assert.match(css, /\.settings-label\s*\{[^}]*display:\s*block/);
  });

  it('the settings palette follows the theme in light mode', () => {
    assert.match(css, /\.settings-panel h2\s*\{[^}]*var\(--settings-text\)/);
    assert.match(css, /\.settings-panel \.setting-label\s*\{[^}]*var\(--settings-text\)/);
    assert.match(css, /\.dd-trigger\s*\{[^}]*var\(--settings-hover\)/);
  });

  // Live-site audit: the assistant banner and the web-search filter panel both
  // carry `hidden`, but their class rules set `display: flex` — equal
  // specificity to [hidden], declared later, so both painted on first load.
  // The attribute is now authoritative, and the banner follows the theme.
  it('the hidden attribute beats component display rules', () => {
    assert.match(css, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/);
    assert.match(css, /\.assistant-banner\s*\{[^}]*background:\s*var\(--bg-secondary\)/);
    assert.match(css, /\.assistant-banner\s*\{[^}]*color:\s*var\(--text-primary\)/);
    assert.match(css, /\.assistant-banner\s*\{[^}]*border-color:\s*var\(--border-color\)/);
    assert.match(html, /class="assistant-banner" id="assistantBanner" hidden/);
    assert.match(html, /class="ws-panel ws-filters" id="searchFilters" hidden/);
  });
});

describe('Google OAuth legal disclosures', () => {
  /** The markup between one settings panel and the next section comment. */
  function settingsPanel(name: string): string {
    const start = html.indexOf(`class="settings-panel" data-panel="${name}"`);
    assert.notStrictEqual(start, -1, `missing settings panel: ${name}`);
    const next = html.indexOf('<!-- ', start + 10);
    return html.slice(start, next === -1 ? html.length : next);
  }

  it('links the legal pages visibly on the homepage composer footer', () => {
    // Google's branding review looks for a privacy link that is visible on the
    // landing page without opening a modal or signing in.
    const footer = html.match(/<div class="input-footer">([\s\S]*?)<\/div>/);
    assert.ok(footer, 'index.html must keep the visible .input-footer disclaimer');
    assert.match(footer![1]!, /href="\/privacy\.html"/, 'composer footer must link the Privacy Policy');
    assert.match(footer![1]!, /href="\/terms\.html"/, 'composer footer must link the Terms of Service');
    assert.match(footer![1]!, /Privacy Policy/, 'the privacy link must have visible text');
    assert.match(footer![1]!, /Terms of Service/, 'the terms link must have visible text');
  });

  it('links the legal pages from Data & privacy and About & Legal', () => {
    const dataPrivacy = settingsPanel('data-privacy');
    assert.match(dataPrivacy, /href="\/privacy\.html"/);
    assert.match(dataPrivacy, /href="\/terms\.html"/);

    const aboutLegal = settingsPanel('about-legal');
    assert.match(aboutLegal, /href="\/privacy\.html"/);
    assert.match(aboutLegal, /href="\/terms\.html"/);
    assert.match(aboutLegal, /Semarang, Indonesia/);
    assert.match(aboutLegal, /jonathanwidsam@gmail\.com/);
  });

  it('has every required Google OAuth disclosure section', () => {
    const requiredHeadings = [
      /Identity &amp; Scope/,
      /Google User Data Accessed \(Google OAuth \/ Firebase Authentication\)/,
      /How We Use Google User Data &amp; Account Information/,
      /Storage, Security &amp; Encryption/,
      /Data Sharing, AI Model Routing &amp; Google Limited Use Compliance/,
      /Data Retention, User Controls &amp; Account Deletion/,
      /Policy Updates &amp; User Notification/,
      /Contact Information/,
    ];
    for (const heading of requiredHeadings) {
      assert.match(privacyHtml, heading, `privacy.html is missing ${heading}`);
    }
  });

  it('names the exact Google OAuth scopes and rules out other Google data', () => {
    assert.match(privacyHtml, /<code>email<\/code>/);
    assert.match(privacyHtml, /<code>profile<\/code>/);
    assert.match(privacyHtml, /<code>openid<\/code>/);
    assert.match(privacyHtml, /Firebase UID/);
    assert.match(privacyHtml, /does <strong>not<\/strong> access[\s\S]{0,80}Gmail/);
    assert.match(privacyHtml, /Google Drive files/);
    assert.match(privacyHtml, /Google Contacts/);
    assert.match(privacyHtml, /Google Calendar/);
  });

  it('documents use, storage, encryption and Limited Use compliance', () => {
    assert.match(privacyHtml, /Authentication and sessions/);
    assert.match(privacyHtml, /Cross-device sync/);
    assert.match(privacyHtml, /Transactional email/);
    assert.match(privacyHtml, /users\/\{uid\}/);
    assert.match(privacyHtml, /scrypt/);
    assert.match(privacyHtml, /SHA-256/);
    assert.match(privacyHtml, /AES-256-GCM/);
    assert.match(privacyHtml, /HTTPS\/TLS/);
    assert.match(privacyHtml, /do not sell, rent, trade/i);
    assert.match(privacyHtml, /Google\s+API Services User Data Policy/);
    assert.match(privacyHtml, /Limited Use requirements/);
    assert.match(privacyHtml, /OpenRouter/);
    assert.match(privacyHtml, /Vercel/);
    assert.match(privacyHtml, /Google Cloud \/ Firebase/);
  });

  it('documents export, account deletion, Google revocation and policy updates', () => {
    assert.match(privacyHtml, /Settings &rarr; Account &rarr; Export account data/);
    assert.match(privacyHtml, /Settings &rarr; Account &rarr; Delete account/);
    assert.match(privacyHtml, /myaccount\.google\.com\/permissions/);
    assert.match(privacyHtml, /Last Updated/);
    assert.match(privacyHtml, /in-app notification banner or changelog notice/);
    assert.match(privacyHtml, /renewed consent/);
    assert.match(privacyHtml, /jonathanwidsam@gmail\.com/);
    assert.match(privacyHtml, /Semarang, Indonesia/);
    assert.match(privacyHtml, /href="\/terms\.html"/);
    assert.match(privacyHtml, /href="\/"/);
  });
});