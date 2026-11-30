/**
 * Account security UI (Section 23.1): email verification, optional TOTP MFA,
 * and the retention/encryption disclosure from Section 23.2.
 *
 * Kept out of js/script.js because it is an account concern, not a chat one:
 * everything here talks to /api/auth/* and /api/privacy/* and never touches the
 * transcript. All server text is inserted with textContent.
 */
(function () {
    'use strict';

    // One place for the element names, so the markup and this module cannot
    // drift apart silently.
    var IDS = Object.freeze({
        verifyStatus: 'accountVerifyStatus',
        verifyButton: 'btnVerifyEmail',
        verifyResult: 'verifyEmailResult',
        mfaStatus: 'accountMfaStatus',
        mfaSetupButton: 'btnMfaSetup',
        mfaDisableButton: 'btnMfaDisable',
        mfaDisableForm: 'mfaDisableForm',
        mfaBox: 'mfaSetupBox',
        mfaSecret: 'mfaSecret',
        mfaUri: 'mfaOtpauth',
        mfaCodes: 'mfaBackupCodes',
        mfaCodeInput: 'mfaCodeInput',
        mfaEnableButton: 'btnMfaEnable',
        mfaPasswordInput: 'mfaPasswordInput',
        mfaMessage: 'mfaMessage',
        retentionSummary: 'retentionPolicySummary',
        retentionList: 'retentionPolicyList'
    });

    function byId(id) {
        return document.getElementById(id);
    }

    function show(element, visible) {
        if (element) element.hidden = !visible;
    }

    async function request(path, options) {
        const response = await fetch('/api' + path, Object.assign({
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' }
        }, options || {}));
        let body = null;
        try { body = await response.json(); } catch (error) { body = null; }
        if (!response.ok) {
            const detail = body && body.error ? body.error : {};
            const failure = new Error(detail.message || 'Request failed (' + response.status + ')');
            failure.status = response.status;
            failure.code = detail.code;
            throw failure;
        }
        return body || {};
    }

    function message(element, text, kind) {
        if (!element) return;
        element.textContent = text;
        element.hidden = text === '';
        element.setAttribute('data-kind', kind || '');
    }

    // ------------------------------------------------------------- verification

    async function refreshAccountSecurity() {
        const verifyStatus = byId(IDS.verifyStatus);
        const mfaStatus = byId(IDS.mfaStatus);
        const verifyButton = byId(IDS.verifyButton);
        const setupButton = byId(IDS.mfaSetupButton);
        const disableButton = byId(IDS.mfaDisableButton);

        let user = null;
        try {
            const body = await request('/auth/me');
            user = body.user;
        } catch (error) {
            user = null;
        }

        if (!user) {
            if (verifyStatus) verifyStatus.textContent = 'Sign in to verify your email.';
            if (mfaStatus) mfaStatus.textContent = 'Sign in to manage MFA.';
            if (verifyButton) verifyButton.disabled = true;
            if (setupButton) setupButton.disabled = true;
            if (disableButton) disableButton.disabled = true;
            return;
        }

        if (verifyStatus) {
            verifyStatus.textContent = user.email_verified
                ? 'Verified.'
                : 'Not verified — check your inbox or send a new link.';
        }
        if (mfaStatus) {
            mfaStatus.textContent = user.mfa_enabled
                ? 'On — a code is required at sign-in.'
                : 'Off. Enabling it adds a second factor to sign-in.';
        }
        if (verifyButton) verifyButton.disabled = user.email_verified === true;
        if (setupButton) setupButton.disabled = user.mfa_enabled === true;
        if (disableButton) disableButton.disabled = user.mfa_enabled !== true;
    }

    async function requestVerification() {
        const result = byId(IDS.verifyResult);
        const button = byId(IDS.verifyButton);
        if (button) button.disabled = true;
        try {
            const body = await request('/auth/verify-email/request', { method: 'POST', body: '{}' });
            if (body.status === 'already_verified') {
                message(result, 'This email is already verified.', 'success');
            } else if (body.dev_link) {
                // No SMTP relay is configured, so the development transport is
                // showing the link directly instead of losing it.
                message(result, 'Dev transport (no SMTP configured). Open this verification link: ' + body.dev_link, 'warn');
            } else {
                message(result, 'Verification email sent. The link expires in 24 hours.', 'success');
            }
        } catch (error) {
            message(result, error.message, 'error');
        } finally {
            if (button) button.disabled = false;
            refreshAccountSecurity();
        }
    }

    async function confirmFromUrl() {
        const params = new URLSearchParams(window.location.search);
        const token = params.get('verify_email');
        if (!token) return;

        const result = byId(IDS.verifyResult);
        try {
            const body = await request('/auth/verify-email/confirm', {
                method: 'POST',
                body: JSON.stringify({ token: token })
            });
            message(result, body.status === 'verified' ? 'Email verified. Thank you.' : 'Verification complete.', 'success');
        } catch (error) {
            message(result, error.message, 'error');
        }

        // The token is single-use; leaving it in the URL would replay it on a
        // refresh and show a confusing "invalid link" error.
        params.delete('verify_email');
        const query = params.toString();
        window.history.replaceState({}, document.title, window.location.pathname + (query ? '?' + query : ''));
        refreshAccountSecurity();
    }

    // ------------------------------------------------------------------- MFA

    async function startMfaSetup() {
        const box = byId(IDS.mfaBox);
        const messageNode = byId(IDS.mfaMessage);
        try {
            const body = await request('/auth/mfa/setup', { method: 'POST', body: '{}' });
            const secret = byId(IDS.mfaSecret);
            const uri = byId(IDS.mfaUri);
            const codes = byId(IDS.mfaCodes);
            if (secret) secret.textContent = 'Secret: ' + body.secret;
            if (uri) uri.textContent = 'otpauth URI: ' + body.otpauth_uri;
            if (codes) codes.textContent = 'Backup codes (shown once): ' + (body.backup_codes || []).join(', ');
            show(box, true);
            message(messageNode, 'Enter a code from the app to finish enabling MFA.', 'info');
        } catch (error) {
            message(messageNode, error.message, 'error');
        }
    }

    async function enableMfa() {
        const input = byId(IDS.mfaCodeInput);
        const messageNode = byId(IDS.mfaMessage);
        const code = input ? input.value.trim() : '';
        if (code === '') {
            message(messageNode, 'Enter the six-digit code from your authenticator.', 'error');
            return;
        }
        try {
            await request('/auth/mfa/enable', { method: 'POST', body: JSON.stringify({ code: code }) });
            show(byId(IDS.mfaBox), false);
            if (input) input.value = '';
            message(messageNode, 'MFA is enabled. Keep your backup codes somewhere safe.', 'success');
        } catch (error) {
            message(messageNode, error.message, 'error');
        }
        refreshAccountSecurity();
    }

    async function disableMfa() {
        const password = byId(IDS.mfaPasswordInput);
        const messageNode = byId(IDS.mfaMessage);
        try {
            await request('/auth/mfa/disable', {
                method: 'POST',
                body: JSON.stringify({ password: password ? password.value : '' })
            });
            if (password) password.value = '';
            message(messageNode, 'MFA is disabled.', 'success');
        } catch (error) {
            message(messageNode, error.message, 'error');
        }
        refreshAccountSecurity();
    }

    // -------------------------------------------------------------- retention

    async function loadRetentionPolicy() {
        const summary = byId(IDS.retentionSummary);
        const list = byId(IDS.retentionList);
        if (!summary && !list) return;
        try {
            const body = await request('/privacy/retention');
            const policy = body.policy || {};
            if (summary) {
                summary.textContent = 'Temporary chats expire after ' + policy.temporary_chat_hours +
                    ' hours. Backups keep the ' + (policy.backups ? policy.backups.retention_count : 7) +
                    ' most recent copies. Provider keys and integration credentials are encrypted with AES-256-GCM.';
            }
            if (list) {
                const rows = (policy.policies || []).map(function (entry) {
                    return '<div class="admin-row"><div class="admin-row-main"><strong>' +
                        escapeHtml(entry.data) + '</strong><span>' + escapeHtml(entry.retention) + ' · ' +
                        escapeHtml(entry.notes) + '</span></div><span class="admin-tag">policy</span></div>';
                });
                const encryption = (policy.encryption || []).map(function (entry) {
                    return '<div class="admin-row"><div class="admin-row-main"><strong>' +
                        escapeHtml(entry.data) + '</strong><span>' + escapeHtml(entry.mechanism) +
                        '</span></div><span class="admin-tag">encrypted</span></div>';
                });
                list.innerHTML = rows.concat(encryption).join('') || '<p class="admin-empty">Policy unavailable.</p>';
            }
        } catch (error) {
            if (summary) summary.textContent = 'The retention policy could not be loaded: ' + error.message;
        }
    }

    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    // ------------------------------------------------------------------ boot

    function install() {
        const bind = function (id, handler) {
            const node = byId(id);
            if (node) node.addEventListener('click', handler);
        };

        bind(IDS.verifyButton, requestVerification);
        bind(IDS.mfaSetupButton, startMfaSetup);
        bind(IDS.mfaEnableButton, enableMfa);

        // A submit handler (not a click handler) so Enter in the password field
        // disables MFA instead of reloading the page.
        var disableForm = byId(IDS.mfaDisableForm);
        if (disableForm) {
            disableForm.addEventListener('submit', function (event) {
                event.preventDefault();
                disableMfa();
            });
        } else {
            bind(IDS.mfaDisableButton, disableMfa);
        }

        // The account panel is opened from the settings menu; refreshing when
        // that item is clicked keeps the badges truthful after a sign-in.
        const menu = document.querySelector('.settings-menu-item[data-panel="account"]');
        if (menu) menu.addEventListener('click', refreshAccountSecurity);

        refreshAccountSecurity();
        loadRetentionPolicy();
        confirmFromUrl();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', install);
    } else {
        install();
    }

    window.ChatBotAccountSecurity = {
        refresh: refreshAccountSecurity,
        loadRetentionPolicy: loadRetentionPolicy
    };
})();
