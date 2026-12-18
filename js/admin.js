// CoBoard — Admin Panel Controller (Live Presence + Activate / Deactivate)
document.addEventListener("DOMContentLoaded", async () => {
    const auth = window.CoBoardAuth;
    if (!auth) return;

    const adminProfile = await auth.requireAuth({ adminOnly: true, activePage: "admin" });
    if (!adminProfile) return;

    auth.renderHeader({
        activePage: "admin",
        profile: adminProfile,
        statusHtml: `<span class="cb-status-pill saved">Live</span>`
    });

    const alertBox = document.getElementById("admin-alert");
    const refreshBtn = document.getElementById("refresh-btn");
    const tbody = document.getElementById("users-tbody");
    const statTotal = document.getElementById("stat-total");
    const statOnline = document.getElementById("stat-online");
    const statActive = document.getElementById("stat-active");
    const statInactive = document.getElementById("stat-inactive");

    let users = [];
    let liveIds = new Set();

    function showAlert(msg, type = "error") {
        alertBox.className = `cb-alert cb-alert-${type}`;
        alertBox.textContent = msg;
        alertBox.hidden = false;
    }

    function clearAlert() {
        alertBox.hidden = true;
    }

    function isUserOnline(u) {
        if (!u.is_active) return false;
        if (liveIds.has(u.id)) return true;
        if (!u.last_seen_at) return false;
        return Date.now() - new Date(u.last_seen_at).getTime() <= window.COBOARD_CONFIG.ONLINE_WINDOW_MS;
    }

    function renderTable() {
        const onlineCount = users.filter(isUserOnline).length;
        const activeCount = users.filter((u) => u.is_active).length;
        const inactiveCount = users.length - activeCount;

        statTotal.textContent = String(users.length);
        statOnline.textContent = String(onlineCount);
        statActive.textContent = String(activeCount);
        statInactive.textContent = String(inactiveCount);

        if (!users.length) {
            tbody.innerHTML = `<tr><td colspan="7" class="empty-row">No users found in Supabase Auth yet.</td></tr>`;
            return;
        }

        tbody.innerHTML = users.map((u) => {
            const online = isUserOnline(u);
            const isSelf = u.id === adminProfile.id;
            const roleBadge = u.role === "admin"
                ? `<span class="cb-badge cb-badge-admin">Admin</span>`
                : `<span class="cb-badge cb-badge-user">User</span>`;
            const statusBadge = u.is_active
                ? `<span class="cb-badge cb-badge-active">Active</span>`
                : `<span class="cb-badge cb-badge-inactive">Deactivated</span>`;

            const docText = u.doc_updated_at
                ? `Note: <strong>${auth.escapeHtml(u.doc_title || "Untitled")}</strong>`
                : `Note: None`;
            const boardText = u.board_updated_at
                ? `Board: <strong>${u.board_shape_count} ${u.board_shape_count === 1 ? "item" : "items"}</strong>`
                : `Board: Empty`;

            const actionBtn = isSelf
                ? `<button type="button" class="cb-btn cb-btn-ghost cb-btn-sm" disabled title="You cannot deactivate your own admin account">Current admin</button>`
                : u.is_active
                    ? `<button type="button" class="cb-btn cb-btn-danger-outline cb-btn-sm js-toggle-active" data-id="${auth.escapeHtml(u.id)}" data-next="false">Deactivate</button>`
                    : `<button type="button" class="cb-btn cb-btn-success-outline cb-btn-sm js-toggle-active" data-id="${auth.escapeHtml(u.id)}" data-next="true">Activate</button>`;

            return `
                <tr>
                    <td class="user-cell-email">${auth.escapeHtml(u.email)}</td>
                    <td>${roleBadge}</td>
                    <td>
                        <span class="presence-cell">
                            <span class="cb-dot ${online ? "online" : "offline"}" aria-hidden="true"></span>
                            <span>${online ? "Online" : "Offline"}</span>
                        </span>
                    </td>
                    <td>${online ? "Active now" : auth.escapeHtml(auth.formatRelativeTime(u.last_seen_at))}</td>
                    <td>
                        <div class="activity-cell">
                            <span>${docText}</span>
                            <span>${boardText}</span>
                        </div>
                    </td>
                    <td>${statusBadge}</td>
                    <td class="col-action">${actionBtn}</td>
                </tr>
            `;
        }).join("");
    }

    async function loadUsers() {
        clearAlert();
        refreshBtn.disabled = true;
        try {
            const { data, error } = await auth.client.rpc("get_admin_user_summary");
            if (error) throw error;
            users = data || [];
            renderTable();
        } catch (err) {
            console.error("Failed to load users:", err);
            showAlert(`Unable to load users: ${err.message}`);
            tbody.innerHTML = `<tr><td colspan="7" class="empty-row">Could not load users.</td></tr>`;
        } finally {
            refreshBtn.disabled = false;
        }
    }

    tbody.addEventListener("click", async (event) => {
        const btn = event.target.closest(".js-toggle-active");
        if (!btn) return;

        const userId = btn.dataset.id;
        const nextActive = btn.dataset.next === "true";
        const target = users.find((u) => u.id === userId);
        if (!target) return;

        btn.disabled = true;
        btn.textContent = "Updating…";
        clearAlert();

        try {
            const { error } = await auth.client
                .from("profiles")
                .update({ is_active: nextActive })
                .eq("id", userId);

            if (error) throw error;

            target.is_active = nextActive;
            renderTable();
        } catch (err) {
            console.error("Status toggle failed:", err);
            showAlert(`Could not update ${target.email}: ${err.message}`);
            btn.disabled = false;
            renderTable();
        }
    });

    refreshBtn.addEventListener("click", loadUsers);

    // Subscribe to real-time online/offline joins and leaves across all devices
    auth.onPresenceChange((ids) => {
        liveIds = ids;
        if (users.length) renderTable();
    });

    // Periodic refresh for last_seen_at & activity counts
    window.setInterval(loadUsers, 30000);

    await loadUsers();
});
