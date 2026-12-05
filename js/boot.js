(function (global) {
    'use strict';

    // In-flight promise cache: dedupes concurrent boot-time fetches so that
    // /api/health, /api/auth/me, /api/bootstrap and friends are requested at most
    // once per page load, no matter how many modules ask for them.
    var inflight = {};

    function cacheKey(url, opts) {
        var method = (opts && opts.method) || 'GET';
        var body = opts && opts.body ? JSON.stringify(opts.body) : '';
        return method + ' ' + url + ' ' + body;
    }

    function bootFetch(url, opts) {
        var key = cacheKey(url, opts);
        var cached = inflight[key];
        if (cached) return cached;

        var promise = (function () {
            var init = {
                method: (opts && opts.method) || 'GET',
                headers: opts && opts.headers ? opts.headers : {},
                credentials: opts && opts.credentials ? opts.credentials : 'same-origin'
            };
            if (opts && opts.body) init.body = JSON.stringify(opts.body);
            if (!init.headers['Accept']) init.headers['Accept'] = 'application/json';
            return global.fetch(url, init).then(function (res) {
                delete inflight[key];
                return res;
            }, function (err) {
                delete inflight[key];
                throw err;
            });
        })();

        inflight[key] = promise;
        return promise;
    }

    function bootHealth() {
        return bootFetch('/api/health', { method: 'GET' }).then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
        });
    }

    function bootAuthMe() {
        return bootFetch('/api/auth/me', { method: 'GET', credentials: 'same-origin' }).then(function (res) {
            if (res.status === 404 || res.status === 503) return null;
            if (!res.ok) return null;
            return res.json();
        }, function () {
            return null;
        });
    }

    function bootBootstrap() {
        return bootFetch('/api/bootstrap', { method: 'GET' }).then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
        });
    }

    global.ChatBotBoot = {
        bootFetch: bootFetch,
        bootHealth: bootHealth,
        bootAuthMe: bootAuthMe,
        bootBootstrap: bootBootstrap
    };

})(window);
