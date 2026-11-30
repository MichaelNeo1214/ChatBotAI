/* ChatBot AI — Subscription, usage, feedback and What's New (Sections 20 and 21)
 *
 * Two panels and two drawers share one API client:
 *
 *   Subscription & Usage   GET /api/usage/dashboard, /api/billing/*
 *   Help & Feedback        POST /api/feedback, /api/feedback/suggestions, /api/changelog
 *
 * The server decides every limit. This module only formats the numbers and
 * sends the account's choices; it never computes a quota locally.
 */
(function () {
    'use strict';

    var state = {
        cycle: 'monthly',
        plans: [],
        subscription: null,
        changelog: null,
        loadedBilling: false,
        loadedFeedback: false
    };

    function $(id) { return document.getElementById(id); }

    function esc(value) {
        return String(value === undefined || value === null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    async function api(path, options) {
        var init = Object.assign({ credentials: 'same-origin' }, options || {});
        if (init.body && typeof init.body !== 'string') {
            init.headers = Object.assign({ 'Content-Type': 'application/json' }, init.headers || {});
            init.body = JSON.stringify(init.body);
        }
        var response = await fetch('/api' + path, init);
        var text = await response.text();
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (!response.ok) {
            var error = new Error((data && data.message) || ('Request failed (' + response.status + ')'));
            error.code = data && data.code;
            throw error;
        }
        return data;
    }

    function num(value) {
        var parsed = Number(value || 0);
        return parsed.toLocaleString();
    }

    function money(value) {
        return '$' + Number(value || 0).toFixed(2);
    }

    function percent(used, limit) {
        if (!limit || limit <= 0) return 100;
        return Math.min(100, Math.round((used / limit) * 100));
    }

    function setBar(id, used, limit) {
        var bar = $(id);
        if (bar) bar.style.width = percent(used, limit) + '%';
    }

    function statusLine(node, text, tone) {
        if (!node) return;
        node.textContent = text || '';
        node.dataset.tone = tone || '';
    }

    // -----------------------------------------------------------------------
    // Usage dashboard
    // -----------------------------------------------------------------------

    function renderUsage(data) {
        if (!data) return;
        var summary = data.summary || {};
        var split = data.bySource || {};
        var platform = split.platform_free || {};
        var byok = split.user_byok || {};
        var quotas = data.quotas || {};
        var daily = quotas.daily || {};
        var monthly = quotas.monthlyTokens || {};
        var images = quotas.images || {};

        var cards = $('usageSummaryCards');
        if (cards) cards.setAttribute('aria-busy', 'false');
        var pairs = {
            'usagePrompts': num(summary.prompts),
            'usageConversations': num(summary.conversations),
            'usageInputTokens': num(summary.inputTokens),
            'usageOutputTokens': num(summary.outputTokens),
            'usagePlatformTokens': num(platform.tokens),
            'usageByokTokens': num(byok.tokens),
            'usageImages': num(summary.images),
            'usageSearches': num(summary.searches),
            'usageCost': money(summary.estimatedCostUsd)
        };
        Object.keys(pairs).forEach(function (id) {
            var node = $(id);
            if (node) node.textContent = pairs[id];
        });

        var quotaPairs = {
            'quotaDailyLabel': num(daily.used) + ' / ' + num(daily.limit),
            'quotaMonthlyLabel': num(monthly.used) + ' / ' + num(monthly.limit),
            'quotaImagesLabel': num(images.used) + ' / ' + num(images.limit)
        };
        Object.keys(quotaPairs).forEach(function (id) {
            var node = $(id);
            if (node) node.textContent = quotaPairs[id];
        });
        setBar('quotaDailyBar', daily.used, daily.limit);
        setBar('quotaMonthlyBar', monthly.used, monthly.limit);
        setBar('quotaImagesBar', images.used, images.limit);

        var detail = $('quotaDetail');
        if (detail) {
            detail.textContent = 'Files stored: ' + num((quotas.files || {}).used) + ' / ' + num((quotas.files || {}).limit)
                + ' · Concurrent requests: ' + num((quotas.concurrency || {}).limit)
                + ' · Requests per minute: ' + num((quotas.requestsPerMinute || {}).limit)
                + (quotas.restricted ? ' · Account restricted: update billing.' : '');
        }

        var planName = $('billingPlanName');
        if (planName) planName.textContent = (data.plan && data.plan.name) || 'Free';
        var meta = $('billingPlanMeta');
        if (meta) {
            var parts = [];
            if (data.plan) {
                parts.push(data.plan.status);
                parts.push(data.plan.billing_cycle);
                if (data.plan.period_end) parts.push('renews ' + data.plan.period_end.slice(0, 10));
                if (data.plan.cancel_at_period_end) parts.push('cancels at period end');
            }
            meta.textContent = parts.join(' · ');
        }
    }

    function renderPlans() {
        var grid = $('plansGrid');
        if (!grid) return;
        var current = (state.subscription && state.subscription.plan_tier) || 'free';
        var paidActive = current !== 'free' && state.subscription
            && (state.subscription.status === 'active' || state.subscription.status === 'trialing');
        var rank = { free: 0, basic: 1, pro: 2, premium: 3, enterprise: 4 };
        grid.innerHTML = state.plans.map(function (plan) {
            var price = plan.prices ? plan.prices[state.cycle] : 0;
            var isCurrent = plan.tier === current;
            var planAction = isCurrent
                ? 'none'
                : plan.enterprise || plan.tier === 'free'
                    ? 'none'
                    : paidActive
                        ? (rank[plan.tier] > rank[current] ? 'upgrade' : 'downgrade')
                        : 'subscribe';
            var label = isCurrent
                ? 'Current plan'
                : plan.enterprise
                    ? 'Contact sales'
                    : planAction === 'subscribe'
                        ? 'Subscribe'
                        : planAction === 'upgrade'
                            ? 'Upgrade'
                            : 'Downgrade';
            var action = isCurrent || plan.enterprise || plan.tier === 'free' || planAction === 'none' ? 'disabled' : '';
            var yearlyNote = state.cycle === 'yearly' && price > 0
                ? '<span class="plan-note">' + money(price / 12) + ' / month billed yearly</span>'
                : '';
            return '<article class="plan-card' + (isCurrent ? ' is-current' : '') + '" role="listitem">'
                + '<h3>' + esc(plan.name) + '</h3>'
                + '<div class="plan-price">' + (plan.enterprise ? 'Custom' : (price === 0 ? 'Free' : money(price)))
                + '<span>' + (plan.enterprise ? '' : ' / ' + (state.cycle === 'yearly' ? 'year' : 'month')) + '</span></div>'
                + yearlyNote
                + '<p class="setting-desc">' + esc(plan.description) + '</p>'
                + '<ul class="plan-features">' + (plan.features || []).map(function (feature) {
                    return '<li>' + esc(feature) + '</li>';
                }).join('') + '</ul>'
                + '<p class="plan-quota">' + num(plan.quotas && plan.quotas.daily_messages) + ' messages/day · '
                + num(plan.quotas && plan.quotas.monthly_tokens) + ' tokens/month</p>'
                + '<button class="btn' + (isCurrent ? '' : ' primary') + '" type="button" data-plan="' + esc(plan.tier) + '"'
                + ' data-action="' + planAction + '"'
                + (action ? ' disabled' : '') + '>' + esc(label) + '</button>'
                + '</article>';
        }).join('');
    }

    function renderPayments(payments) {
        var body = $('paymentsTableBody');
        if (!body) return;
        if (!payments || payments.length === 0) {
            body.innerHTML = '<tr><td colspan="5">No payments yet.</td></tr>';
            return;
        }
        body.innerHTML = payments.map(function (payment) {
            return '<tr>'
                + '<td>' + esc(payment.invoice_number || payment.id) + '</td>'
                + '<td>' + esc(String(payment.paid_at || payment.created_at || '').slice(0, 10)) + '</td>'
                + '<td>' + esc(money(payment.amount)) + '</td>'
                + '<td><span class="payment-status status-' + esc(payment.status) + '">' + esc(payment.status) + '</span></td>'
                + '<td><a class="btn btn-quiet" href="/api/billing/invoices/' + encodeURIComponent(payment.id) + '" target="_blank" rel="noopener">HTML</a> '
                + '<a class="btn btn-quiet" href="/api/billing/invoices/' + encodeURIComponent(payment.id) + '?format=pdf" target="_blank" rel="noopener">PDF</a></td>'
                + '</tr>';
        }).join('');
    }

    function updatePlanButtons() {
        var subscription = state.subscription;
        var cancel = $('billingManageCancel');
        var renew = $('billingRenew');
        var active = subscription && (subscription.status === 'active' || subscription.status === 'trialing');
        if (cancel) cancel.hidden = !active || subscription.cancel_at_period_end === true;
        if (renew) renew.hidden = !subscription || (active && subscription.cancel_at_period_end !== true);
    }

    async function loadBilling() {
        var status = $('billingPaymentNotice');
        try {
            var results = await Promise.all([
                api('/usage/dashboard'),
                api('/billing/subscription'),
                api('/billing/plans'),
                api('/billing/payments')
            ]);
            renderUsage(results[0]);
            state.subscription = results[1] && results[1].subscription;
            state.plans = (results[2] && results[2].plans) || [];
            renderPlans();
            renderPayments((results[3] && results[3].payments) || []);
            updatePlanButtons();
            if (status) {
                status.textContent = (results[3] && results[3].notice)
                    || 'No payment provider is connected; subscription entries are recorded locally.';
            }
            state.loadedBilling = true;
        } catch (error) {
            if (status) status.textContent = error.message;
        }
    }

    async function planAction(tier, action, button) {
        if (!action || action === 'none') return;
        if (action === 'upgrade' || action === 'downgrade') {
            if (!window.confirm((action === 'upgrade' ? 'Upgrade' : 'Downgrade') + ' to ' + tier + ' now?')) return;
        } else if (action === 'subscribe') {
            if (!window.confirm('Subscribe to ' + tier + ' (' + state.cycle + ')?')) return;
        }
        if (button) button.disabled = true;
        try {
            await api('/billing/' + action, {
                method: 'POST',
                body: { plan: tier, cycle: state.cycle }
            });
            await loadBilling();
        } catch (error) {
            window.alert(error.message);
        } finally {
            if (button) button.disabled = false;
        }
    }

    async function cancelPlan() {
        if (!window.confirm('Cancel at the end of the paid period? You keep access until then.')) return;
        try {
            await api('/billing/cancel', { method: 'POST', body: {} });
            await loadBilling();
        } catch (error) { window.alert(error.message); }
    }

    async function renewPlan() {
        try {
            await api('/billing/renew', { method: 'POST', body: { cycle: state.cycle } });
            await loadBilling();
        } catch (error) { window.alert(error.message); }
    }

    function bindBilling() {
        var monthly = $('billingCycleMonthly');
        var yearly = $('billingCycleYearly');
        function setCycle(cycle) {
            state.cycle = cycle;
            if (monthly) { monthly.classList.toggle('active', cycle === 'monthly'); monthly.setAttribute('aria-pressed', cycle === 'monthly' ? 'true' : 'false'); }
            if (yearly) { yearly.classList.toggle('active', cycle === 'yearly'); yearly.setAttribute('aria-pressed', cycle === 'yearly' ? 'true' : 'false'); }
            renderPlans();
        }
        if (monthly) monthly.addEventListener('click', function () { setCycle('monthly'); });
        if (yearly) yearly.addEventListener('click', function () { setCycle('yearly'); });

        var grid = $('plansGrid');
        if (grid) {
            grid.addEventListener('click', function (event) {
                var button = event.target.closest('button[data-plan]');
                if (!button || button.disabled) return;
                var action = button.getAttribute('data-action');
                if (action === 'none') return;
                if (action === 'subscribe') action = 'subscribe';
                planAction(button.getAttribute('data-plan'), action, button);
            });
        }

        var cancel = $('billingManageCancel');
        if (cancel) cancel.addEventListener('click', cancelPlan);
        var renew = $('billingRenew');
        if (renew) renew.addEventListener('click', renewPlan);
    }

    // -----------------------------------------------------------------------
    // Feedback and quality
    // -----------------------------------------------------------------------

    function feedbackBody(extra) {
        return Object.assign({ page_url: window.location.pathname }, extra);
    }

    async function sendFeedback(payload) {
        return api('/feedback', { method: 'POST', body: feedbackBody(payload) });
    }

    function reportPayload() {
        var scoreRaw = $('feedbackScore') ? $('feedbackScore').value : '';
        var payload = {
            category: $('feedbackCategory') ? $('feedbackCategory').value : 'technical_issue'
        };
        if ($('feedbackReason') && $('feedbackReason').value.trim() !== '') payload.reason = $('feedbackReason').value.trim();
        if ($('feedbackComment') && $('feedbackComment').value.trim() !== '') payload.comment = $('feedbackComment').value.trim();
        if (scoreRaw !== '') payload.score = Number(scoreRaw);
        return payload;
    }

    async function submitFeedback() {
        var status = $('feedbackStatus');
        statusLine(status, 'Sending…');
        try {
            var data = await sendFeedback(reportPayload());
            statusLine(status, (data && data.message) || 'Thank you. Your feedback was recorded.', 'ok');
            if ($('feedbackReason')) $('feedbackReason').value = '';
            if ($('feedbackComment')) $('feedbackComment').value = '';
            await loadAnalytics();
        } catch (error) {
            statusLine(status, error.message, 'error');
        }
    }

    function openReport(messageId) {
        var drawer = $('reportDrawer');
        if (!drawer) return;
        if ($('reportMessageId')) $('reportMessageId').value = messageId || '';
        var status = $('reportStatus');
        if (status) status.textContent = '';
        if ($('reportReason')) $('reportReason').value = '';
        drawer.hidden = false;
        if ($('reportReason')) $('reportReason').focus();
    }

    function closeReport() {
        var drawer = $('reportDrawer');
        if (drawer) drawer.hidden = true;
    }

    async function submitReport(event) {
        event.preventDefault();
        var messageId = $('reportMessageId') ? $('reportMessageId').value : '';
        var reason = $('reportReason') ? $('reportReason').value.trim() : '';
        var status = $('reportStatus');
        if (reason === '') {
            statusLine(status, 'Describe the problem first.', 'error');
            return;
        }
        statusLine(status, 'Sending…');
        try {
            await sendFeedback({
                category: $('reportCategory') ? $('reportCategory').value : 'technical_issue',
                reason: reason,
                ...(messageId ? { message_id: messageId } : {})
            });
            statusLine(status, 'Report received. Thank you.', 'ok');
            setTimeout(closeReport, 900);
            await loadAnalytics();
        } catch (error) {
            statusLine(status, error.message, 'error');
        }
    }

    async function submitRating(rating, messageId) {
        try {
            await sendFeedback({ rating: rating, message_id: messageId });
            loadAnalytics();
        } catch (error) {
            // A rating is a nicety; never interrupt the conversation for it.
            if (window.console && console.debug) console.debug('[feedback] rating failed', error.message);
        }
    }

    async function loadAnalytics() {
        try {
            var data = await api('/feedback/analytics');
            var stats = $('qualityStats');
            if (stats) {
                stats.innerHTML = '<div><strong>' + num(data.total) + '</strong><span>reports</span></div>'
                    + '<div><strong>' + Number(data.satisfactionRate || 0).toFixed(1) + '%</strong><span>satisfaction</span></div>'
                    + '<div><strong>' + (data.averageScore === null ? '—' : Number(data.averageScore).toFixed(2)) + '</strong><span>average score</span></div>';
            }
            var list = $('modelQualityList');
            if (list) {
                if (!data.models || data.models.length === 0) {
                    list.innerHTML = '<li>No rated responses yet.</li>';
                } else {
                    list.innerHTML = data.models.map(function (model) {
                        return '<li><span>' + esc(model.model_identifier) + '</span>'
                            + '<span>' + Number(model.satisfaction_rate || 0).toFixed(1) + '% · ' + num(model.total) + ' rated</span></li>';
                    }).join('');
                }
            }
            var note = $('feedbackPrivacyNote');
            if (note && data.privacy && data.privacy.notice) note.textContent = data.privacy.notice;
            state.loadedFeedback = true;
        } catch (error) {
            var stats = $('qualityStats');
            if (stats) stats.textContent = error.message;
        }
    }

    function suggestionItem(item) {
        return '<li class="suggestion-item">'
            + '<div class="suggestion-head"><span class="suggestion-type">' + esc(item.type) + '</span>'
            + '<strong>' + esc(item.title) + '</strong>'
            + '<span class="suggestion-status">' + esc(item.status) + '</span></div>'
            + (item.body ? '<p>' + esc(item.body) + '</p>' : '')
            + '<button class="btn btn-quiet" type="button" data-vote="' + esc(item.id) + '" data-voted="' + (item.has_voted ? '1' : '0') + '"'
            + ' aria-pressed="' + (item.has_voted ? 'true' : 'false') + '">'
            + (item.has_voted ? '▲ Upvoted' : '▲ Upvote') + ' (' + num(item.upvote_count) + ')</button>'
            + '</li>';
    }

    async function loadSuggestions() {
        var list = $('suggestionsList');
        if (!list) return;
        list.innerHTML = '<li>Loading…</li>';
        try {
            var data = await api('/feedback/suggestions');
            var items = (data && data.suggestions) || [];
            list.innerHTML = items.length === 0
                ? '<li>No suggestions yet. Be the first.</li>'
                : items.map(suggestionItem).join('');
        } catch (error) {
            list.innerHTML = '<li role="alert">' + esc(error.message) + '</li>';
        }
    }

    async function submitSuggestion(event) {
        event.preventDefault();
        var title = $('suggestionTitle') ? $('suggestionTitle').value.trim() : '';
        if (title.length < 4) {
            window.alert('Give the suggestion a title of at least 4 characters.');
            return;
        }
        var button = $('suggestionSubmit');
        if (button) button.disabled = true;
        try {
            await api('/feedback/suggestions', {
                method: 'POST',
                body: {
                    type: $('suggestionType') ? $('suggestionType').value : 'feature',
                    title: title,
                    body: $('suggestionBody') ? $('suggestionBody').value.trim() : ''
                }
            });
            if ($('suggestionTitle')) $('suggestionTitle').value = '';
            if ($('suggestionBody')) $('suggestionBody').value = '';
            await loadSuggestions();
        } catch (error) {
            window.alert(error.message);
        } finally {
            if (button) button.disabled = false;
        }
    }

    async function toggleVote(button) {
        var voted = button.getAttribute('data-voted') === '1';
        button.disabled = true;
        try {
            await api('/feedback/suggestions/' + encodeURIComponent(button.getAttribute('data-vote')) + '/vote', {
                method: voted ? 'DELETE' : 'POST',
                body: {}
            });
            await loadSuggestions();
        } catch (error) {
            window.alert(error.message);
        } finally {
            button.disabled = false;
        }
    }

    // -----------------------------------------------------------------------
    // Changelog
    // -----------------------------------------------------------------------

    function renderChangelog(view) {
        var list = $('changelogList');
        if (!list) return;
        var releases = (view && view.releases) || [];
        list.innerHTML = releases.map(function (release, index) {
            return '<article class="changelog-release' + (index === 0 ? ' is-latest' : '') + '">'
                + '<div class="changelog-release-head"><h3>' + esc(release.title) + '</h3>'
                + '<span>v' + esc(release.version) + ' · ' + esc(release.date) + '</span></div>'
                + '<p>' + esc(release.summary) + '</p>'
                + (release.sections || []).map(function (section) {
                    return '<section><h4>' + esc(section.heading) + '</h4><ul>'
                        + (section.items || []).map(function (item) { return '<li>' + esc(item) + '</li>'; }).join('')
                        + '</ul></section>';
                }).join('')
                + '</article>';
        }).join('');
        var badge = $('changelogBadge');
        if (badge) badge.hidden = !(view && view.badge);
    }

    async function loadChangelog() {
        try {
            var view = await api('/changelog');
            state.changelog = view;
            renderChangelog(view);
        } catch (error) {
            var list = $('changelogList');
            if (list) list.innerHTML = '<p role="alert">' + esc(error.message) + '</p>';
        }
    }

    function openChangelog() {
        var drawer = $('changelogDrawer');
        if (drawer) drawer.hidden = false;
        loadChangelog();
    }

    function closeChangelog() {
        var drawer = $('changelogDrawer');
        if (drawer) drawer.hidden = true;
    }

    async function markChangelogSeen() {
        try {
            await api('/changelog/seen', { method: 'POST', body: {} });
            await loadChangelog();
            closeChangelog();
        } catch (error) {
            window.alert(error.message);
        }
    }

    // -----------------------------------------------------------------------
    // Wiring
    // -----------------------------------------------------------------------

    function bindFeedback() {
        var submit = $('feedbackSubmit');
        if (submit) submit.addEventListener('click', submitFeedback);

        var open = $('openReportDrawer');
        if (open) open.addEventListener('click', function () { openReport(''); });

        var reportForm = $('reportForm');
        if (reportForm) reportForm.addEventListener('submit', submitReport);
        ['reportDrawerClose', 'reportCancel'].forEach(function (id) {
            var button = $(id);
            if (button) button.addEventListener('click', closeReport);
        });

        var suggestionForm = $('suggestionForm');
        if (suggestionForm) suggestionForm.addEventListener('submit', submitSuggestion);
        var suggestionsRefresh = $('suggestionsRefresh');
        if (suggestionsRefresh) suggestionsRefresh.addEventListener('click', loadSuggestions);
        var suggestionsList = $('suggestionsList');
        if (suggestionsList) {
            suggestionsList.addEventListener('click', function (event) {
                var button = event.target.closest('[data-vote]');
                if (button) toggleVote(button);
            });
        }

        var changelogOpen = $('openChangelog');
        if (changelogOpen) changelogOpen.addEventListener('click', openChangelog);
        var changelogClose = $('changelogClose');
        if (changelogClose) changelogClose.addEventListener('click', closeChangelog);
        var changelogSeen = $('changelogMarkSeen');
        if (changelogSeen) changelogSeen.addEventListener('click', markChangelogSeen);
    }

    function bind() {
        bindBilling();
        bindFeedback();
        // The badge is cheap and useful before any panel is opened; the
        // dashboard itself waits until the account visits its panel.
        loadChangelog();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bind);
    } else {
        bind();
    }

    window.ChatBotBilling = {
        load: function () {
            loadBilling();
        }
    };

    window.ChatBotFeedback = {
        load: function () {
            loadAnalytics();
            loadSuggestions();
            loadChangelog();
        },
        submitRating: submitRating,
        openReport: openReport,
        openChangelog: openChangelog
    };
})();
