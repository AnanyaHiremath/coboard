// CoBoard — Shared Workspace Invitations & Live Collaborator Modal
(function () {
    let shares = [];
    let invitableUsers = [];
    let sharesChannel = null;
    let activeWorkspace = null; // { ownerId, ownerEmail, isOwner }
    let changeListeners = new Set();
    let modalEl = null;
    let activeTab = "share";
    const liveEditors = new Map(); // email -> timeoutId
    let lastUpdatedBy = null;
    let lastUpdatedAt = 0;

    function formatEditorLabel(email) {
        if (!email) return "Someone";
        return String(email).trim() || "Someone";
    }

    function syncActivityPill() {
        const pill = document.getElementById("cb-activity-pill");
        if (!pill) return;

        if (liveEditors.size > 0) {
            const labels = Array.from(liveEditors.keys()).map(formatEditorLabel);
            const verb = labels.length === 1 ? "is updating live" : "are updating live";
            pill.textContent = `${labels.join(", ")} ${verb}`;
            pill.className = "cb-activity-pill live";
            pill.hidden = false;
            return;
        }

        if (lastUpdatedBy) {
            pill.textContent = `Last updated by ${formatEditorLabel(lastUpdatedBy)}`;
            pill.className = "cb-activity-pill";
            pill.hidden = false;
            return;
        }

        pill.hidden = true;
        pill.textContent = "";
        pill.className = "cb-activity-pill";
    }

    function recordActivity(email, { isLive = true, at = Date.now() } = {}) {
        if (!email) return;
        const normalized = String(email).trim().toLowerCase();
        if (!normalized) return;

        if (at >= lastUpdatedAt) {
            lastUpdatedBy = normalized;
            lastUpdatedAt = at;
        }

        if (isLive) {
            if (liveEditors.has(normalized)) {
                clearTimeout(liveEditors.get(normalized));
            }
            const timer = setTimeout(() => {
                liveEditors.delete(normalized);
                syncActivityPill();
            }, 3000);
            liveEditors.set(normalized, timer);
        }

        syncActivityPill();
    }

    function notifyChange() {
        for (const cb of changeListeners) {
            try {
                cb({ shares, activeWorkspace });
            } catch (err) {
                console.error("Sharing listener error:", err);
            }
        }
    }

    function getRequestedWorkspaceId() {
        const params = new URLSearchParams(window.location.search);
        const ws = params.get("ws");
        return ws ? ws.trim() : null;
    }

    async function fetchShares(auth) {
        const { data, error } = await auth.client.rpc("get_my_workspace_shares");
        if (error) {
            if (/function .*get_my_workspace_shares.* does not exist/i.test(error.message || "")) {
                console.warn("Sharing SQL not applied yet. Run supabase/add_sharing.sql.");
                return { missingSchema: true, rows: [] };
            }
            throw error;
        }
        return { missingSchema: false, rows: data || [] };
    }

    async function fetchInvitableUsers(auth) {
        const { data, error } = await auth.client.rpc("get_invitable_users");
        if (error) return [];
        return data || [];
    }

    function renderBanner(auth, profile, pageName) {
        const existing = document.getElementById("cb-shared-banner");
        if (existing) existing.remove();

        if (!activeWorkspace) return;
        const header = document.getElementById("app-header");
        if (!header) return;

        // Owner view on editor/whiteboard: show who else has live access
        if (activeWorkspace.isOwner) {
            if (pageName === "index.html") return;
            const acceptedOutgoing = shares.filter(
                (s) => s.direction === "outgoing" && s.status === "accepted"
            );
            if (!acceptedOutgoing.length) return;

            const names = acceptedOutgoing.map((s) => auth.escapeHtml(s.guest_email)).join(", ");
            const banner = document.createElement("div");
            banner.id = "cb-shared-banner";
            banner.className = "cb-shared-banner owner";
            banner.innerHTML = `
                <span class="cb-shared-banner-text">
                    <span class="material-symbols-outlined" aria-hidden="true">groups</span>
                    <span>Shared live with <strong>${acceptedOutgoing.length} ${acceptedOutgoing.length === 1 ? "collaborator" : "collaborators"}</strong>: ${names}</span>
                </span>
                <span id="cb-activity-pill" class="cb-activity-pill" hidden></span>
            `;
            header.after(banner);
            syncActivityPill();
            return;
        }

        // Guest view: show workspace owner + Back / Leave controls
        const banner = document.createElement("div");
        banner.id = "cb-shared-banner";
        banner.className = "cb-shared-banner";
        banner.innerHTML = `
            <span class="cb-shared-banner-text">
                <span class="material-symbols-outlined" aria-hidden="true">group</span>
                <span>Live shared workspace owned by <strong>${auth.escapeHtml(activeWorkspace.ownerEmail)}</strong></span>
            </span>
            <span id="cb-activity-pill" class="cb-activity-pill" hidden></span>
            <a class="cb-btn cb-btn-ghost cb-btn-sm" href="${auth.escapeHtml(pageName)}">Back to my workspace</a>
            <button type="button" class="cb-btn cb-btn-danger-outline cb-btn-sm" id="cb-banner-leave-btn">Leave</button>
        `;
        header.after(banner);
        syncActivityPill();

        banner.querySelector("#cb-banner-leave-btn").addEventListener("click", async () => {
            const share = shares.find(
                (s) => s.direction === "incoming" && s.owner_id === activeWorkspace.ownerId
            );
            if (!share) return;
            await auth.client.from("workspace_shares").delete().eq("id", share.id);
            window.location.replace(pageName);
        });
    }

    function renderButtons(auth, profile, missingSchema) {
        const slot = document.getElementById("header-share-slot");
        if (!slot) return;

        if (missingSchema) {
            slot.innerHTML = "";
            return;
        }

        const pendingIncoming = shares.filter((s) => s.direction === "incoming" && s.status === "pending");
        const acceptedOutgoing = shares.filter((s) => s.direction === "outgoing" && s.status === "accepted");

        slot.innerHTML = `
            <button type="button" id="cb-open-share-btn" class="cb-icon-btn primary" title="Share your workspace for live editing">
                <span class="material-symbols-outlined" aria-hidden="true">person_add</span>
                <span>Share</span>
                ${acceptedOutgoing.length ? `<span class="cb-count-badge neutral">${acceptedOutgoing.length}</span>` : ""}
            </button>
            <button type="button" id="cb-open-invites-btn" class="cb-icon-btn" title="Workspace invitations & shared spaces">
                <span class="material-symbols-outlined" aria-hidden="true">mail</span>
                <span>Invites</span>
                ${pendingIncoming.length ? `<span class="cb-count-badge">${pendingIncoming.length}</span>` : ""}
            </button>
        `;

        document.getElementById("cb-open-share-btn").addEventListener("click", () => {
            activeTab = "share";
            openModal(auth, profile);
        });
        document.getElementById("cb-open-invites-btn").addEventListener("click", () => {
            activeTab = "invites";
            openModal(auth, profile);
        });
    }

    function closeModal() {
        if (modalEl) {
            modalEl.remove();
            modalEl = null;
        }
    }

    function openModal(auth, profile) {
        closeModal();
        modalEl = document.createElement("div");
        modalEl.className = "cb-modal-backdrop";
        modalEl.addEventListener("click", (e) => {
            if (e.target === modalEl) closeModal();
        });
        document.body.appendChild(modalEl);
        renderModalContent(auth, profile);
    }

    function renderModalContent(auth, profile, feedback = null) {
        if (!modalEl) return;

        const outgoing = shares.filter((s) => s.direction === "outgoing");
        const incomingPending = shares.filter((s) => s.direction === "incoming" && s.status === "pending");
        const incomingAccepted = shares.filter((s) => s.direction === "incoming" && s.status === "accepted");

        const existingGuestIds = new Set(
            outgoing.filter((s) => s.status !== "declined").map((s) => s.guest_id)
        );
        const candidates = invitableUsers.filter((u) => !existingGuestIds.has(u.id));

        const feedbackHtml = feedback
            ? `<div class="cb-alert cb-alert-${feedback.type}">${auth.escapeHtml(feedback.text)}</div>`
            : "";

        let bodyHtml = "";
        if (activeTab === "share") {
            bodyHtml = `
                ${feedbackHtml}
                <div>
                    <div class="cb-share-section-row">
                        <span class="cb-share-section-label">Invite users to your workspace (select one or more)</span>
                        ${candidates.length > 1
                            ? `<button type="button" id="cb-select-all-btn" class="cb-link-btn">Select all</button>`
                            : ""}
                    </div>
                    <form id="cb-invite-form" class="cb-invite-multi-form">
                        ${candidates.length
                            ? `<div class="cb-invite-checklist">
                                ${candidates.map((u) => `
                                    <label class="cb-invite-check-item">
                                        <input type="checkbox" name="guest_ids" value="${auth.escapeHtml(u.id)}">
                                        <span>${auth.escapeHtml(u.email)}</span>
                                    </label>
                                `).join("")}
                               </div>
                               <button type="submit" id="cb-send-invites-btn" class="cb-btn cb-btn-primary cb-btn-sm">
                                   Send Invite
                               </button>`
                            : `<div class="cb-share-empty">All active users have already been invited.</div>`}
                    </form>
                </div>
                <div class="cb-share-list">
                    <div class="cb-share-section-label">People with access to your workspace</div>
                    ${outgoing.length
                        ? outgoing.map((s) => `
                            <div class="cb-share-row">
                                <div class="cb-share-row-info">
                                    <span class="cb-share-row-email">${auth.escapeHtml(s.guest_email)}</span>
                                    <span class="cb-share-row-meta">
                                        ${s.status === "accepted"
                                            ? "Live collaborator · can edit your note & whiteboard"
                                            : s.status === "pending"
                                                ? "Invitation pending…"
                                                : "Declined invitation"}
                                    </span>
                                </div>
                                <div class="cb-share-row-actions">
                                    <span class="cb-badge ${s.status === "accepted" ? "cb-badge-active" : s.status === "pending" ? "cb-badge-admin" : "cb-badge-inactive"}">
                                        ${auth.escapeHtml(s.status)}
                                    </span>
                                    <button type="button" class="cb-btn cb-btn-danger-outline cb-btn-sm js-remove-share" data-id="${auth.escapeHtml(s.id)}">
                                        ${s.status === "accepted" ? "Remove" : "Cancel"}
                                    </button>
                                </div>
                            </div>
                        `).join("")
                        : `<div class="cb-share-empty">Only you have access to your workspace right now. Invite a user above to collaborate live!</div>`}
                </div>
            `;
        } else {
            bodyHtml = `
                ${feedbackHtml}
                <div class="cb-share-list">
                    <div class="cb-share-section-label">Pending Invitations (${incomingPending.length})</div>
                    ${incomingPending.length
                        ? incomingPending.map((s) => `
                            <div class="cb-share-row">
                                <div class="cb-share-row-info">
                                    <span class="cb-share-row-email">${auth.escapeHtml(s.owner_email)}</span>
                                    <span class="cb-share-row-meta">Invited you to edit their workspace live</span>
                                </div>
                                <div class="cb-share-row-actions">
                                    <button type="button" class="cb-btn cb-btn-success-outline cb-btn-sm js-respond-share" data-id="${auth.escapeHtml(s.id)}" data-status="accepted">Accept</button>
                                    <button type="button" class="cb-btn cb-btn-danger-outline cb-btn-sm js-respond-share" data-id="${auth.escapeHtml(s.id)}" data-status="declined">Decline</button>
                                </div>
                            </div>
                        `).join("")
                        : `<div class="cb-share-empty">No pending invitations.</div>`}
                </div>
                <div class="cb-share-list">
                    <div class="cb-share-section-label">Shared With You (${incomingAccepted.length})</div>
                    ${incomingAccepted.length
                        ? incomingAccepted.map((s) => `
                            <div class="cb-share-row">
                                <div class="cb-share-row-info">
                                    <span class="cb-share-row-email">${auth.escapeHtml(s.owner_email)}</span>
                                    <span class="cb-share-row-meta">Shared Text Editor &amp; Whiteboard</span>
                                </div>
                                <div class="cb-share-row-actions">
                                    <a class="cb-btn cb-btn-primary cb-btn-sm" href="text-editor.html?ws=${encodeURIComponent(s.owner_id)}">Note</a>
                                    <a class="cb-btn cb-btn-ghost cb-btn-sm" href="whiteboard.html?ws=${encodeURIComponent(s.owner_id)}">Board</a>
                                    <button type="button" class="cb-btn cb-btn-danger-outline cb-btn-sm js-remove-share" data-id="${auth.escapeHtml(s.id)}">Leave</button>
                                </div>
                            </div>
                        `).join("")
                        : `<div class="cb-share-empty">No workspaces shared with you yet.</div>`}
                </div>
            `;
        }

        modalEl.innerHTML = `
            <div class="cb-modal" role="dialog" aria-modal="true" aria-label="Workspace sharing">
                <div class="cb-modal-head">
                    <h2>Workspace Collaboration</h2>
                    <button type="button" class="cb-modal-close" aria-label="Close">
                        <span class="material-symbols-outlined">close</span>
                    </button>
                </div>
                <div class="cb-modal-body">
                    <div class="cb-modal-tabs">
                        <button type="button" class="cb-modal-tab ${activeTab === "share" ? "active" : ""}" data-tab="share">
                            Share My Workspace
                        </button>
                        <button type="button" class="cb-modal-tab ${activeTab === "invites" ? "active" : ""}" data-tab="invites">
                            Invites${incomingPending.length ? ` (${incomingPending.length})` : ""}
                        </button>
                    </div>
                    ${bodyHtml}
                </div>
            </div>
        `;

        modalEl.querySelector(".cb-modal-close").addEventListener("click", closeModal);
        modalEl.querySelectorAll(".cb-modal-tab").forEach((btn) => {
            btn.addEventListener("click", () => {
                activeTab = btn.dataset.tab;
                renderModalContent(auth, profile);
            });
        });

        const inviteForm = modalEl.querySelector("#cb-invite-form");
        const selectAllBtn = modalEl.querySelector("#cb-select-all-btn");
        if (inviteForm) {
            const checkboxes = () => Array.from(inviteForm.querySelectorAll("input[name='guest_ids']"));
            const submitBtn = inviteForm.querySelector("#cb-send-invites-btn");

            const syncBtnLabel = () => {
                if (!submitBtn) return;
                const count = checkboxes().filter((cb) => cb.checked).length;
                submitBtn.textContent = count > 1 ? `Send Invites (${count})` : "Send Invite";
                submitBtn.disabled = count === 0;
                if (selectAllBtn) {
                    const allChecked = checkboxes().length > 0 && count === checkboxes().length;
                    selectAllBtn.textContent = allChecked ? "Clear all" : "Select all";
                }
            };

            if (selectAllBtn) {
                selectAllBtn.addEventListener("click", () => {
                    const all = checkboxes();
                    const allChecked = all.every((cb) => cb.checked);
                    all.forEach((cb) => { cb.checked = !allChecked; });
                    syncBtnLabel();
                });
            }

            checkboxes().forEach((cb) => cb.addEventListener("change", syncBtnLabel));
            syncBtnLabel();

            inviteForm.addEventListener("submit", async (e) => {
                e.preventDefault();
                const selectedIds = checkboxes().filter((cb) => cb.checked).map((cb) => cb.value);
                if (!selectedIds.length) return;

                submitBtn.disabled = true;
                submitBtn.textContent = "Sending…";

                try {
                    for (const guestId of selectedIds) {
                        const existingDeclined = shares.find(
                            (s) => s.direction === "outgoing" && s.guest_id === guestId && s.status === "declined"
                        );
                        if (existingDeclined) {
                            const { error } = await auth.client
                                .from("workspace_shares")
                                .update({ status: "pending" })
                                .eq("id", existingDeclined.id);
                            if (error) throw error;
                        } else {
                            const { error } = await auth.client
                                .from("workspace_shares")
                                .insert({
                                    owner_id: profile.id,
                                    guest_id: guestId,
                                    status: "pending"
                                });
                            if (error) throw error;
                        }
                    }

                    const refreshed = await fetchShares(auth);
                    shares = refreshed.rows;
                    renderButtons(auth, profile, false);
                    renderBanner(auth, profile, window.location.pathname.split("/").pop() || "index.html");
                    const n = selectedIds.length;
                    renderModalContent(auth, profile, {
                        type: "info",
                        text: n === 1
                            ? "Invitation sent! They can accept it from their Invites button."
                            : `${n} invitations sent! Everyone who accepts can collaborate live at once.`
                    });
                    notifyChange();
                } catch (err) {
                    console.error("Invite failed:", err);
                    renderModalContent(auth, profile, { type: "error", text: `Could not send invite: ${err.message}` });
                }
            });
        }

        modalEl.querySelectorAll(".js-respond-share").forEach((btn) => {
            btn.addEventListener("click", async () => {
                const id = btn.dataset.id;
                const status = btn.dataset.status;
                btn.disabled = true;
                try {
                    const { error } = await auth.client
                        .from("workspace_shares")
                        .update({ status })
                        .eq("id", id);
                    if (error) throw error;

                    const refreshed = await fetchShares(auth);
                    shares = refreshed.rows;
                    renderButtons(auth, profile, false);
                    renderModalContent(auth, profile, {
                        type: "info",
                        text: status === "accepted"
                            ? "Invitation accepted! Click Note or Board below to collaborate live."
                            : "Invitation declined."
                    });
                    notifyChange();
                } catch (err) {
                    renderModalContent(auth, profile, { type: "error", text: `Action failed: ${err.message}` });
                }
            });
        });

        modalEl.querySelectorAll(".js-remove-share").forEach((btn) => {
            btn.addEventListener("click", async () => {
                const id = btn.dataset.id;
                const removed = shares.find((s) => s.id === id);
                btn.disabled = true;
                try {
                    const { error } = await auth.client
                        .from("workspace_shares")
                        .delete()
                        .eq("id", id);
                    if (error) throw error;

                    // If user left the workspace they are currently viewing, return home
                    if (removed && activeWorkspace && !activeWorkspace.isOwner && removed.owner_id === activeWorkspace.ownerId) {
                        window.location.replace(window.location.pathname.split("/").pop() || "index.html");
                        return;
                    }

                    const refreshed = await fetchShares(auth);
                    shares = refreshed.rows;
                    renderButtons(auth, profile, false);
                    renderBanner(auth, profile, window.location.pathname.split("/").pop() || "index.html");
                    renderModalContent(auth, profile, { type: "info", text: "Access updated." });
                    notifyChange();
                } catch (err) {
                    renderModalContent(auth, profile, { type: "error", text: `Could not update access: ${err.message}` });
                }
            });
        });
    }

    async function init({ profile, pageName = "index.html" }) {
        const auth = window.CoBoardAuth;
        const requestedWs = getRequestedWorkspaceId();

        let missingSchema = false;
        try {
            const [res, users] = await Promise.all([fetchShares(auth), fetchInvitableUsers(auth)]);
            missingSchema = res.missingSchema;
            shares = res.rows;
            invitableUsers = users;
        } catch (err) {
            console.warn("Sharing load error:", err.message);
        }

        // Resolve active workspace (own private space unless valid accepted share requested)
        activeWorkspace = {
            ownerId: profile.id,
            ownerEmail: profile.email,
            isOwner: true
        };

        if (requestedWs && requestedWs !== profile.id) {
            const accepted = shares.find(
                (s) => s.direction === "incoming" && s.owner_id === requestedWs && s.status === "accepted"
            );
            if (accepted) {
                activeWorkspace = {
                    ownerId: accepted.owner_id,
                    ownerEmail: accepted.owner_email,
                    isOwner: false
                };
            } else {
                // Not invited / revoked / invalid -> return to own workspace
                window.location.replace(pageName);
                return activeWorkspace;
            }
        }

        renderButtons(auth, profile, missingSchema);
        renderBanner(auth, profile, pageName);

        // Subscribe to real-time invitation changes (new invite, accept, decline, remove)
        if (!missingSchema && !sharesChannel) {
            sharesChannel = auth.client
                .channel(`coboard:shares:${profile.id}`)
                .on(
                    "postgres_changes",
                    { event: "*", schema: "public", table: "workspace_shares" },
                    async () => {
                        try {
                            const refreshed = await fetchShares(auth);
                            shares = refreshed.rows;

                            // If owner removed us while we are inside their shared workspace, exit immediately
                            if (activeWorkspace && !activeWorkspace.isOwner) {
                                const stillAllowed = shares.some(
                                    (s) => s.direction === "incoming" && s.owner_id === activeWorkspace.ownerId && s.status === "accepted"
                                );
                                if (!stillAllowed) {
                                    window.location.replace(pageName);
                                    return;
                                }
                            }

                            renderButtons(auth, profile, false);
                            renderBanner(auth, profile, pageName);
                            if (modalEl) renderModalContent(auth, profile);
                            notifyChange();
                        } catch (err) {
                            console.warn("Share refresh error:", err.message);
                        }
                    }
                )
                .subscribe();

            window.addEventListener("beforeunload", () => {
                if (sharesChannel) auth.client.removeChannel(sharesChannel);
            }, { once: true });
        }

        return activeWorkspace;
    }

    window.CoBoardSharing = {
        init,
        getShares: () => shares,
        getActiveWorkspace: () => activeWorkspace,
        onChange: (cb) => {
            changeListeners.add(cb);
            return () => changeListeners.delete(cb);
        },
        openInvites: () => {
            activeTab = "invites";
            openModal(window.CoBoardAuth, window.CoBoardAuth.getCurrentProfile());
        },
        recordActivity,
        getLastActivity: () => (lastUpdatedBy ? { email: lastUpdatedBy, at: lastUpdatedAt } : null)
    };
})();
