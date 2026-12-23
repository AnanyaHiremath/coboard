// CoBoard — Rich-Text Editor (Supabase PostgreSQL persistence + bug fixes)
document.addEventListener("DOMContentLoaded", async () => {
    const auth = window.CoBoardAuth;
    if (!auth) return;

    const profile = await auth.requireAuth({ activePage: "editor" });
    if (!profile) return;

    const requestedWs = new URLSearchParams(window.location.search).get("ws");
    let workspaceOwnerId = requestedWs && requestedWs.trim() ? requestedWs.trim() : profile.id;

    auth.renderHeader({
        activePage: "editor",
        profile,
        workspaceOwnerId,
        statusHtml: `<span id="save-status" class="cb-status-pill">Loading…</span>`
    });

    if (window.CoBoardSharing) {
        const ws = await window.CoBoardSharing.init({ profile, pageName: "text-editor.html" });
        if (ws && ws.ownerId) {
            workspaceOwnerId = ws.ownerId;
        }
    }

    const content = document.getElementById("content");
    const docTitle = document.getElementById("doc-title");
    const titleDisplay = document.getElementById("title-display");
    const saveStatus = document.getElementById("save-status");
    const saveNowBtn = document.getElementById("save-now-btn");
    const heading = document.getElementById("heading");
    const errorBox = document.getElementById("editor-error");

    let isModified = false;
    let isSaving = false;
    let savedRange = null;
    let autosaveTimer = null;
    let broadcastTimer = null;
    let syncChannel = null;
    const clientInstanceId = (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : `${profile.id}-${Date.now()}-${Math.random()}`;

    const ALLOWED_TAGS = new Set([
        "P", "BR", "DIV", "SPAN", "B", "STRONG", "I", "EM", "U", "S", "STRIKE",
        "H1", "H2", "H3", "UL", "OL", "LI", "BLOCKQUOTE", "FONT"
    ]);
    const ALLOWED_STYLE_PROPS = new Set(["color", "background-color", "text-align"]);

    // Lightweight allowlist sanitizer for HTML loaded from database
    function sanitizeHtml(dirtyHtml) {
        const template = document.createElement("template");
        template.innerHTML = String(dirtyHtml || "");

        function cleanNode(node) {
            for (const child of Array.from(node.childNodes)) {
                if (child.nodeType === Node.COMMENT_NODE) {
                    child.remove();
                    continue;
                }
                if (child.nodeType !== Node.ELEMENT_NODE) continue;

                if (!ALLOWED_TAGS.has(child.tagName)) {
                    // Replace disallowed elements with their text content
                    const text = document.createTextNode(child.textContent || "");
                    child.replaceWith(text);
                    continue;
                }

                // Strip event handlers & unsafe attributes; keep only safe inline styling / align / color
                for (const attr of Array.from(child.attributes)) {
                    const name = attr.name.toLowerCase();
                    if (name === "style") {
                        const safeRules = [];
                        for (const part of attr.value.split(";")) {
                            const idx = part.indexOf(":");
                            if (idx === -1) continue;
                            const prop = part.slice(0, idx).trim().toLowerCase();
                            const val = part.slice(idx + 1).trim();
                            if (ALLOWED_STYLE_PROPS.has(prop) && !/url\(|expression\(|javascript:/i.test(val)) {
                                safeRules.push(`${prop}: ${val}`);
                            }
                        }
                        if (safeRules.length) child.setAttribute("style", safeRules.join("; "));
                        else child.removeAttribute("style");
                    } else if (name === "align" || (child.tagName === "FONT" && name === "color")) {
                        // Safe legacy execCommand attributes
                    } else {
                        child.removeAttribute(attr.name);
                    }
                }
                cleanNode(child);
            }
        }

        cleanNode(template.content);
        return template.innerHTML;
    }

    function setStatus(label, stateClass) {
        if (!saveStatus) return;
        saveStatus.textContent = label;
        saveStatus.className = `cb-status-pill ${stateClass || ""}`.trim();
    }

    function showError(msg) {
        errorBox.textContent = msg;
        errorBox.hidden = false;
    }

    function clearError() {
        errorBox.hidden = true;
    }

    // Remove stray empty <br> so the CSS :empty::before placeholder reappears cleanly
    function normalizeEmptyContent() {
        if (content.innerHTML === "<br>" || content.innerHTML === "<p><br></p>") {
            content.innerHTML = "";
        }
    }

    function scheduleBroadcast() {
        if (!syncChannel) return;
        if (window.CoBoardSharing && window.CoBoardSharing.recordActivity) {
            window.CoBoardSharing.recordActivity(profile.email, { isLive: true });
        }
        if (broadcastTimer) clearTimeout(broadcastTimer);
        broadcastTimer = setTimeout(() => {
            syncChannel.send({
                type: "broadcast",
                event: "doc-update",
                payload: {
                    sender: clientInstanceId,
                    updatedBy: profile.email,
                    updatedAt: Date.now(),
                    title: docTitle.value.trim() || "Untitled",
                    content_html: sanitizeHtml(content.innerHTML)
                }
            });
        }, 180);
    }

    function markUnsaved() {
        isModified = true;
        setStatus("Unsaved changes", "unsaved");
        scheduleBroadcast();
        if (autosaveTimer) clearTimeout(autosaveTimer);
        autosaveTimer = setTimeout(saveDocument, 1800);
    }

    function saveSelection() {
        const selection = window.getSelection();
        if (selection && selection.rangeCount > 0 && content.contains(selection.anchorNode)) {
            savedRange = selection.getRangeAt(0).cloneRange();
        }
    }

    function restoreSelection() {
        if (!savedRange) return;
        if (!content.contains(savedRange.commonAncestorContainer)) return;
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(savedRange);
    }

    // Keep the heading selector synchronized with the block under the caret
    function syncHeadingDropdown() {
        const selection = window.getSelection();
        if (!selection || !selection.rangeCount || !content.contains(selection.anchorNode)) return;
        let node = selection.anchorNode;
        if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
        while (node && node !== content) {
            const tag = node.tagName ? node.tagName.toLowerCase() : "";
            if (["h1", "h2", "h3", "p"].includes(tag)) {
                heading.value = tag;
                return;
            }
            node = node.parentElement;
        }
        heading.value = "p";
    }

    function runCommand(command, value) {
        content.focus();
        restoreSelection();
        document.execCommand(command, false, value || null);
        saveSelection();
        syncHeadingDropdown();
        normalizeEmptyContent();
        markUnsaved();
    }

    async function loadDocument() {
        try {
            const { data, error } = await auth.client
                .from("documents")
                .select("title, content_html")
                .eq("user_id", workspaceOwnerId)
                .maybeSingle();

            if (error) throw error;

            if (data) {
                const safeTitle = data.title || "Untitled";
                docTitle.value = safeTitle;
                titleDisplay.textContent = safeTitle;
                content.innerHTML = sanitizeHtml(data.content_html);
                normalizeEmptyContent();
            }
            setStatus("Saved", "saved");
        } catch (err) {
            console.error("Failed to load document:", err);
            showError(`Could not load your saved note: ${err.message}`);
            setStatus("Load error", "error");
        }
    }

    async function saveDocument() {
        if (isSaving || !isModified) return;
        if (autosaveTimer) {
            clearTimeout(autosaveTimer);
            autosaveTimer = null;
        }

        isSaving = true;
        saveNowBtn.disabled = true;
        setStatus("Saving…", "saving");
        clearError();

        const titleToSave = docTitle.value.trim() || "Untitled";
        const htmlToSave = sanitizeHtml(content.innerHTML);

        try {
            const { error } = await auth.client
                .from("documents")
                .upsert(
                    {
                        user_id: workspaceOwnerId,
                        title: titleToSave,
                        content_html: htmlToSave
                    },
                    { onConflict: "user_id" }
                );

            if (error) throw error;

            isModified = false;
            setStatus("Saved", "saved");
        } catch (err) {
            console.error("Save failed:", err);
            setStatus("Save failed", "error");
            showError(`Could not save your note: ${err.message}`);
        } finally {
            isSaving = false;
            saveNowBtn.disabled = false;
        }
    }

    // Editor events
    content.addEventListener("keyup", () => {
        saveSelection();
        syncHeadingDropdown();
    });
    content.addEventListener("mouseup", () => {
        saveSelection();
        syncHeadingDropdown();
    });
    content.addEventListener("input", () => {
        saveSelection();
        normalizeEmptyContent();
        markUnsaved();
    });
    document.addEventListener("selectionchange", () => {
        const selection = window.getSelection();
        if (selection && selection.rangeCount && content.contains(selection.anchorNode)) {
            saveSelection();
            syncHeadingDropdown();
        }
    });

    docTitle.addEventListener("input", () => {
        titleDisplay.textContent = docTitle.value.trim() || "Untitled";
        markUnsaved();
    });

    // Toolbar buttons preserve text selection inside #content
    document.querySelectorAll("#toolbar button[data-command]").forEach((button) => {
        button.addEventListener("mousedown", (event) => {
            event.preventDefault();
            saveSelection();
        });
        button.addEventListener("click", () => {
            runCommand(button.dataset.command);
        });
    });

    heading.addEventListener("change", () => {
        runCommand("formatBlock", heading.value);
    });

    document.getElementById("text-color").addEventListener("input", function () {
        runCommand("foreColor", this.value);
    });

    document.getElementById("highlight-color").addEventListener("input", function () {
        runCommand("hiliteColor", this.value);
    });

    for (const [id, cmd] of [["undo", "undo"], ["redo", "redo"], ["clear-format", "removeFormat"]]) {
        const btn = document.getElementById(id);
        btn.addEventListener("mousedown", (event) => {
            event.preventDefault();
            saveSelection();
        });
        btn.addEventListener("click", () => runCommand(cmd));
    }

    saveNowBtn.addEventListener("click", () => {
        isModified = true;
        saveDocument();
    });

    window.addEventListener("keydown", (event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
            event.preventDefault();
            isModified = true;
            saveDocument();
        }
    });

    window.addEventListener("beforeunload", (event) => {
        if (isModified) {
            event.preventDefault();
            event.returnValue = "";
        }
    });

    // Subscribe to real-time live editing channel for the active workspace
    syncChannel = auth.client.channel(`coboard:ws:${workspaceOwnerId}:editor`, {
        config: { broadcast: { self: false } }
    });
    syncChannel
        .on("broadcast", { event: "doc-update" }, ({ payload }) => {
            if (!payload || payload.sender === clientInstanceId) return;
            const nextTitle = payload.title || "Untitled";
            const nextHtml = sanitizeHtml(payload.content_html || "");

            if (docTitle.value !== nextTitle) {
                docTitle.value = nextTitle;
                titleDisplay.textContent = nextTitle;
            }
            if (content.innerHTML !== nextHtml) {
                content.innerHTML = nextHtml;
                normalizeEmptyContent();
            }
            isModified = false;
            setStatus("Live synced", "saved");
            if (payload.updatedBy && window.CoBoardSharing && window.CoBoardSharing.recordActivity) {
                window.CoBoardSharing.recordActivity(payload.updatedBy, {
                    isLive: true,
                    at: payload.updatedAt || Date.now()
                });
            }
        })
        .on("broadcast", { event: "activity-request" }, () => {
            const last = window.CoBoardSharing && window.CoBoardSharing.getLastActivity
                ? window.CoBoardSharing.getLastActivity()
                : null;
            if (last && last.email) {
                syncChannel.send({
                    type: "broadcast",
                    event: "activity-state",
                    payload: { email: last.email, at: last.at }
                });
            }
        })
        .on("broadcast", { event: "activity-state" }, ({ payload }) => {
            if (payload && payload.email && window.CoBoardSharing && window.CoBoardSharing.recordActivity) {
                window.CoBoardSharing.recordActivity(payload.email, {
                    isLive: false,
                    at: payload.at || Date.now()
                });
            }
        })
        .subscribe((status) => {
            if (status === "SUBSCRIBED") {
                syncChannel.send({ type: "broadcast", event: "activity-request", payload: {} });
            }
        });

    window.addEventListener("beforeunload", () => {
        if (syncChannel) auth.client.removeChannel(syncChannel);
    }, { once: true });

    await loadDocument();
});
