/**
 * Notification Center and Activity Center client (Sections 19.1 and 19.2).
 *
 * Two read-mostly surfaces over `/api/notifications` and `/api/activity`:
 *
 * - the bell in the topbar with an unread badge and a drawer listing the
 *   history, with per-item read/delete and a quiet-hours preference form;
 * - the Activity Center drawer listing asynchronous work the platform did.
 *
 * Nothing here decides who may see what: every request is account-scoped on
 * the server, and a 401 simply hides the surfaces. The drawer only reflects
 * what the server already allowed.
 */

(function (global) {
    'use strict';

    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    var API = '/api';
    var state = {
        available: null,
        signedOut: false,
        unread: 0,
        items: [],
        unreadOnly: false,
        prefs: null,
        activity: [],
        activityType: '',
        poll: null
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

    async function request(path, options) {
        var init = Object.assign({
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        }, options || {});
        var res = await fetch(API + path, init);
        if (res.status === 401) {
            state.signedOut = true;
            state.available = false;
            throw Object.assign(new Error('Sign in required'), { status: 401 });
        }
        if (!res.ok) throw await readError(res);
        state.available = true;
        return res.status === 204 ? null : res.json();
    }

    function setNote(id, message, kind) {
        var note = get(id);
        if (!note) return;
        note.textContent = message || '';
        note.setAttribute('data-kind', kind || '');
    }

    function timeLabel(iso) {
        var then = Date.parse(iso);
        if (Number.isNaN(then)) return '';
        var diff = Date.now() - then;
        if (diff < 60 * 1000) return 'just now';
        if (diff < 60 * 60 * 1000) return Math.round(diff / 60000) + ' min ago';
        if (diff < 24 * 60 * 60 * 1000) return Math.round(diff / 3600000) + ' h ago';
        try {
            return new Date(then).toLocaleString();
        } catch (e) {
            return new Date(then).toISOString();
        }
    }

    // -----------------------------------------------------------------------
    // Bell
    // -----------------------------------------------------------------------

    function renderBadge() {
        var badge = get('notificationBadge');
        var bell = get('btnNotifications');
        if (badge) {
            badge.textContent = state.unread > 99 ? '99+' : String(state.unread);
            badge.hidden = state.unread === 0;
        }
        if (bell) {
            bell.setAttribute(
                'aria-label',
                state.unread > 0
                    ? 'Notifications, ' + state.unread + ' unread'
                    : 'Notifications'
            );
        }
    }

    async function refreshBadge() {
        if (state.available === false && state.signedOut) return;
        try {
            var body = await request('/notifications/unread-count');
            state.unread = body.unread || 0;
            renderBadge();
        } catch (e) {
            // A signed-out visitor simply has no bell to count.
            state.unread = 0;
            renderBadge();
        }
    }

    // -----------------------------------------------------------------------
    // Notification history
    // -----------------------------------------------------------------------

    function renderNotifications() {
        var list = get('notificationsList');
        var empty = get('notificationsEmpty');
        if (!list) return;
        if (state.signedOut) {
            list.innerHTML = '<li class="notification-item"><p class="notification-body">Sign in to see your notifications.</p></li>';
            if (empty) empty.hidden = true;
            return;
        }
        if (state.items.length === 0) {
            list.innerHTML = '';
            if (empty) empty.hidden = false;
            return;
        }
        if (empty) empty.hidden = true;
        list.innerHTML = state.items.map(function (item) {
            var channels = Array.isArray(item.delivery_channels) ? item.delivery_channels.join(', ') : '';
            return '' +
                '<li class="notification-item" data-notification-id="' + esc(item.id) + '"' +
                (item.is_read ? ' data-read="true"' : '') + '>' +
                '<div class="notification-head">' +
                '<span class="notification-title">' + esc(item.title) + '</span>' +
                '<span class="notification-time">' + esc(timeLabel(item.created_at)) + '</span>' +
                '</div>' +
                '<p class="notification-body">' + esc(item.body) + '</p>' +
                (channels ? '<p class="notification-channels">' + esc(channels) + '</p>' : '') +
                '<div class="notification-actions">' +
                (item.is_read ? '' : '<button class="btn-link" type="button" data-notification-action="read">Mark read</button>') +
                '<button class="btn-link danger" type="button" data-notification-action="delete">Delete</button>' +
                '</div>' +
                '</li>';
        }).join('');
    }

    async function loadNotifications() {
        try {
            var body = await request('/notifications?limit=100' + (state.unreadOnly ? '&unreadOnly=1' : ''));
            state.items = body.notifications || [];
            state.unread = body.unread || 0;
            renderBadge();
        } catch (e) {
            state.items = [];
        }
        renderNotifications();
    }

    async function markRead(id) {
        await request('/notifications/' + encodeURIComponent(id) + '/read', { method: 'POST' });
        await loadNotifications();
    }

    async function removeNotification(id) {
        await request('/notifications/' + encodeURIComponent(id), { method: 'DELETE' });
        await loadNotifications();
    }

    async function markAllRead() {
        await request('/notifications/read-all', { method: 'POST' });
        await loadNotifications();
    }

    async function clearNotifications() {
        await request('/notifications', { method: 'DELETE' });
        await loadNotifications();
    }

    // -----------------------------------------------------------------------
    // Preferences
    // -----------------------------------------------------------------------

    async function loadPreferences() {
        try {
            var body = await request('/notifications/preferences');
            state.prefs = body.preferences;
        } catch (e) {
            state.prefs = null;
        }
        renderPreferences();
    }

    function renderPreferences() {
        var prefs = state.prefs;
        if (!prefs) return;
        var channels = prefs.channels || {};
        if (get('prefInApp')) get('prefInApp').checked = channels.in_app !== false;
        if (get('prefPush')) get('prefPush').checked = channels.browser_push === true;
        if (get('prefEmail')) get('prefEmail').checked = channels.email === true;
        var quiet = prefs.quietHours || {};
        if (get('quietStart')) get('quietStart').value = quiet.start || '';
        if (get('quietEnd')) get('quietEnd').value = quiet.end || '';
        if (get('notificationPrefsNote')) {
            setNote(
                'notificationPrefsNote',
                quiet.start && quiet.end
                    ? 'Quiet hours ' + quiet.start + '–' + quiet.end + ' (' + quiet.timezone + ').'
                    : 'No quiet hours set.',
                ''
            );
        }
    }

    async function savePreferences(event) {
        if (event) event.preventDefault();
        var start = get('quietStart') ? get('quietStart').value.trim() : '';
        var end = get('quietEnd') ? get('quietEnd').value.trim() : '';
        if ((start === '') !== (end === '')) {
            setNote('notificationPrefsNote', 'Set both a quiet-hours start and end, or neither.', 'error');
            return;
        }
        var body = {
            channels: {
                in_app: get('prefInApp') ? get('prefInApp').checked : true,
                browser_push: get('prefPush') ? get('prefPush').checked : false,
                email: get('prefEmail') ? get('prefEmail').checked : false
            },
            quietHours: {
                start: start === '' ? null : start,
                end: end === '' ? null : end,
                timezone:
                    (global.ChatBotSettings && global.ChatBotSettings.timezone &&
                        global.ChatBotSettings.timezone()) ||
                    Intl.DateTimeFormat().resolvedOptions().timeZone ||
                    'UTC'
            }
        };
        try {
            var res = await request('/notifications/preferences', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify(body)
            });
            state.prefs = res.preferences;
            renderPreferences();
            setNote('notificationPrefsNote', 'Preferences saved.', 'ok');
        } catch (error) {
            setNote('notificationPrefsNote', error.message || 'Could not save preferences.', 'error');
        }
    }

    // -----------------------------------------------------------------------
    // Activity Center
    // -----------------------------------------------------------------------

    var ACTIVITY_TYPES = [
        ['', 'All'],
        ['scheduled_task', 'Tasks'],
        ['image_generation', 'Images'],
        ['document_analysis', 'Documents'],
        ['file_upload', 'Uploads'],
        ['research', 'Research'],
        ['voice', 'Voice']
    ];

    function renderActivity() {
        var list = get('activityList');
        var empty = get('activityEmpty');
        if (!list) return;
        if (state.signedOut) {
            list.innerHTML = '<li class="activity-item"><p class="activity-detail">Sign in to see your activity.</p></li>';
            if (empty) empty.hidden = true;
            return;
        }
        if (state.activity.length === 0) {
            list.innerHTML = '';
            if (empty) empty.hidden = false;
            return;
        }
        if (empty) empty.hidden = true;
        list.innerHTML = state.activity.map(function (item) {
            return '' +
                '<li class="activity-item" data-activity-status="' + esc(item.status) + '">' +
                '<div class="notification-head">' +
                '<span class="notification-title">' + esc(item.title) + '</span>' +
                '<span class="notification-time">' + esc(timeLabel(item.created_at)) + '</span>' +
                '</div>' +
                '<p class="activity-detail">' + esc(item.type) + ' · ' + esc(item.status) + '</p>' +
                (item.action_url
                    ? '<p class="activity-detail"><a href="' + esc(item.action_url) + '" target="_blank" rel="noopener noreferrer">Open</a></p>'
                    : '') +
                '</li>';
        }).join('');
    }

    async function loadActivity() {
        try {
            var params = new URLSearchParams({ limit: '100' });
            if (state.activityType) params.set('type', state.activityType);
            var body = await request('/activity?' + params.toString());
            state.activity = body.events || [];
        } catch (e) {
            state.activity = [];
        }
        renderActivity();
    }

    async function clearActivity() {
        await request('/activity', { method: 'DELETE' });
        await loadActivity();
    }

    // -----------------------------------------------------------------------
    // Drawers and wiring
    // -----------------------------------------------------------------------

    function openDrawer(id) {
        var drawer = get(id);
        if (!drawer) return;
        drawer.hidden = false;
        var close = drawer.querySelector('[data-autofocus]');
        if (close && typeof close.focus === 'function') close.focus();
    }

    function closeDrawer(id) {
        var drawer = get(id);
        if (drawer) drawer.hidden = true;
    }

    function openNotifications() {
        openDrawer('notificationsDrawer');
        loadNotifications();
        loadPreferences();
    }

    function openActivity() {
        openDrawer('activityDrawer');
        loadActivity();
    }

    function on(id, action) {
        var el = get(id);
        if (!el) return;
        el.addEventListener('click', action);
    }

    function install() {
        on('btnNotifications', function () {
            var drawer = get('notificationsDrawer');
            if (drawer && !drawer.hidden) closeDrawer('notificationsDrawer');
            else openNotifications();
        });
        on('notificationsClose', function () { closeDrawer('notificationsDrawer'); });
        on('notificationsMarkAll', function () {
            markAllRead().catch(function (error) {
                setNote('notificationPrefsNote', error.message, 'error');
            });
        });
        on('notificationsClear', function () {
            clearNotifications().catch(function (error) {
                setNote('notificationPrefsNote', error.message, 'error');
            });
        });
        on('notificationPrefsSave', savePreferences);

        var unreadToggle = get('notificationsUnreadOnly');
        if (unreadToggle) {
            unreadToggle.addEventListener('change', function () {
                state.unreadOnly = unreadToggle.checked;
                loadNotifications();
            });
        }

        var list = get('notificationsList');
        if (list) {
            list.addEventListener('click', function (event) {
                var button = event.target.closest('[data-notification-action]');
                if (!button) return;
                var item = button.closest('[data-notification-id]');
                if (!item) return;
                var id = item.getAttribute('data-notification-id');
                var action = button.getAttribute('data-notification-action');
                var task = action === 'delete' ? removeNotification(id) : markRead(id);
                task.catch(function (error) {
                    setNote('notificationPrefsNote', error.message, 'error');
                });
            });
        }

        on('wsActivity', openActivity);
        on('activityClose', function () { closeDrawer('activityDrawer'); });
        on('activityClear', function () {
            clearActivity().catch(function () { /* nothing to report */ });
        });

        var typeFilter = get('activityTypeFilter');
        if (typeFilter) {
            typeFilter.innerHTML = ACTIVITY_TYPES.map(function (entry) {
                return '<option value="' + esc(entry[0]) + '">' + esc(entry[1]) + '</option>';
            }).join('');
            typeFilter.addEventListener('change', function () {
                state.activityType = typeFilter.value;
                loadActivity();
            });
        }

        document.addEventListener('keydown', function (event) {
            if (event.key !== 'Escape') return;
            closeDrawer('notificationsDrawer');
            closeDrawer('activityDrawer');
        });

        refreshBadge();
        if (state.poll === null) {
            state.poll = setInterval(refreshBadge, 60000);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', install);
    } else {
        install();
    }

    global.ChatBotNotifications = {
        refresh: refreshBadge,
        open: openNotifications,
        close: function () { closeDrawer('notificationsDrawer'); },
        openActivity: openActivity
    };
})(window);
