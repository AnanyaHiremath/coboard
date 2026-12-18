// CoBoard — Hub Page Controller
document.addEventListener("DOMContentLoaded", async () => {
    const auth = window.CoBoardAuth;
    if (!auth) return;

    const profile = await auth.requireAuth({ activePage: "hub" });
    if (!profile) return;

    auth.renderHeader({
        activePage: "hub",
        profile,
        statusHtml: `<span class="cb-status-pill saved">Connected</span>`
    });

    if (window.CoBoardSharing) {
        await window.CoBoardSharing.init({ profile, pageName: "index.html" });
    }

    const subtitle = document.getElementById("hub-subtitle");
    const docMeta = document.getElementById("doc-meta");
    const boardMeta = document.getElementById("board-meta");
    const adminCard = document.getElementById("admin-card");

    subtitle.textContent = `Signed in as ${profile.email}. Your notes and whiteboard are private to your account.`;

    if (profile.role === "admin") {
        adminCard.hidden = false;
    }

    // Fetch lightweight summary of the user's own saved note & board
    try {
        const [{ data: doc }, { data: board }] = await Promise.all([
            auth.client
                .from("documents")
                .select("title, updated_at")
                .eq("user_id", profile.id)
                .maybeSingle(),
            auth.client
                .from("boards")
                .select("shapes_json, updated_at")
                .eq("user_id", profile.id)
                .maybeSingle()
        ]);

        if (doc) {
            docMeta.textContent = `"${doc.title || "Untitled"}" · ${auth.formatRelativeTime(doc.updated_at)}`;
        } else {
            docMeta.textContent = "No saved note yet";
        }

        if (board && Array.isArray(board.shapes_json)) {
            const count = board.shapes_json.length;
            boardMeta.textContent = `${count} ${count === 1 ? "item" : "items"} · ${auth.formatRelativeTime(board.updated_at)}`;
        } else {
            boardMeta.textContent = "Empty board";
        }
    } catch (err) {
        console.warn("Hub summary load failed:", err.message);
        docMeta.textContent = "Ready to write";
        boardMeta.textContent = "Ready to draw";
    }
});
