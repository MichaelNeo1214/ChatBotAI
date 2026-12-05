const root = ReactDOM.createRoot(document.getElementById('root'));

function LoginSignupComponent() {
    const canvasRef = React.useRef(null);
    const firebaseAppRef = React.useRef(null);

    // The reset link lands on this page with ?reset_token=…, so the first view
    // is chosen from the URL rather than always being the sign-in form.
    const initialToken = new URLSearchParams(window.location.search).get("reset_token") || "";
    const [view, setView] = React.useState(initialToken ? "reset-confirm" : "signin");
    const [name, setName] = React.useState("");
    const [email, setEmail] = React.useState("");
    const [password, setPassword] = React.useState("");
    const [newPassword, setNewPassword] = React.useState("");
    const [confirmPassword, setConfirmPassword] = React.useState("");
    const [resetToken] = React.useState(initialToken);
    const [error, setError] = React.useState(null);
    const [notice, setNotice] = React.useState(null);
    const [devResetUrl, setDevResetUrl] = React.useState(null);
    const [busy, setBusy] = React.useState(false);
    const [showPassword, setShowPassword] = React.useState(false);
    const [google, setGoogle] = React.useState({ ready: false, enabled: false, config: null });

    // Already signed in? Nothing to do on this page.
    React.useEffect(() => {
        fetch("/api/auth/me", { credentials: "same-origin" })
            .then(r => r.json())
            .then(d => { if (d.user) window.location.replace("/"); })
            .catch(() => {});
    }, []);

    // Public Firebase config. Absent keys are not an error: the button explains
    // which variables to set instead of failing silently.
    React.useEffect(() => {
        let active = true;
        fetch("/api/auth/firebase-config", { credentials: "same-origin" })
            .then(r => r.json())
            .then(d => {
                if (!active) return;
                setGoogle({ ready: true, enabled: Boolean(d && d.enabled), config: (d && d.config) || null });
            })
            .catch(() => { if (active) setGoogle({ ready: true, enabled: false, config: null }); });
        return () => { active = false; };
    }, []);

    const switchView = (next) => {
        setView(next);
        setError(null);
        setNotice(null);
        setDevResetUrl(null);
        setPassword("");
        setNewPassword("");
        setConfirmPassword("");
    };

    const exchangeGoogleToken = async (idToken) => {
        const res = await fetch("/api/auth/google", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({ idToken })
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
            const apiError = data && data.error;
            throw new Error((apiError && apiError.message) || "Could not complete Google sign-in.");
        }
        window.location.assign("/");
    };

    // A redirect-based sign-in comes back to this page; pick the result up.
    React.useEffect(() => {
        if (!google.enabled || !window.firebase) return;
        let active = true;
        try {
            if (!firebaseAppRef.current) firebaseAppRef.current = window.firebase.initializeApp(google.config);
            const auth = firebaseAppRef.current.auth();
            auth.getRedirectResult().then(async (result) => {
                if (!active || !result || !result.user) return;
                setBusy(true);
                try {
                    await exchangeGoogleToken(await result.user.getIdToken());
                } catch (err) {
                    setError(err.message);
                    setBusy(false);
                }
            }).catch(() => {});
        } catch (err) {
            // Initialization failures are reported when the button is used.
        }
        return () => { active = false; };
    }, [google.enabled, google.config]);

    const signInWithGoogle = async () => {
        if (busy) return;
        setError(null);
        setNotice(null);

        if (!google.enabled) {
            setError("Google Sign-In is not configured on this deployment. Set FIREBASE_API_KEY, FIREBASE_AUTH_DOMAIN, FIREBASE_PROJECT_ID and FIREBASE_APP_ID in .env (see README) and restart the server.");
            return;
        }
        if (!window.firebase || !window.firebase.auth) {
            setError("The Google sign-in library did not load. Reload the page and try again.");
            return;
        }

        setBusy(true);
        try {
            if (!firebaseAppRef.current) firebaseAppRef.current = window.firebase.initializeApp(google.config);
            const auth = firebaseAppRef.current.auth();
            const provider = new window.firebase.auth.GoogleAuthProvider();

            let credential;
            try {
                credential = await auth.signInWithPopup(provider);
            } catch (popupError) {
                // Popups are blocked in some embedded browsers; the redirect
                // flow needs no popup at all.
                if (popupError && (popupError.code === "auth/popup-blocked" ||
                    popupError.code === "auth/operation-not-supported-in-this-environment")) {
                    await auth.signInWithRedirect(provider);
                    return;
                }
                throw popupError;
            }

            const idToken = credential && credential.user ? await credential.user.getIdToken() : "";
            if (!idToken) throw new Error("Google did not return a credential. Please try again.");
            await exchangeGoogleToken(idToken);
        } catch (err) {
            const code = err && err.code === "auth/popup-closed-by-user";
            setError(code ? "Google sign-in was cancelled." : ((err && err.message) || "Google sign-in failed. Please try again."));
            setBusy(false);
        }
    };

    const submitCredentials = async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError(null);

        // Normalise here as well as server-side: a stray trailing space
        // typed on a phone keyboard otherwise becomes a "wrong
        // password" on an address that is perfectly correct.
        const cleanEmail = email.trim().toLowerCase();
        const isLogin = view === "signin";
        const endpoint = isLogin ? "/api/auth/login" : "/api/auth/signup";
        const payload = isLogin
            ? { email: cleanEmail, password }
            : { name: name.trim(), email: cleanEmail, password };

        try {
            const res = await fetch(endpoint, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                credentials: "same-origin",
                body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => null);

            if (!res.ok) {
                const apiError = data && data.error;
                if (apiError && apiError.code === "google_account_only") {
                    setError(apiError.message);
                    setBusy(false);
                    return;
                }
                setError(
                    res.status === 429 || (apiError && apiError.code === "rate_limited")
                        ? "Too many sign-in attempts. Please wait 60 seconds, or sign in with an existing account."
                        : (apiError && apiError.message) || "Something went wrong. Please try again."
                );
                setBusy(false);
                return;
            }
            window.location.assign("/");
        } catch (err) {
            setError("Could not reach the server. Is it running?");
            setBusy(false);
        }
    };

    const requestReset = async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError(null);
        setNotice(null);
        setDevResetUrl(null);

        try {
            const res = await fetch("/api/auth/password-reset/request", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                credentials: "same-origin",
                body: JSON.stringify({ email: email.trim().toLowerCase() })
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) {
                const apiError = data && data.error;
                setError((apiError && apiError.message) || "Could not send the reset link. Please try again.");
                setBusy(false);
                return;
            }
            setNotice((data && data.message) || "If an account exists for that email, a password reset link has been sent.");
            if (data && data.devResetUrl) setDevResetUrl(data.devResetUrl);
            setBusy(false);
        } catch (err) {
            setError("Could not reach the server. Is it running?");
            setBusy(false);
        }
    };

    const confirmReset = async (e) => {
        e.preventDefault();
        if (busy) return;
        if (newPassword.length < 8) {
            setError("Use a password of at least 8 characters.");
            return;
        }
        if (newPassword !== confirmPassword) {
            setError("Those passwords do not match.");
            return;
        }
        setBusy(true);
        setError(null);

        try {
            const res = await fetch("/api/auth/password-reset/confirm", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                credentials: "same-origin",
                body: JSON.stringify({ token: resetToken, newPassword })
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) {
                const apiError = data && data.error;
                setError((apiError && apiError.message) || "That reset link is no longer valid.");
                setBusy(false);
                return;
            }
            // The token must not survive in history or in a shared screenshot.
            window.history.replaceState({}, "", window.location.pathname);
            window.location.assign("/");
        } catch (err) {
            setError("Could not reach the server. Is it running?");
            setBusy(false);
        }
    };

    const ErrorBanner = error ? (
        <div role="alert" style={{ width: "100%", background: "#2a1212", border: "1px solid #5c2626", color: "#ffb4b4", borderRadius: 6, padding: "0.55rem 0.7rem", fontSize: "0.8rem", marginBottom: "0.65rem", textAlign: "left" }}>
            {error}
        </div>
    ) : null;

    const NoticeBanner = notice ? (
        <div role="status" style={{ width: "100%", background: "#0f2318", border: "1px solid #1f5138", color: "#a7f3c7", borderRadius: 6, padding: "0.55rem 0.7rem", fontSize: "0.8rem", marginBottom: "0.65rem", textAlign: "left" }}>
            {notice}
            {devResetUrl ? (
                <div style={{ marginTop: "0.4rem" }}>
                    <a href={devResetUrl} style={{ color: "#a7f3c7", textDecoration: "underline" }}>Open the reset link (development)</a>
                </div>
            ) : null}
        </div>
    ) : null;

    React.useEffect(() => {
        let active = true;
        let renderer;
        let geometry;
        let material;
        let scene;
        let camera;
        let animationId;

        const initThree = (THREE) => {
            if (!canvasRef.current || !active) return;
            const canvas = canvasRef.current;
            renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: false });
            renderer.setPixelRatio(window.devicePixelRatio);
            renderer.setSize(window.innerWidth, window.innerHeight);

            scene = new THREE.Scene();
            camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

            const uniforms = {
                u_time: { value: 0 },
                u_resolution: { value: new THREE.Vector2(window.innerWidth * 2, window.innerHeight * 2) },
                u_opacities: { value: [0.3, 0.3, 0.3, 0.5, 0.5, 0.5, 0.8, 0.8, 0.8, 1.0] },
                u_colors: { value: [
                    new THREE.Vector3(1, 1, 1),
                    new THREE.Vector3(1, 1, 1),
                    new THREE.Vector3(1, 1, 1),
                    new THREE.Vector3(1, 1, 1),
                    new THREE.Vector3(1, 1, 1),
                    new THREE.Vector3(1, 1, 1)
                ] },
                u_total_size: { value: 20.0 },
                u_dot_size: { value: 6.0 },
                u_reverse: { value: 0 }
            };

            material = new THREE.ShaderMaterial({
                vertexShader: `
                    precision mediump float;
                    uniform vec2 u_resolution;
                    out vec2 fragCoord;
                    void main() {
                        gl_Position = vec4(position, 1.0);
                        fragCoord = (position.xy + 1.0) * 0.5 * u_resolution;
                        fragCoord.y = u_resolution.y - fragCoord.y;
                    }
                `,
                fragmentShader: `
                    precision mediump float;
                    in vec2 fragCoord;

                    uniform float u_time;
                    uniform float u_opacities[10];
                    uniform vec3 u_colors[6];
                    uniform float u_total_size;
                    uniform float u_dot_size;
                    uniform vec2 u_resolution;
                    uniform int u_reverse;

                    out vec4 fragColor;

                    float PHI = 1.61803398874989484820459;
                    float random(vec2 xy) {
                        return fract(tan(distance(xy * PHI, xy) * 0.5) * xy.x);
                    }

                    void main() {
                        vec2 st = fragCoord.xy;
                        st.x -= abs(floor((mod(u_resolution.x, u_total_size) - u_dot_size) * 0.5));
                        st.y -= abs(floor((mod(u_resolution.y, u_total_size) - u_dot_size) * 0.5));

                        float opacity = step(0.0, st.x) * step(0.0, st.y);

                        vec2 st2 = vec2(int(st.x / u_total_size), int(st.y / u_total_size));

                        float frequency = 5.0;
                        float show_offset = random(st2);
                        float rand = random(st2 * floor((u_time / frequency) + show_offset + frequency));
                        opacity *= u_opacities[int(rand * 10.0)];
                        opacity *= 1.0 - step(u_dot_size / u_total_size, fract(st.x / u_total_size));
                        opacity *= 1.0 - step(u_dot_size / u_total_size, fract(st.y / u_total_size));

                        vec3 color = u_colors[int(show_offset * 6.0)];

                        float animation_speed_factor = 3.0;
                        vec2 center_grid = u_resolution / 2.0 / u_total_size;
                        float dist_from_center = distance(center_grid, st2);

                        float timing_offset_intro = dist_from_center * 0.01 + (random(st2) * 0.15);

                        float current_timing_offset = timing_offset_intro;
                        opacity *= step(current_timing_offset, u_time * animation_speed_factor);
                        opacity *= clamp((1.0 - step(current_timing_offset + 0.1, u_time * animation_speed_factor)) * 1.25, 1.0, 1.25);

                        fragColor = vec4(color, opacity);
                        fragColor.rgb *= fragColor.a;
                    }
                `,
                uniforms: uniforms,
                glslVersion: THREE.GLSL3,
                blending: THREE.CustomBlending,
                blendSrc: THREE.SrcAlphaFactor,
                blendDst: THREE.OneFactor,
                transparent: true
            });

            geometry = new THREE.PlaneGeometry(2, 2);
            const mesh = new THREE.Mesh(geometry, material);
            scene.add(mesh);

            const startTime = performance.now();
            const animate = () => {
                if (!active) return;
                animationId = requestAnimationFrame(animate);
                uniforms.u_time.value = (performance.now() - startTime) / 1000.0;
                renderer.render(scene, camera);
            };
            animate();

            const handleResize = () => {
                renderer.setSize(window.innerWidth, window.innerHeight);
                uniforms.u_resolution.value.set(window.innerWidth * 2, window.innerHeight * 2);
            };
            window.addEventListener('resize', handleResize);

            return () => {
                window.removeEventListener('resize', handleResize);
            };
        };

        if (window.THREE) {
            const cleanUp = initThree(window.THREE);
            return () => {
                active = false;
                if (cleanUp) cleanUp();
                if (animationId) cancelAnimationFrame(animationId);
                if (renderer) renderer.dispose();
                if (geometry) geometry.dispose();
                if (material) material.dispose();
            };
        }

        return () => {
            active = false;
            if (animationId) cancelAnimationFrame(animationId);
            if (renderer) renderer.dispose();
            if (geometry) geometry.dispose();
            if (material) material.dispose();
        };
    }, []);

    const socialBtn = {
        width: "100%", padding: "0.65rem", borderRadius: 6,
        border: "1px solid #333", background: "transparent", color: "#fff",
        fontWeight: 500, fontSize: "0.875rem", cursor: "pointer",
        display: "flex", alignItems: "center", justifyContent: "center", gap: "0.5rem",
        marginBottom: 0,
    };
    const input = {
        width: "100%", padding: "0.65rem 0.85rem", borderRadius: 6,
        border: "1px solid #333", background: "#000", color: "#fff",
        fontSize: "0.875rem", outline: "none",
    };
    const primaryBtn = (label, busyLabel) => ({
        width: "100%", padding: "0.65rem", borderRadius: 6, border: "none",
        background: busy ? "#8a8a8a" : "#ededed", color: "#000", fontWeight: 500,
        fontSize: "0.875rem", cursor: busy ? "default" : "pointer",
    });
    const linkBtn = {
        color: "#fff", fontWeight: 500, background: "none", border: "none",
        padding: 0, cursor: "pointer", fontFamily: "inherit", fontSize: "inherit",
    };

    const GoogleIcon = (
        <svg viewBox="0 0 24 24" style={{ width: 16, height: 16, flexShrink: 0 }}>
            <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" />
            <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
            <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" />
            <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
        </svg>
    );

    // The password inputs are written out in place rather than extracted into a
    // component: a component defined inside this render function is a new type
    // on every keystroke, so React unmounts the field and the caret jumps to
    // the end (and focus is lost). Inlining removes that boundary entirely.
    const toggleStyle = {
        position: "absolute", right: "0.55rem", top: "50%", transform: "translateY(-50%)",
        background: "none", border: "none", padding: "0.2rem", cursor: "pointer",
        color: "#888", fontSize: "0.7rem", fontFamily: "inherit", lineHeight: 1
    };

    const Logo = (
        <div style={{ width: 44, height: 44, borderRadius: "50%", overflow: "hidden", marginBottom: "0.75rem", border: "1px solid #333" }}>
            <img src="/icons/icon-192.png" alt="Logo" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
        </div>
    );
    const Footer = (
        <div style={{ marginTop: "0.85rem", fontSize: "0.75rem", color: "#666", lineHeight: 1.5, textAlign: "center" }}>
            By proceeding, you agree to creating an account<br />subject to our{" "}
            <a href="/terms.html" style={{ color: "#888" }}>Terms of Service</a> and <a href="/privacy.html" style={{ color: "#888" }}>Privacy Policy</a>.
        </div>
    );

    const GoogleButton = ({ label }) => (
        <div style={{ width: "100%" }}>
            <button type="button" onClick={signInWithGoogle} disabled={busy || !google.ready} style={socialBtn}>
                {GoogleIcon}{label}
            </button>
            {google.ready && !google.enabled ? (
                <p style={{ margin: "0.4rem 0 0", fontSize: "0.7rem", color: "#888", lineHeight: 1.5, textAlign: "left" }}>
                    Google Sign-In needs FIREBASE_API_KEY, FIREBASE_AUTH_DOMAIN, FIREBASE_PROJECT_ID and FIREBASE_APP_ID.
                </p>
            ) : null}
        </div>
    );

    const isLogin = view === "signin";
    const isSignup = view === "signup";
    const isResetRequest = view === "reset-request";
    const isResetConfirm = view === "reset-confirm";

    return (
        <div style={{ position: "relative", width: "100%", height: "100vh", display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden", background: "#000", color: "#fff", fontFamily: "'Inter',-apple-system,sans-serif" }}>

            <canvas ref={canvasRef} style={{ position: "absolute", inset: 0, zIndex: 0 }} />

            <div style={{ position: "absolute", inset: 0, zIndex: 1, background: "radial-gradient(circle at center,rgba(0,0,0,0.75) 0%,rgba(0,0,0,0) 100%)", pointerEvents: "none" }} />

            <div style={{ position: "relative", zIndex: 2, background: "#121212", borderRadius: 12, padding: "2rem", width: "100%", maxWidth: 400, boxShadow: "0 10px 40px rgba(0,0,0,0.8)", display: "flex", flexDirection: "column", alignItems: "center", border: "1px solid #222" }}>

                <div style={{ width: "100%", maxWidth: 360, display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center" }}>
                    {Logo}

                    {isResetConfirm ? (
                        <React.Fragment>
                            <h1 style={{ fontSize: "1.35rem", fontWeight: 600, marginBottom: "0.25rem", letterSpacing: "-0.025em" }}>Set a new password</h1>
                            <p style={{ fontSize: "0.85rem", color: "#888", marginBottom: "0.85rem", lineHeight: 1.5 }}>Choose a password of at least 8 characters.</p>

                            {resetToken === "" ? (
                                <div role="alert" style={{ width: "100%", background: "#2a1212", border: "1px solid #5c2626", color: "#ffb4b4", borderRadius: 6, padding: "0.55rem 0.7rem", fontSize: "0.8rem", marginBottom: "0.65rem", textAlign: "left" }}>
                                    This page needs a reset link. Use "Forgot password?" to request a new one.
                                </div>
                            ) : null}

                            {ErrorBanner}
                            <form onSubmit={confirmReset} style={{ width: "100%", display: "flex", flexDirection: "column", gap: "0.65rem" }}>
                                <div style={{ position: "relative", width: "100%" }}>
                                    <input style={{ ...input, paddingRight: "3.25rem" }}
                                        type={showPassword ? "text" : "password"}
                                        placeholder="New password (at least 8 characters)" autoComplete="new-password" minLength={8} required
                                        value={newPassword}
                                        onChange={e => setNewPassword(e.target.value)} />
                                    <button type="button" onClick={() => setShowPassword(v => !v)}
                                        aria-label={showPassword ? "Hide password" : "Show password"}
                                        aria-pressed={showPassword}
                                        style={toggleStyle}>{showPassword ? "Hide" : "Show"}</button>
                                </div>
                                <div style={{ position: "relative", width: "100%" }}>
                                    <input style={{ ...input, paddingRight: "3.25rem" }}
                                        type={showPassword ? "text" : "password"}
                                        placeholder="Confirm new password" autoComplete="new-password" minLength={8} required
                                        value={confirmPassword}
                                        onChange={e => setConfirmPassword(e.target.value)} />
                                    <button type="button" onClick={() => setShowPassword(v => !v)}
                                        aria-label={showPassword ? "Hide password" : "Show password"}
                                        aria-pressed={showPassword}
                                        style={toggleStyle}>{showPassword ? "Hide" : "Show"}</button>
                                </div>
                                <button type="submit" disabled={busy || resetToken === ""} style={primaryBtn()}>{busy ? "Updating…" : "Update Password"}</button>
                            </form>

                            <div style={{ marginTop: "1.25rem", fontSize: "0.875rem", color: "#888" }}>
                                <button type="button" onClick={() => switchView("signin")} style={linkBtn}>Back to Sign In</button>
                            </div>
                            {Footer}
                        </React.Fragment>
                    ) : isResetRequest ? (
                        <React.Fragment>
                            <h1 style={{ fontSize: "1.35rem", fontWeight: 600, marginBottom: "0.25rem", letterSpacing: "-0.025em" }}>Reset your password</h1>
                            <p style={{ fontSize: "0.85rem", color: "#888", marginBottom: "0.85rem", lineHeight: 1.5 }}>We will email you a link that expires in 30 minutes.</p>

                            {ErrorBanner}
                            {NoticeBanner}
                            <form onSubmit={requestReset} style={{ width: "100%", display: "flex", flexDirection: "column", gap: "0.65rem" }}>
                                <input style={input} type="email" placeholder="name@work-email.com" autoComplete="email" required
                                    value={email} onChange={e => setEmail(e.target.value)} />
                                <button type="submit" disabled={busy} style={primaryBtn()}>{busy ? "Sending…" : "Send Reset Link"}</button>
                            </form>

                            <div style={{ marginTop: "1.25rem", fontSize: "0.875rem", color: "#888" }}>
                                <button type="button" onClick={() => switchView("signin")} style={linkBtn}>Back to Sign In</button>
                            </div>
                            {Footer}
                        </React.Fragment>
                    ) : (
                        <React.Fragment>
                            <h1 style={{ fontSize: "1.35rem", fontWeight: 600, marginBottom: "0.25rem", letterSpacing: "-0.025em" }}>
                                {isLogin ? "Sign in to Account" : "Sign up for Account"}
                            </h1>
                            <p style={{ fontSize: "0.85rem", color: "#888", marginBottom: "0.85rem", lineHeight: 1.5 }}>
                                {isLogin ? "Sign in to your Account." : "Create a new account to get started."}
                            </p>

                            {ErrorBanner}
                            <form onSubmit={submitCredentials} style={{ width: "100%", display: "flex", flexDirection: "column", gap: "0.65rem" }}>
                                {!isLogin ? (
                                    <input style={input} type="text" placeholder="Full Name" autoComplete="name" required
                                        value={name} onChange={e => setName(e.target.value)} />
                                ) : null}
                                <input style={input} type="email" placeholder="name@work-email.com" autoComplete="email" required
                                    value={email} onChange={e => setEmail(e.target.value)} />
                                <div style={{ position: "relative", width: "100%" }}>
                                    <input style={{ ...input, paddingRight: "3.25rem" }}
                                        type={showPassword ? "text" : "password"}
                                        placeholder={isLogin ? "Password" : "Password (at least 8 characters)"}
                                        autoComplete={isLogin ? "current-password" : "new-password"} minLength={8} required
                                        value={password}
                                        onChange={e => setPassword(e.target.value)} />
                                    <button type="button" onClick={() => setShowPassword(v => !v)}
                                        aria-label={showPassword ? "Hide password" : "Show password"}
                                        aria-pressed={showPassword}
                                        style={toggleStyle}>{showPassword ? "Hide" : "Show"}</button>
                                </div>

                                {isLogin ? (
                                    <div style={{ textAlign: "right", marginTop: "-0.2rem" }}>
                                        <button type="button" onClick={() => switchView("reset-request")}
                                            style={{ ...linkBtn, color: "#9aa0a6", fontSize: "0.78rem", fontWeight: 400 }}>
                                            Forgot password?
                                        </button>
                                    </div>
                                ) : null}

                                <button type="submit" disabled={busy} style={primaryBtn()}>
                                    {busy ? (isLogin ? "Signing in…" : "Creating account…") : (isLogin ? "Continue with Email" : "Sign Up with Email")}
                                </button>
                            </form>

                            <div style={{ height: 1, background: "#222", width: "100%", margin: "0.85rem 0" }} />

                            <GoogleButton label={isLogin ? "Continue with Google" : "Sign up with Google"} />

                            <div style={{ marginTop: "1.25rem", fontSize: "0.875rem", color: "#888" }}>
                                {isLogin ? "Don't have an account? " : "Already have an account? "}
                                <button type="button" onClick={() => switchView(isLogin ? "signup" : "signin")} style={linkBtn}>
                                    {isLogin ? "Sign Up" : "Sign In"}
                                </button>
                            </div>
                            {Footer}
                        </React.Fragment>
                    )}
                </div>
            </div>
        </div>
    );
}

root.render(<LoginSignupComponent />);
