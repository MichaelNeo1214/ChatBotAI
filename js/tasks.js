/**
 * Scheduled tasks and reminders client (Sections 7 and 23.4).
 *
 * The browser is never the clock: this drawer only creates, edits and
 * triggers tasks. Execution, retries, notifications and audit entries happen
 * in the server-side scheduler while the tab is closed.
 *
 * A natural-language description is parsed server-side into a reviewable
 * draft; the form is filled from that draft but nothing is saved until the
 * user presses Save, so a misread schedule is always visible before it counts.
 */

(function (global) {
    'use strict';

    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    var API = '/api/tasks';
    var state = {
        available: null,
        signedOut: false,
        tasks: [],
        filter: '',
        editingId: null,
        busy: false
    };

    var KINDS = [
        ['reminder', 'Reminder'],
        ['daily_briefing', 'Daily briefing'],
        ['recurring_report', 'Recurring report'],
        ['source_monitoring', 'Source monitoring'],
        ['follow_up', 'Follow-up'],
        ['learning', 'Learning']
    ];

    var HINTS = {
        one_time: '',
        daily: 'HH:MM, e.g. 08:30',
        weekly: 'days and time, e.g. mon,wed 08:30',
        monthly: 'day and time, e.g. 1 09:00',
        custom: 'cron or every:N minutes, e.g. every:30'
    };

    function get(id) {
        return document.getElementById(id);
    }

    // Every task endpoint requires a session. Asking without one only produces
    // a 401 that the drawer already renders as "Sign in", so wait until auth
    // has confirmed a user. If the auth module has not loaded yet, still try:
    // failing open is better than hiding a working feature.
    function signedIn() {
        if (!global.ChatBotAuth || typeof global.ChatBotAuth.getUser !== 'function') return true;
        return !!global.ChatBotAuth.getUser();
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

    function setNote(message, kind) {
        var note = get('taskNote');
        if (!note) return;
        note.textContent = message || '';
        note.setAttribute('data-kind', kind || '');
    }

    function localZone() {
        try {
            return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        } catch (e) {
            return 'UTC';
        }
    }

    function whenLabel(iso) {
        var ms = Date.parse(iso);
        if (Number.isNaN(ms)) return iso;
        try {
            return new Date(ms).toLocaleString();
        } catch (e) {
            return new Date(ms).toISOString();
        }
    }

    function scheduleLabel(task) {
        var expr = task.cron_expression || '';
        switch (task.schedule_type) {
            case 'one_time':
                return 'Once · ' + whenLabel(task.next_run_at);
            case 'daily':
                return 'Daily at ' + expr;
            case 'weekly':
                return 'Weekly · ' + expr;
            case 'monthly':
                return 'Monthly · ' + expr;
            default:
                return 'Custom · ' + expr;
        }
    }

    var STATUS_LABELS = {
        active: 'Active',
        paused: 'Paused',
        completed: 'Completed',
        failed: 'Failed'
    };

    // -----------------------------------------------------------------------
    // List
    // -----------------------------------------------------------------------

    function renderTasks() {
        var list = get('tasksList');
        var empty = get('tasksEmpty');
        if (!list) return;
        if (state.signedOut) {
            list.innerHTML = '<li class="task-item"><p class="task-prompt">Sign in to use scheduled tasks.</p></li>';
            if (empty) empty.hidden = true;
            return;
        }
        var visible = state.filter === ''
            ? state.tasks
            : state.tasks.filter(function (task) { return task.status === state.filter; });
        if (visible.length === 0) {
            list.innerHTML = '';
            if (empty) empty.hidden = false;
            return;
        }
        if (empty) empty.hidden = true;
        list.innerHTML = visible.map(function (task) {
            var status = task.status || 'active';
            var pauseLabel = status === 'paused' ? 'Resume' : 'Pause';
            var pauseAction = status === 'paused' ? 'resume' : 'pause';
            return '' +
                '<li class="task-item" data-task-id="' + esc(task.id) + '" data-status="' + esc(status) + '">' +
                '<div class="notification-head">' +
                '<span class="task-title">' + esc(task.title) + '</span>' +
                '<span class="task-badge" data-status="' + esc(status) + '">' + esc(STATUS_LABELS[status] || status) + '</span>' +
                '</div>' +
                '<p class="task-meta">' + esc(scheduleLabel(task)) + ' · ' + esc(task.timezone) +
                (status === 'active' ? ' · next ' + esc(whenLabel(task.next_run_at)) : '') + '</p>' +
                '<p class="task-prompt">' + esc(task.prompt) + '</p>' +
                (task.last_output ? '<p class="task-output">Last run: ' + esc(task.last_output) + '</p>' : '') +
                (task.last_error ? '<p class="task-output error">Last error: ' + esc(task.last_error) + '</p>' : '') +
                '<div class="task-actions">' +
                '<button class="btn-link" type="button" data-task-action="run">Run now</button>' +
                '<button class="btn-link" type="button" data-task-action="' + pauseAction + '">' + pauseLabel + '</button>' +
                '<button class="btn-link" type="button" data-task-action="edit">Edit</button>' +
                '<button class="btn-link danger" type="button" data-task-action="delete">Delete</button>' +
                '</div>' +
                '</li>';
        }).join('');
    }

    async function loadTasks() {
        if (!signedIn()) {
            state.signedOut = true;
            state.tasks = [];
            renderTasks();
            return;
        }
        // A previous guest visit set signedOut; a confirmed session must clear
        // it or the list would keep showing the sign-in message after login.
        state.signedOut = false;
        try {
            var body = await request('?limit=100');
            state.tasks = body.tasks || [];
        } catch (e) {
            state.tasks = [];
        }
        renderTasks();
    }

    async function runNow(id) {
        if (state.busy) return;
        state.busy = true;
        setNote('Running…', '');
        try {
            var body = await request('/' + encodeURIComponent(id) + '/run-now', { method: 'POST' });
            var outcome = body.outcome || {};
            setNote(
                outcome.status === 'completed'
                    ? 'Task ran.'
                    : 'Task did not run: ' + (outcome.reason || outcome.status || 'unknown'),
                outcome.status === 'completed' ? 'ok' : 'error'
            );
            await loadTasks();
        } catch (error) {
            setNote(error.message, 'error');
        } finally {
            state.busy = false;
        }
    }

    async function pauseTask(id, action) {
        try {
            await request('/' + encodeURIComponent(id) + '/' + action, { method: 'POST' });
            await loadTasks();
        } catch (error) {
            setNote(error.message, 'error');
        }
    }

    async function deleteTask(id) {
        try {
            await request('/' + encodeURIComponent(id), { method: 'DELETE' });
            if (state.editingId === id) resetForm();
            await loadTasks();
            setNote('Task deleted.', 'ok');
        } catch (error) {
            setNote(error.message, 'error');
        }
    }

    // -----------------------------------------------------------------------
    // Form
    // -----------------------------------------------------------------------

    function updateScheduleFields() {
        var type = get('taskScheduleType') ? get('taskScheduleType').value : 'one_time';
        var datetime = get('taskDatetime');
        var value = get('taskScheduleValue');
        if (datetime) datetime.hidden = type !== 'one_time';
        if (value) {
            value.hidden = type === 'one_time';
            value.placeholder = HINTS[type] || '';
        }
    }

    function resetForm() {
        state.editingId = null;
        if (get('taskForm')) get('taskForm').reset();
        if (get('taskScheduleType')) get('taskScheduleType').value = 'one_time';
        if (get('taskTimezone')) get('taskTimezone').value = localZone();
        if (get('taskChannelInApp')) get('taskChannelInApp').checked = true;
        if (get('taskChannelPush')) get('taskChannelPush').checked = false;
        if (get('taskChannelEmail')) get('taskChannelEmail').checked = false;
        if (get('taskSave')) get('taskSave').textContent = 'Schedule task';
        if (get('taskCancelEdit')) get('taskCancelEdit').hidden = true;
        updateScheduleFields();
        setNote('', '');
    }

    function fillForm(task) {
        state.editingId = task.id;
        if (get('taskTitle')) get('taskTitle').value = task.title || '';
        if (get('taskPrompt')) get('taskPrompt').value = task.prompt || '';
        if (get('taskScheduleType')) get('taskScheduleType').value = task.schedule_type || 'one_time';
        if (get('taskTimezone')) get('taskTimezone').value = task.timezone || localZone();
        if (get('taskKind')) get('taskKind').value = task.task_kind || 'reminder';
        var channels = Array.isArray(task.notification_channels) ? task.notification_channels : ['in_app'];
        if (get('taskChannelInApp')) get('taskChannelInApp').checked = channels.indexOf('in_app') !== -1;
        if (get('taskChannelPush')) get('taskChannelPush').checked = channels.indexOf('browser_push') !== -1;
        if (get('taskChannelEmail')) get('taskChannelEmail').checked = channels.indexOf('email') !== -1;

        var expr = task.cron_expression || '';
        if (task.schedule_type === 'one_time') {
            var ms = Date.parse(expr);
            if (!Number.isNaN(ms)) {
                var date = new Date(ms);
                var pad = function (n) { return String(n).padStart(2, '0'); };
                if (get('taskDatetime')) {
                    get('taskDatetime').value =
                        date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
                        'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
                }
            }
        } else if (get('taskScheduleValue')) {
            get('taskScheduleValue').value = expr;
        }

        if (get('taskSave')) get('taskSave').textContent = 'Save changes';
        if (get('taskCancelEdit')) get('taskCancelEdit').hidden = false;
        updateScheduleFields();
        setNote('Editing "' + (task.title || 'task') + '".', '');
    }

    function channelsOf() {
        var channels = [];
        if (get('taskChannelInApp') && get('taskChannelInApp').checked) channels.push('in_app');
        if (get('taskChannelPush') && get('taskChannelPush').checked) channels.push('browser_push');
        if (get('taskChannelEmail') && get('taskChannelEmail').checked) channels.push('email');
        return channels.length > 0 ? channels : ['in_app'];
    }

    async function submitForm(event) {
        if (event) event.preventDefault();
        var title = get('taskTitle') ? get('taskTitle').value.trim() : '';
        var prompt = get('taskPrompt') ? get('taskPrompt').value.trim() : '';
        if (prompt === '') {
            setNote('Describe what the task should do.', 'error');
            return;
        }
        if (title === '') title = prompt.length > 60 ? prompt.slice(0, 57) + '…' : prompt;

        var type = get('taskScheduleType') ? get('taskScheduleType').value : 'one_time';
        var body = {
            title: title,
            prompt: prompt,
            scheduleType: type,
            timezone: get('taskTimezone') && get('taskTimezone').value.trim()
                ? get('taskTimezone').value.trim()
                : localZone(),
            taskKind: get('taskKind') ? get('taskKind').value : 'reminder',
            notificationChannels: channelsOf()
        };

        if (type === 'one_time') {
            var datetime = get('taskDatetime') ? get('taskDatetime').value : '';
            if (datetime === '') {
                setNote('Pick a date and time.', 'error');
                return;
            }
            body.datetime = datetime;
        } else {
            var expression = get('taskScheduleValue') ? get('taskScheduleValue').value.trim() : '';
            if (expression === '') {
                setNote('Enter a schedule (' + (HINTS[type] || '') + ').', 'error');
                return;
            }
            body.cronExpression = expression;
        }

        try {
            if (state.editingId !== null) {
                await request('/' + encodeURIComponent(state.editingId), {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify(body)
                });
            } else {
                await request('', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify(body)
                });
            }
            resetForm();
            await loadTasks();
            setNote('Task saved. It runs on the server even when this tab is closed.', 'ok');
        } catch (error) {
            setNote(error.message, 'error');
        }
    }

    async function parsePrompt() {
        var text = get('taskPrompt') ? get('taskPrompt').value.trim() : '';
        if (text === '') {
            setNote('Describe the task first.', 'error');
            return;
        }
        try {
            var body = await request('/parse-prompt', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ text: text, timezone: localZone() })
            });
            var draft = body.draft || {};
            if (draft.title && get('taskTitle')) get('taskTitle').value = draft.title;
            if (draft.scheduleType && get('taskScheduleType')) get('taskScheduleType').value = draft.scheduleType;
            if (draft.cronExpression !== undefined) {
                var expr = draft.cronExpression || '';
                if (draft.scheduleType === 'one_time') {
                    var ms = Date.parse(expr);
                    if (!Number.isNaN(ms) && get('taskDatetime')) {
                        var date = new Date(ms);
                        var pad = function (n) { return String(n).padStart(2, '0'); };
                        get('taskDatetime').value =
                            date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
                            'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
                    }
                } else if (get('taskScheduleValue')) {
                    get('taskScheduleValue').value = expr;
                }
            }
            if (draft.timezone && get('taskTimezone')) get('taskTimezone').value = draft.timezone;
            if (draft.taskKind && get('taskKind')) get('taskKind').value = draft.taskKind;
            updateScheduleFields();
            setNote(
                draft.explanation || 'Draft filled in. Review it, then press Save.',
                'ok'
            );
        } catch (error) {
            setNote(error.message, 'error');
        }
    }

    // -----------------------------------------------------------------------
    // Drawer and wiring
    // -----------------------------------------------------------------------

    function open() {
        var drawer = get('tasksDrawer');
        if (!drawer) return;
        drawer.hidden = false;
        loadTasks();
        if (get('taskTimezone') && get('taskTimezone').value.trim() === '') {
            get('taskTimezone').value = localZone();
        }
    }

    function close() {
        var drawer = get('tasksDrawer');
        if (drawer) drawer.hidden = true;
    }

    function on(id, action) {
        var el = get(id);
        if (!el) return;
        el.addEventListener('click', action);
    }

    function install() {
        on('wsTasks', function () {
            var drawer = get('tasksDrawer');
            if (drawer && !drawer.hidden) close();
            else open();
        });
        on('tasksClose', close);
        on('taskParse', function () { parsePrompt(); });
        on('taskSave', submitForm);
        on('taskCancelEdit', function () { resetForm(); });

        var form = get('taskForm');
        if (form) form.addEventListener('submit', submitForm);

        var type = get('taskScheduleType');
        if (type) type.addEventListener('change', updateScheduleFields);

        var kind = get('taskKind');
        if (kind) {
            kind.innerHTML = KINDS.map(function (entry) {
                return '<option value="' + esc(entry[0]) + '">' + esc(entry[1]) + '</option>';
            }).join('');
        }

        var filters = document.querySelectorAll('[data-task-filter]');
        for (var i = 0; i < filters.length; i += 1) {
            filters[i].addEventListener('click', function (event) {
                var button = event.currentTarget;
                state.filter = button.getAttribute('data-task-filter') || '';
                for (var j = 0; j < filters.length; j += 1) {
                    filters[j].classList.toggle('active', filters[j] === button);
                }
                renderTasks();
            });
        }

        var list = get('tasksList');
        if (list) {
            list.addEventListener('click', function (event) {
                var button = event.target.closest('[data-task-action]');
                if (!button) return;
                var item = button.closest('[data-task-id]');
                if (!item) return;
                var id = item.getAttribute('data-task-id');
                var action = button.getAttribute('data-task-action');
                var task = state.tasks.filter(function (entry) { return entry.id === id; })[0];
                if (action === 'run') runNow(id);
                else if (action === 'pause' || action === 'resume') pauseTask(id, action);
                else if (action === 'delete') deleteTask(id);
                else if (action === 'edit' && task) fillForm(task);
            });
        }

        document.addEventListener('keydown', function (event) {
            if (event.key === 'Escape') close();
        });

        updateScheduleFields();
        if (get('taskTimezone') && get('taskTimezone').value.trim() === '') {
            get('taskTimezone').value = localZone();
        }

        // The drawer can open while /auth/me is still in flight, leaving the
        // guest placeholder on screen. Reload once the session is known.
        global.addEventListener('chatbot:auth-changed', function () {
            var drawer = get('tasksDrawer');
            if (drawer && !drawer.hidden) loadTasks();
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', install);
    } else {
        install();
    }

    global.ChatBotTasks = {
        open: open,
        close: close,
        refresh: loadTasks
    };
})(window);
