(function () {
    'use strict';

    const canvas = document.getElementById('winterfallCanvas');
    if (!canvas) return;

    const context = canvas.getContext('2d', { alpha: true });
    if (!context) return;

    let width = 0;
    let height = 0;
    let pixelRatio = 1;
    let particles = [];
    let frameId = 0;
    let lastTime = 0;
    let resizeTimer = 0;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

    function random(min, max) {
        return min + Math.random() * (max - min);
    }

    function createParticle(initial = false) {
        const depth = Math.random();
        const isFastFlake = Math.random() < 0.22;

        return {
            x: random(-30, width + 30),
            y: initial ? random(-height * 0.15, height) : random(-120, -10),
            radius: isFastFlake ? random(1.2, 2.8) : random(1.2, 5.2) * (0.55 + depth * 0.65),
            speed: (isFastFlake ? random(210, 330) : random(48, 145)) * (0.65 + depth * 0.7),
            drift: random(-16, 24),
            phase: random(0, Math.PI * 2),
            wobble: random(12, 42),
            alpha: random(0.42, 0.92),
            fast: isFastFlake
        };
    }

    function desiredParticleCount() {
        const area = width * height;
        const base = area / (reducedMotion.matches ? 18000 : 8200);
        const limit = width < 700 ? 260 : 650;
        return Math.max(reducedMotion.matches ? 80 : 180, Math.min(limit, Math.round(base)));
    }

    function resize() {
        width = window.innerWidth;
        height = window.innerHeight;
        pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5);

        canvas.width = Math.round(width * pixelRatio);
        canvas.height = Math.round(height * pixelRatio);
        canvas.style.width = width + 'px';
        canvas.style.height = height + 'px';
        context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);

        const count = desiredParticleCount();
        if (particles.length > count) {
            particles.length = count;
        } else {
            while (particles.length < count) particles.push(createParticle(true));
        }
    }

    function resetParticle(particle) {
        const fresh = createParticle(false);
        particle.x = fresh.x;
        particle.y = fresh.y;
        particle.radius = fresh.radius;
        particle.speed = fresh.speed;
        particle.drift = fresh.drift;
        particle.phase = fresh.phase;
        particle.wobble = fresh.wobble;
        particle.alpha = fresh.alpha;
        particle.fast = fresh.fast;
    }

    function draw(timestamp) {
        if (!lastTime) lastTime = timestamp;
        const elapsed = Math.min((timestamp - lastTime) / 1000, 0.033);
        lastTime = timestamp;

        context.clearRect(0, 0, width, height);

        for (let i = 0; i < particles.length; i++) {
            const particle = particles[i];

            particle.phase += elapsed * (particle.fast ? 1.9 : 1.15);
            particle.y += particle.speed * elapsed;
            particle.x += (particle.drift + Math.sin(particle.phase) * particle.wobble) * elapsed;

            if (particle.y > height + 20 || particle.x < -60 || particle.x > width + 60) {
                resetParticle(particle);
            }

            context.beginPath();
            context.fillStyle = 'rgba(255,255,255,' + particle.alpha + ')';

            if (particle.fast) {
                context.moveTo(particle.x, particle.y);
                context.lineTo(particle.x - particle.drift * 0.025, particle.y - particle.radius * 3.8);
                context.strokeStyle = 'rgba(235,246,255,' + (particle.alpha * 0.72) + ')';
                context.lineWidth = Math.max(0.7, particle.radius * 0.42);
                context.stroke();
            } else {
                context.arc(particle.x, particle.y, particle.radius, 0, Math.PI * 2);
                context.fill();
            }
        }

        frameId = window.requestAnimationFrame(draw);
    }

    function start() {
        if (frameId) return;
        lastTime = 0;
        frameId = window.requestAnimationFrame(draw);
    }

    function stop() {
        if (!frameId) return;
        window.cancelAnimationFrame(frameId);
        frameId = 0;
        lastTime = 0;
    }

    function handleResize() {
        window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(resize, 120);
    }

    function handleVisibility() {
        if (document.hidden) {
            stop();
        } else {
            resize();
            start();
        }
    }

    resize();
    window.addEventListener('resize', handleResize, { passive: true });
    document.addEventListener('visibilitychange', handleVisibility);
    start();
})();
