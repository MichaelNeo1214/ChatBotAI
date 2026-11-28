/**
 * Static checks for the scheduled-task, notification and activity UI
 * (Sections 7, 19 and 26.1).
 *
 * The drawers are shell markup wired by `js/tasks.js` and `js/notifications.js`.
 * A module that is never loaded, or a control with no listener, is a feature
 * that silently does not exist, so those links are asserted here.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const root = process.cwd();
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');

const html = read('index.html');
const tasksJs = read('js/tasks.js');
const notificationsJs = read('js/notifications.js');
const css = read('css/style.css');
const sw = read('sw.js');

function has(source: string, pattern: RegExp, label: string): void {
  assert.ok(pattern.test(source), `${label} does not match ${pattern}`);
}

describe('task and notification modules are loaded', () => {
  it('loads both modules before the main script', () => {
    const tasksAt = html.indexOf('src="js/tasks.js"');
    const notificationsAt = html.indexOf('src="js/notifications.js"');
    const mainAt = html.indexOf('src="js/script.js"');
    assert.ok(tasksAt > 0, 'js/tasks.js is referenced');
    assert.ok(notificationsAt > 0, 'js/notifications.js is referenced');
    assert.ok(mainAt > 0, 'js/script.js is referenced');
    assert.ok(tasksAt < mainAt, 'tasks.js loads before script.js');
    assert.ok(notificationsAt < mainAt, 'notifications.js loads before script.js');
  });

  it('precaches both modules and bumps the cache name', () => {
    has(sw, /'\/js\/tasks\.js'/, 'sw.js precache tasks');
    has(sw, /'\/js\/notifications\.js'/, 'sw.js precache notifications');
    has(sw, /CACHE_NAME = 'chatbotai-static-v12'/, 'sw.js cache version');
  });
});

describe('workspace entries and drawers exist', () => {
  const ids = [
    'wsTasks',
    'wsActivity',
    'btnNotifications',
    'notificationBadge',
    'tasksDrawer',
    'notificationsDrawer',
    'activityDrawer',
    'tasksList',
    'tasksEmpty',
    'notificationsList',
    'notificationsEmpty',
    'activityList',
    'activityEmpty',
    'taskForm',
    'taskPrompt',
    'taskTitle',
    'taskParse',
    'taskScheduleType',
    'taskDatetime',
    'taskScheduleValue',
    'taskTimezone',
    'taskKind',
    'taskChannelInApp',
    'taskChannelPush',
    'taskChannelEmail',
    'taskSave',
    'taskCancelEdit',
    'taskNote',
    'notificationsUnreadOnly',
    'notificationsMarkAll',
    'notificationsClear',
    'prefInApp',
    'prefPush',
    'prefEmail',
    'quietStart',
    'quietEnd',
    'notificationPrefsSave',
    'notificationPrefsNote',
    'activityTypeFilter',
    'activityClear',
  ];

  it('renders every control the modules bind', () => {
    for (const id of ids) {
      assert.ok(html.includes(`id="${id}"`), `index.html is missing #${id}`);
    }
  });

  it('labels each drawer by its own heading', () => {
    has(html, /aria-labelledby="tasksDrawerTitle"/, 'tasks drawer label');
    has(html, /aria-labelledby="notificationsDrawerTitle"/, 'notifications drawer label');
    has(html, /aria-labelledby="activityDrawerTitle"/, 'activity drawer label');
    has(html, /id="btnNotifications"[\s\S]{0,80}aria-haspopup="dialog"/, 'bell is a dialog trigger');
  });
});

describe('client talks to the real endpoints', () => {
  it('uses the tasks API for create, run, pause, resume and parse', () => {
    has(tasksJs, /'\/api\/tasks'|var API = '\/api\/tasks'/, 'tasks API base');
    has(tasksJs, /\/parse-prompt/, 'parse-prompt call');
    has(tasksJs, /\/run-now/, 'run-now call');
    has(tasksJs, /'pause'/, 'pause action');
    has(tasksJs, /'resume'/, 'resume action');
    has(tasksJs, /notificationChannels/, 'channel selection');
    has(tasksJs, /ChatBotTasks/, 'global API');
  });

  it('uses the notifications and activity APIs', () => {
    has(notificationsJs, /'\/notifications\/unread-count'/, 'unread count call');
    has(notificationsJs, /'\/notifications\/read-all'/, 'mark-all call');
    has(notificationsJs, /'\/notifications\/preferences'/, 'preferences call');
    has(notificationsJs, /'\/activity\?'/, 'activity list call');
    has(notificationsJs, /ChatBotNotifications/, 'global API');
  });

  it('does not invent a scheduler in the browser', () => {
    for (const source of [tasksJs, notificationsJs]) {
      assert.ok(
        !/setInterval\([^)]*tick/.test(source),
        'task execution must stay on the server',
      );
    }
  });
});

describe('styles exist for the new surfaces', () => {
  it('defines the badge, item and form classes', () => {
    for (const selector of ['.notification-badge', '.task-badge', '.task-item', '.task-form', '.activity-item']) {
      assert.ok(css.includes(selector), `css/style.css is missing ${selector}`);
    }
  });
});
