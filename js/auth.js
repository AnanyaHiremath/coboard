// CoBoard — Shared Supabase Client, Auth Guard, Realtime Presence & Header UI
(function () {
    const cfg = window.COBOARD_CONFIG;
    if (!cfg || !window.supabase || !window.supabase.createClient) {
        console.error("CoBoard configuration or Supabase JS SDK failed to load.");
        return;
    }

    const client = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_PUBLISHABLE_KEY, {
        auth: {
            persistSession: true,
            // Use per-tab sessionStorage so multiple users can stay logged in
            // simultaneously in different tabs of the same browser without overwriting each other.
            storage: window.sessionStorage,
            autoRefreshToken: true,
            detectSessionInUrl: false
        }
    });

    let currentProfile = null;
    let presenceChannel = null;
    let profileChannel = null;
    let heartbeatTimer = null;
    let activeCheckTimer = null;
    let presenceListeners = new Set();

    function escapeHtml(str) {
        return String(str ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function formatRelativeTime(isoString) {
        if (!isoString) return "Never";
        const diffMs = Date.now() - new Date(isoString).getTime();
        if (Number.isNaN(diffMs) || diffMs < 0) return "Just now";
        const sec = Math.floor(diffMs / 1000);
        if (sec < 45) return "Just now";
        const min = Math.floor(sec / 60);
        if (min < 60) return `${min}m ago`;
        const hr = Math.floor(min / 60);
        if (hr < 24) return `${hr}h ago`;
        const day = Math.floor(hr / 24);
        return `${day}d ago`;
    }

    function redirectToLogin(reason) {
        const qs = reason ? `?reason=${encodeURIComponent(reason)}` : "";
        window.location.replace(`login.html${qs}`);
    }

    async function fetchProfile(userId) {
        const { data, error } = await client
            .from("profiles")
            .select("id, email, role, is_active, last_seen_at")
            .eq("id", userId)
            .maybeSingle();

        if (error) {
            throw error;
        }
        return data;
    }

    async function touchLastSeen() {
        if (!currentProfile) return;
        const { error } = await client
            .from("profiles")
            .update({ last_seen_at: new Date().toISOString() })
            .eq("id", currentProfile.id);

        if (error) {
            // Silently ignore transient network issues during background heartbeat
            console.warn("Heartbeat skipped:", error.message);
        }
    }

    function collectOnlineUserIds() {
        const ids = new Set();
        if (!presenceChannel) return ids;
        const state = presenceChannel.presenceState();
        for (const key of Object.keys(state)) {
            const entries = state[key] || [];
            for (const entry of entries) {
                if (entry && entry.user_id) ids.add(entry.user_id);
            }
        }
        return ids;
    }

    function notifyPresenceListeners() {
        const onlineIds = collectOnlineUserIds();
        for (const cb of presenceListeners) {
            try {
                cb(onlineIds);
            } catch (err) {
                console.error("Presence listener error:", err);
            }
        }
    }

    function startPresenceAndWatch(profile, activePage) {
        currentProfile = profile;

        // 1. Track real-time online presence across devices/browsers
        presenceChannel = client.channel(cfg.PRESENCE_CHANNEL, {
            config: { presence: { key: profile.id } }
        });

        presenceChannel
            .on("presence", { event: "sync" }, notifyPresenceListeners)
            .on("presence", { event: "join" }, notifyPresenceListeners)
            .on("presence", { event: "leave" }, notifyPresenceListeners)
            .subscribe(async (status) => {
                if (status === "SUBSCRIBED") {
                    try {
                        await presenceChannel.track({
                            user_id: profile.id,
                            email: profile.email,
                            page: activePage || "hub",
                            online_at: new Date().toISOString()
                        });
                    } catch (err) {
                        console.warn("Presence track error:", err.message);
                    }
                }
            });

        // 2. Watch own profile via Realtime so admin deactivation signs user out immediately
        profileChannel = client
            .channel(`coboard:profile:${profile.id}`)
            .on(
                "postgres_changes",
                {
                    event: "UPDATE",
                    schema: "public",
                    table: "profiles",
                    filter: `id=eq.${profile.id}`
                },
                async (payload) => {
                    if (payload.new && payload.new.is_active === false) {
                        await signOut("deactivated");
                    }
                }
            )
            .subscribe();

        // 3. Periodic last_seen_at heartbeat + fallback is_active check
        touchLastSeen();
        heartbeatTimer = window.setInterval(touchLastSeen, cfg.HEARTBEAT_INTERVAL_MS);

        activeCheckTimer = window.setInterval(async () => {
            try {
                const latest = await fetchProfile(profile.id);
                // Only force logout when the profile explicitly reports deactivated
                if (latest && latest.is_active === false) {
                    await signOut("deactivated");
                }
            } catch {
                // Keep session alive during temporary offline blips
            }
        }, 20000);

        window.addEventListener("beforeunload", cleanupChannels, { once: true });
    }

    function cleanupChannels() {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (activeCheckTimer) clearInterval(activeCheckTimer);
        heartbeatTimer = null;
        activeCheckTimer = null;
        if (presenceChannel) {
            client.removeChannel(presenceChannel);
            presenceChannel = null;
        }
        if (profileChannel) {
            client.removeChannel(profileChannel);
            profileChannel = null;
        }
    }

    async function signOut(reason) {
        cleanupChannels();
        currentProfile = null;
        try {
            // Sign out only this tab's local session so other tabs/users stay signed in
            await client.auth.signOut({ scope: "local" });
        } catch (err) {
            console.warn("Sign out error:", err.message);
        }
        redirectToLogin(reason || "");
    }

    async function requireAuth({ adminOnly = false, activePage = "hub" } = {}) {
        try {
            const { data: sessionData, error: sessionErr } = await client.auth.getSession();
            if (sessionErr || !sessionData.session) {
                redirectToLogin();
                return null;
            }

            const { data: userData, error: userErr } = await client.auth.getUser();
            if (userErr || !userData.user) {
                await signOut();
                return null;
            }

            const profile = await fetchProfile(userData.user.id);
            if (!profile) {
                document.body.classList.remove("auth-checking");
                renderSetupError("Account profile not found. Please run supabase/schema.sql in your Supabase SQL Editor.");
                return null;
            }

            if (profile.is_active === false) {
                await signOut("deactivated");
                return null;
            }

            if (adminOnly && profile.role !== "admin") {
                window.location.replace("index.html");
                return null;
            }

            startPresenceAndWatch(profile, activePage);
            document.body.classList.remove("auth-checking");
            return profile;
        } catch (err) {
            console.error("Auth check failed:", err);
            document.body.classList.remove("auth-checking");
            if (err && /relation .*profiles.* does not exist/i.test(err.message || "")) {
                renderSetupError("Database tables are not set up yet. Run supabase/schema.sql in Supabase SQL Editor and refresh.");
            } else {
                renderSetupError("Could not verify your session with Supabase. Check your internet connection and try refreshing.");
            }
            return null;
        }
    }

    function renderSetupError(message) {
        const host = document.getElementById("app-header") || document.body;
        const banner = document.createElement("div");
        banner.className = "cb-alert cb-alert-error";
        banner.style.cssText = "max-width:680px;margin:40px auto;padding:18px 20px;";
        banner.innerHTML = `
            <strong>Setup required:</strong> ${escapeHtml(message)}
            <div style="margin-top:12px;">
                <a class="cb-btn cb-btn-ghost cb-btn-sm" href="login.html">Back to Login</a>
            </div>
        `;
        host.replaceWith(banner);
    }

    function renderHeader({ activePage, profile, statusHtml = "", workspaceOwnerId = null }) {
        const header = document.getElementById("app-header");
        if (!header) return;

        const isAdmin = profile && profile.role === "admin";
        const wsParam = workspaceOwnerId && workspaceOwnerId !== profile.id
            ? `?ws=${encodeURIComponent(workspaceOwnerId)}`
            : "";

        const navItems = [
            { id: "hub", label: "Hub", href: `index.html`, icon: "grid_view" },
            { id: "editor", label: "Text Editor", href: `text-editor.html${wsParam}`, icon: "edit_note" },
            { id: "whiteboard", label: "Whiteboard", href: `whiteboard.html${wsParam}`, icon: "draw" }
        ];
        if (isAdmin) {
            navItems.push({ id: "admin", label: "Admin", href: "admin.html", icon: "admin_panel_settings" });
        }

        const showShareControls = activePage !== "admin";

        header.className = "cb-header";
        header.innerHTML = `
            <div class="cb-header-left">
                <a href="index.html" class="cb-brand" title="CoBoard Hub">
                    <span class="cb-brand-mark">C</span>
                    <span>CoBoard</span>
                </a>
            </div>
            <nav class="cb-nav" aria-label="Workspace navigation">
                ${navItems.map((item) => `
                    <a href="${item.href}" class="cb-nav-link ${item.id === activePage ? "active" : ""}">
                        <span class="material-symbols-outlined" aria-hidden="true">${item.icon}</span>
                        <span>${item.label}</span>
                    </a>
                `).join("")}
            </nav>
            <div class="cb-header-right">
                <div id="header-status-slot">${statusHtml}</div>
                ${showShareControls ? `<div id="header-share-slot" class="cb-share-actions"></div>` : ""}
                <div class="cb-user-pill" title="${escapeHtml(profile.email)}">
                    <span class="cb-dot online" aria-hidden="true"></span>
                    <span class="cb-user-email">${escapeHtml(profile.email)}</span>
                    ${isAdmin ? `<span class="cb-role-tag">Admin</span>` : ""}
                </div>
                <button type="button" id="signout-btn" class="cb-btn cb-btn-ghost cb-btn-sm">Sign out</button>
            </div>
        `;

        const signOutBtn = document.getElementById("signout-btn");
        if (signOutBtn) {
            signOutBtn.addEventListener("click", () => signOut());
        }
    }

    function onPresenceChange(cb) {
        presenceListeners.add(cb);
        cb(collectOnlineUserIds());
        return () => presenceListeners.delete(cb);
    }

    window.CoBoardAuth = {
        client,
        requireAuth,
        fetchProfile,
        signOut,
        renderHeader,
        escapeHtml,
        formatRelativeTime,
        onPresenceChange,
        getOnlineUserIds: collectOnlineUserIds,
        getCurrentProfile: () => currentProfile
    };
})();
