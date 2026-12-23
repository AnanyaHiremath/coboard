// CoBoard — Whiteboard Core Engine (Supabase PostgreSQL persistence + all bug fixes)
document.addEventListener("DOMContentLoaded", async () => {
    const auth = window.CoBoardAuth;
    if (!auth) return;

    const profile = await auth.requireAuth({ activePage: "whiteboard" });
    if (!profile) return;

    const requestedWs = new URLSearchParams(window.location.search).get("ws");
    let workspaceOwnerId = requestedWs && requestedWs.trim() ? requestedWs.trim() : profile.id;

    auth.renderHeader({
        activePage: "whiteboard",
        profile,
        workspaceOwnerId,
        statusHtml: `<span id="wb-save-status" class="cb-status-pill">Loading…</span>`
    });

    if (window.CoBoardSharing) {
        const ws = await window.CoBoardSharing.init({ profile, pageName: "whiteboard.html" });
        if (ws && ws.ownerId) {
            workspaceOwnerId = ws.ownerId;
        }
    }

    const saveStatus = document.getElementById("wb-save-status");
    const errorBox = document.getElementById("wb-error");

    const canvas = document.getElementById("main");
    const canvas2 = document.getElementById("preview");
    canvas.width = canvas2.width = 1100;
    canvas.height = canvas2.height = 700;

    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const ctx2 = canvas2.getContext("2d");

    const shapes = [];
    let undostk = [];
    let redostk = [];
    let selectedobj = -1;
    let selectedtool = "";
    let isdrawing = false;
    let moving = false;
    let resizing = false;
    let changed = false;
    let startx = 0;
    let starty = 0;
    let lastMouseX = 0;
    let lastMouseY = 0;
    let before = null;
    let currentColor = "#000000";
    let currentOpacity = 1;

    let isDirty = false;
    let isSaving = false;
    let saveTimer = null;
    let broadcastTimer = null;
    let syncChannel = null;
    const clientInstanceId = (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : `${profile.id}-${Date.now()}-${Math.random()}`;

    const toolButtons = {
        "line-btn": "line",
        "brush-btn": "brush",
        "erase-btn": "erase",
        "pencil-btn": "pencil",
        "border-btn": "border",
        "select-btn": "select",
        "eyedropper-btn": "eyedropper",
        "bucket-btn": "bucket",
        "rect-btn": "rectangle",
        "circle-btn": "circle",
        "heart-btn": "heart",
        "tri-btn": "triangle",
        "square-btn": "square",
        "hexagon-btn": "hexagon",
        "pentagon-btn": "pentagon",
        "star-btn": "star",
        "arrow-left-btn": "arrowleft",
        "arrow-right-btn": "arrowright",
        "arrow-up-btn": "arrowup",
        "arrow-down-btn": "arrowdown",
        "diamond-btn": "diamond"
    };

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

    function copyShapes() {
        return shapes.map((s) => (s.type === "fill" ? s : structuredClone(s)));
    }

    function saveState(state = copyShapes()) {
        undostk.push(state);
        if (undostk.length > 100) undostk.shift();
        redostk = [];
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
                event: "board-update",
                payload: {
                    sender: clientInstanceId,
                    updatedBy: profile.email,
                    updatedAt: Date.now(),
                    shapes: serializeShapes()
                }
            });
        }, 120);
    }

    function markDirty() {
        isDirty = true;
        setStatus("Unsaved changes", "unsaved");
        scheduleBroadcast();
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(persistBoard, 1800);
    }

    function serializeShapes() {
        return shapes.map((s) => {
            if (s.type === "fill" && s.image) {
                return {
                    type: "fill",
                    opacity: s.opacity ?? 1,
                    dataUrl: s.image.toDataURL("image/png")
                };
            }
            return structuredClone(s);
        });
    }

    async function hydrateShapes(rawShapes) {
        const result = [];
        for (const s of rawShapes || []) {
            if (s && s.type === "fill" && s.dataUrl) {
                const img = await new Promise((resolve) => {
                    const el = new Image();
                    el.onload = () => resolve(el);
                    el.onerror = () => resolve(null);
                    el.src = s.dataUrl;
                });
                if (img) {
                    const layerCanvas = document.createElement("canvas");
                    layerCanvas.width = canvas.width;
                    layerCanvas.height = canvas.height;
                    layerCanvas.getContext("2d").drawImage(img, 0, 0);
                    result.push({ type: "fill", image: layerCanvas, opacity: s.opacity ?? 1 });
                }
            } else if (s && typeof s === "object" && s.type) {
                result.push(s);
            }
        }
        return result;
    }

    async function loadBoard() {
        try {
            const { data, error } = await auth.client
                .from("boards")
                .select("shapes_json")
                .eq("user_id", workspaceOwnerId)
                .maybeSingle();

            if (error) throw error;

            if (data && Array.isArray(data.shapes_json)) {
                const loaded = await hydrateShapes(data.shapes_json);
                shapes.splice(0, shapes.length, ...loaded);
                redraw();
            }
            setStatus("Saved", "saved");
        } catch (err) {
            console.error("Failed to load board:", err);
            showError(`Could not load your saved whiteboard: ${err.message}`);
            setStatus("Load error", "error");
        }
    }

    async function persistBoard() {
        if (isSaving || !isDirty) return;
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }

        isSaving = true;
        setStatus("Saving…", "saving");
        clearError();

        try {
            const payload = serializeShapes();
            const { error } = await auth.client
                .from("boards")
                .upsert(
                    {
                        user_id: workspaceOwnerId,
                        title: "My Whiteboard",
                        shapes_json: payload
                    },
                    { onConflict: "user_id" }
                );

            if (error) throw error;

            isDirty = false;
            setStatus("Saved", "saved");
        } catch (err) {
            console.error("Failed to save board:", err);
            setStatus("Save failed", "error");
            showError(`Could not save your whiteboard: ${err.message}`);
        } finally {
            isSaving = false;
        }
    }

    function restore(from, to) {
        if (!from.length) return;
        to.push(copyShapes());
        shapes.splice(0, shapes.length, ...from.pop());
        selectedobj = -1;
        redraw();
        markDirty();
    }

    document.getElementById("undo-btn").addEventListener("click", () => restore(undostk, redostk));
    document.getElementById("redo-btn").addEventListener("click", () => restore(redostk, undostk));
    document.getElementById("clear-btn").addEventListener("click", () => {
        if (!shapes.length) return;
        saveState();
        shapes.length = 0;
        selectedobj = -1;
        redraw();
        markDirty();
    });

    function select(tool) {
        selectedtool = selectedtool === tool ? "" : tool;
        if (selectedtool !== "select") selectedobj = -1;
        showActive();
        updateCursor();
        redraw();
    }

    function showActive() {
        for (const [id, tool] of Object.entries(toolButtons)) {
            const el = document.getElementById(id);
            if (el) el.classList.toggle("active", tool === selectedtool);
        }
    }

    for (const [id, tool] of Object.entries(toolButtons)) {
        const el = document.getElementById(id);
        if (el) el.addEventListener("click", () => select(tool));
    }

    function getmousepos(event) {
        const rect = canvas.getBoundingClientRect();
        return {
            x: (event.clientX - rect.left) * (canvas.width / rect.width),
            y: (event.clientY - rect.top) * (canvas.height / rect.height)
        };
    }

    // Build shapes (fixed arrow directions & tight star bounds)
    function makeShape(type, x1, y1, x2, y2) {
        const s = { type, color: currentColor, opacity: currentOpacity };
        const dx = x2 - x1;
        const dy = y2 - y1;

        if (type === "rectangle") {
            Object.assign(s, { x: x1, y: y1, width: dx, height: dy });
        } else if (type === "circle") {
            Object.assign(s, { x: x1, y: y1, radius: Math.hypot(dx, dy) });
        } else if (type === "heart") {
            if (Math.hypot(dx, dy) <= 3) {
                Object.assign(s, { x: x1, y: y1, size: 50 });
            } else {
                const size = Math.max(Math.abs(dx) / 2, Math.abs(dy) / 1.5);
                Object.assign(s, { x: Math.min(x1, x2) + size, y: Math.min(y1, y2) + size / 2, size });
            }
        } else if (type === "square") {
            const side = Math.max(Math.abs(dx), Math.abs(dy));
            Object.assign(s, { startx: dx < 0 ? x1 - side : x1, starty: dy < 0 ? y1 - side : y1, side });
        } else if (type === "arrowup") {
            const topY = Math.min(y1, y2);
            const bottomY = Math.max(y1, y2);
            Object.assign(s, { startx: x1, starty: bottomY, endx: x1, endy: topY });
        } else if (type === "arrowdown") {
            const topY = Math.min(y1, y2);
            const bottomY = Math.max(y1, y2);
            Object.assign(s, { startx: x1, starty: topY, endx: x1, endy: bottomY });
        } else if (type === "arrowleft") {
            const leftX = Math.min(x1, x2);
            const rightX = Math.max(x1, x2);
            Object.assign(s, { startx: rightX, starty: y1, endx: leftX, endy: y1 });
        } else if (type === "arrowright") {
            const leftX = Math.min(x1, x2);
            const rightX = Math.max(x1, x2);
            Object.assign(s, { startx: leftX, starty: y1, endx: rightX, endy: y1 });
        } else if (["line", "triangle", "hexagon", "pentagon"].includes(type)) {
            Object.assign(s, { x1, y1, x2, y2 });
        } else {
            Object.assign(s, { startx: x1, starty: y1, endx: x2, endy: y2 });
        }
        return s;
    }

    function segmentDistance(x, y, a, b) {
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1)));
        return Math.hypot(x - a.x - t * dx, y - a.y - t * dy);
    }

    function findShape(x, y) {
        for (let i = shapes.length - 1; i >= 0; i--) {
            const s = shapes[i];
            if (s.type === "erase" || s.type === "fill") continue;
            if (s.type === "line") {
                if (segmentDistance(x, y, { x: s.x1, y: s.y1 }, { x: s.x2, y: s.y2 }) <= 7) return i;
            } else if (s.points) {
                if (s.points.some((p, j) => segmentDistance(x, y, p, s.points[j + 1] || p) <= 8)) return i;
            } else if (isInsideBounds(s, x, y)) {
                return i;
            }
        }
        return -1;
    }

    function getShapeBounds(shape) {
        let left, top, right, bottom;
        if (shape.type === "rectangle") {
            left = Math.min(shape.x, shape.x + shape.width);
            top = Math.min(shape.y, shape.y + shape.height);
            right = Math.max(shape.x, shape.x + shape.width);
            bottom = Math.max(shape.y, shape.y + shape.height);
        } else if (shape.type === "circle") {
            left = shape.x - shape.radius;
            top = shape.y - shape.radius;
            right = shape.x + shape.radius;
            bottom = shape.y + shape.radius;
        } else if (shape.type === "heart") {
            left = shape.x - shape.size;
            top = shape.y - shape.size / 2;
            right = shape.x + shape.size;
            bottom = shape.y + shape.size;
        } else if (shape.type === "square") {
            left = Math.min(shape.startx, shape.startx + shape.side);
            top = Math.min(shape.starty, shape.starty + shape.side);
            right = Math.max(shape.startx, shape.startx + shape.side);
            bottom = Math.max(shape.starty, shape.starty + shape.side);
        } else if (shape.type === "star") {
            const cx = (shape.startx + shape.endx) / 2;
            const cy = (shape.starty + shape.endy) / 2;
            const r = Math.min(Math.abs(shape.endx - shape.startx), Math.abs(shape.endy - shape.starty)) / 2;
            left = cx - r;
            top = cy - r;
            right = cx + r;
            bottom = cy + r;
        } else if (["triangle", "hexagon", "pentagon", "line"].includes(shape.type)) {
            left = Math.min(shape.x1, shape.x2);
            top = Math.min(shape.y1, shape.y2);
            right = Math.max(shape.x1, shape.x2);
            bottom = Math.max(shape.y1, shape.y2);
        } else if (["diamond", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(shape.type)) {
            left = Math.min(shape.startx, shape.endx);
            top = Math.min(shape.starty, shape.endy);
            right = Math.max(shape.startx, shape.endx);
            bottom = Math.max(shape.starty, shape.endy);
        } else if (shape.type !== "erase" && shape.points && shape.points.length) {
            // Safe loop avoids RangeError from spread syntax on huge strokes
            left = right = shape.points[0].x;
            top = bottom = shape.points[0].y;
            for (let i = 1; i < shape.points.length; i++) {
                const p = shape.points[i];
                if (p.x < left) left = p.x;
                if (p.x > right) right = p.x;
                if (p.y < top) top = p.y;
                if (p.y > bottom) bottom = p.y;
            }
        } else {
            return null;
        }
        return { left, top, right, bottom };
    }

    function isInsideBounds(shape, x, y) {
        const bounds = getShapeBounds(shape);
        if (!bounds) return false;
        const tolerance = 10;
        return (
            x >= bounds.left - tolerance &&
            x <= bounds.right + tolerance &&
            y >= bounds.top - tolerance &&
            y <= bounds.bottom + tolerance
        );
    }

    function moveShape(shape, dx, dy) {
        if (["rectangle", "circle", "heart"].includes(shape.type)) {
            shape.x += dx;
            shape.y += dy;
        } else if (shape.type === "square") {
            shape.startx += dx;
            shape.starty += dy;
        } else if (["line", "triangle", "hexagon", "pentagon"].includes(shape.type)) {
            shape.x1 += dx;
            shape.y1 += dy;
            shape.x2 += dx;
            shape.y2 += dy;
        } else if (["star", "diamond", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(shape.type)) {
            shape.startx += dx;
            shape.starty += dy;
            shape.endx += dx;
            shape.endy += dy;
        } else if (shape.points) {
            for (const p of shape.points) {
                p.x += dx;
                p.y += dy;
            }
        }
    }

    function drawHexagon(c, x1, y1, x2, y2) {
        const cx = (x1 + x2) / 2;
        const cy = (y1 + y2) / 2;
        const rx = Math.abs(x2 - x1) / 2;
        const ry = Math.abs(y2 - y1) / 2;
        c.beginPath();
        for (let i = 0; i < 6; i++) {
            const angle = (Math.PI / 3) * i;
            const x = cx + rx * Math.cos(angle);
            const y = cy + ry * Math.sin(angle);
            if (i === 0) c.moveTo(x, y);
            else c.lineTo(x, y);
        }
        c.closePath();
        c.stroke();
    }

    function drawPentagon(c, x1, y1, x2, y2) {
        const cx = (x1 + x2) / 2;
        const cy = (y1 + y2) / 2;
        const rx = Math.abs(x2 - x1) / 2;
        const ry = Math.abs(y2 - y1) / 2;
        c.beginPath();
        for (let i = 0; i < 5; i++) {
            const angle = ((2 * Math.PI) / 5) * i - Math.PI / 2;
            const x = cx + rx * Math.cos(angle);
            const y = cy + ry * Math.sin(angle);
            if (i === 0) c.moveTo(x, y);
            else c.lineTo(x, y);
        }
        c.closePath();
        c.stroke();
    }

    function drawStar(c, x1, y1, x2, y2) {
        const cx = (x1 + x2) / 2;
        const cy = (y1 + y2) / 2;
        const outerRadius = Math.min(Math.abs(x2 - x1), Math.abs(y2 - y1)) / 2;
        const innerRadius = outerRadius / 2;
        c.beginPath();
        for (let i = 0; i < 10; i++) {
            const radius = i % 2 === 0 ? outerRadius : innerRadius;
            const angle = (Math.PI / 5) * i - Math.PI / 2;
            const x = cx + radius * Math.cos(angle);
            const y = cy + radius * Math.sin(angle);
            if (i === 0) c.moveTo(x, y);
            else c.lineTo(x, y);
        }
        c.closePath();
        c.stroke();
    }

    function drawDiamond(c, x1, y1, x2, y2) {
        const cx = (x1 + x2) / 2;
        const cy = (y1 + y2) / 2;
        c.beginPath();
        c.moveTo(cx, y1);
        c.lineTo(x2, cy);
        c.lineTo(cx, y2);
        c.lineTo(x1, cy);
        c.closePath();
        c.stroke();
    }

    function drawArrow(c, x1, y1, x2, y2) {
        const angle = Math.atan2(y2 - y1, x2 - x1);
        const headLength = 20;
        c.beginPath();
        c.moveTo(x1, y1);
        c.lineTo(x2, y2);
        c.lineTo(x2 - headLength * Math.cos(angle - Math.PI / 6), y2 - headLength * Math.sin(angle - Math.PI / 6));
        c.moveTo(x2, y2);
        c.lineTo(x2 - headLength * Math.cos(angle + Math.PI / 6), y2 - headLength * Math.sin(angle + Math.PI / 6));
        c.stroke();
    }

    function drawShape(shape, c = ctx) {
        c.save();
        c.lineWidth = 2;
        c.lineCap = c.lineJoin = "round";
        c.globalAlpha = shape.opacity ?? 1;
        c.strokeStyle = shape.color || "#000000";

        if (shape.type === "brush") colorTools.drawBrush(c, shape);
        else if (shape.type === "fill") colorTools.drawSnapshot(c, shape);
        else if (shape.type === "rectangle") {
            c.beginPath();
            c.rect(shape.x, shape.y, shape.width, shape.height);
            c.stroke();
        } else if (shape.type === "square") {
            c.beginPath();
            c.rect(shape.startx, shape.starty, shape.side, shape.side);
            c.stroke();
        } else if (shape.type === "circle") {
            c.beginPath();
            c.arc(shape.x, shape.y, shape.radius, 0, 2 * Math.PI);
            c.stroke();
        } else if (shape.type === "heart") {
            const { x, y, size: s } = shape;
            c.beginPath();
            c.moveTo(x, y - s / 4);
            c.bezierCurveTo(x - s / 2, y - s / 2, x - s, y + s / 4, x, y + s);
            c.bezierCurveTo(x + s, y + s / 4, x + s / 2, y - s / 2, x, y - s / 4);
            c.stroke();
        } else if (shape.type === "triangle") {
            // Always draw upright with apex pointing up
            const topY = Math.min(shape.y1, shape.y2);
            const bottomY = Math.max(shape.y1, shape.y2);
            c.beginPath();
            c.moveTo((shape.x1 + shape.x2) / 2, topY);
            c.lineTo(shape.x2, bottomY);
            c.lineTo(shape.x1, bottomY);
            c.closePath();
            c.stroke();
        } else if (shape.type === "line") {
            c.beginPath();
            c.moveTo(shape.x1, shape.y1);
            c.lineTo(shape.x2, shape.y2);
            c.stroke();
        } else if (shape.type === "pencil" || shape.type === "erase") {
            if (shape.type === "erase") {
                c.globalCompositeOperation = "destination-out";
                c.globalAlpha = 1;
                c.lineWidth = 20;
            }
            if (shape.points && shape.points.length) {
                c.beginPath();
                c.moveTo(shape.points[0].x, shape.points[0].y);
                for (const p of shape.points) c.lineTo(p.x, p.y);
                c.stroke();
            }
        } else if (shape.type === "hexagon") drawHexagon(c, shape.x1, shape.y1, shape.x2, shape.y2);
        else if (shape.type === "pentagon") drawPentagon(c, shape.x1, shape.y1, shape.x2, shape.y2);
        else if (shape.type === "star") drawStar(c, shape.startx, shape.starty, shape.endx, shape.endy);
        else if (shape.type === "diamond") drawDiamond(c, shape.startx, shape.starty, shape.endx, shape.endy);
        else drawArrow(c, shape.startx, shape.starty, shape.endx, shape.endy);

        if (shape.fill) {
            c.globalAlpha = shape.fillOpacity ?? 1;
            c.fillStyle = shape.fill;
            c.fill();
            c.globalAlpha = shape.opacity ?? 1;
            c.stroke();
        }
        c.restore();
    }

    function drawResizeHandles(shape) {
        const b = getShapeBounds(shape);
        if (!b) return;
        const { left, top, right, bottom } = b;
        const cx = (left + right) / 2;
        const cy = (top + bottom) / 2;

        ctx2.save();
        ctx2.fillStyle = "#ffffff";
        ctx2.strokeStyle = "#2557ff";
        ctx2.lineWidth = 1.25;
        ctx2.setLineDash([4, 4]);
        ctx2.strokeRect(left, top, right - left, bottom - top);
        ctx2.setLineDash([]);

        for (const [x, y] of [[cx, top], [right, cy], [cx, bottom], [left, cy]]) {
            if ((bottom - top <= 14 && x === cx) || (right - left <= 14 && y === cy)) continue;
            ctx2.fillRect(x - 4, y - 4, 8, 8);
            ctx2.strokeRect(x - 4, y - 4, 8, 8);
        }
        ctx2.restore();
    }

    function redraw() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx2.clearRect(0, 0, canvas2.width, canvas2.height);
        for (const s of shapes) drawShape(s);
        if (shapes[selectedobj]) drawResizeHandles(shapes[selectedobj]);
    }

    function updateCursor(mouseEvent) {
        if (!selectedtool) {
            canvas.style.cursor = "default";
            return;
        }
        if (moving) {
            canvas.style.cursor = "grabbing";
            return;
        }
        if (selectedtool === "select") {
            if (mouseEvent && shapes[selectedobj]) {
                const { x, y } = getmousepos(mouseEvent);
                const side = window.ResizeTools.getResizeSide(shapes[selectedobj], x, y, getShapeBounds);
                if (side === "left" || side === "right") {
                    canvas.style.cursor = "ew-resize";
                    return;
                }
                if (side === "top" || side === "bottom") {
                    canvas.style.cursor = "ns-resize";
                    return;
                }
            }
            canvas.style.cursor = "grab";
            return;
        }
        if (["eyedropper", "bucket", "border"].includes(selectedtool)) {
            canvas.style.cursor = "pointer";
            return;
        }
        canvas.style.cursor = "crosshair";
    }

    // Wire color tools module
    const colorTools = window.ColorToolsFactory.init({
        canvas,
        ctx,
        shapes,
        getCurrentColor: () => currentColor,
        setCurrentColor: (c) => { currentColor = c; },
        getCurrentOpacity: () => currentOpacity,
        setCurrentOpacity: (o) => { currentOpacity = o; },
        getSelectedShape: () => shapes[selectedobj] || null,
        copyShapes,
        saveState,
        redraw,
        drawShape,
        markDirty
    });

    canvas.addEventListener("mousedown", (event) => {
        if (event.button !== 0 || !selectedtool) return;
        const { x, y } = getmousepos(event);

        if (selectedtool === "eyedropper") {
            colorTools.pick(x, y);
            return;
        }
        if (selectedtool === "bucket") {
            colorTools.fill(x, y);
            return;
        }
        if (selectedtool === "border") {
            const i = findShape(x, y);
            if (i > -1 && (shapes[i].color !== currentColor || shapes[i].opacity !== currentOpacity)) {
                saveState();
                shapes[i].color = currentColor;
                shapes[i].opacity = currentOpacity;
                redraw();
                markDirty();
            }
            return;
        }

        startx = lastMouseX = x;
        starty = lastMouseY = y;
        changed = false;
        before = copyShapes();

        if (selectedtool === "select") {
            const current = shapes[selectedobj];
            const side = current ? window.ResizeTools.getResizeSide(current, x, y, getShapeBounds) : "";
            if (current && side) {
                window.ResizeTools.beginResize(current, side);
                resizing = true;
            } else {
                selectedobj = findShape(x, y);
                moving = selectedobj > -1;
                redraw();
            }
            updateCursor(event);
            return;
        }

        isdrawing = true;
        if (["pencil", "brush", "erase"].includes(selectedtool)) {
            shapes.push({
                type: selectedtool,
                color: currentColor,
                opacity: currentOpacity,
                points: [{ x, y }]
            });
        }
    });

    window.addEventListener("mousemove", (event) => {
        if (!resizing && !moving && !isdrawing) {
            if (event.target === canvas) updateCursor(event);
            return;
        }

        const { x, y } = getmousepos(event);
        if (resizing || moving) {
            changed = true;
            if (resizing) {
                window.ResizeTools.resizeShape(shapes[selectedobj], x - startx, y - starty, getShapeBounds);
            } else {
                moveShape(shapes[selectedobj], x - lastMouseX, y - lastMouseY);
            }
            lastMouseX = x;
            lastMouseY = y;
            redraw();
        } else if (["pencil", "brush", "erase"].includes(selectedtool)) {
            changed = true;
            shapes[shapes.length - 1].points.push({ x, y });
            redraw();
        } else {
            ctx2.clearRect(0, 0, canvas2.width, canvas2.height);
            drawShape(makeShape(selectedtool, startx, starty, x, y), ctx2);
        }
    });

    window.addEventListener("mouseup", (event) => {
        if (resizing || moving) {
            if (changed) {
                saveState(before);
                markDirty();
            }
            resizing = moving = false;
            window.ResizeTools.endResize();
            updateCursor(event);
            redraw();
            return;
        }

        if (!isdrawing) return;
        isdrawing = false;
        const { x, y } = getmousepos(event);

        if (["pencil", "brush", "erase"].includes(selectedtool)) {
            if (changed) {
                saveState(before);
                markDirty();
            } else {
                // Remove single-point accidental click without pushing empty undo state
                shapes.pop();
            }
        } else if (selectedtool === "heart" || Math.hypot(x - startx, y - starty) > 3) {
            saveState(before);
            shapes.push(makeShape(selectedtool, startx, starty, x, y));
            selectedobj = shapes.length - 1;
            selectedtool = "select";
            showActive();
            updateCursor(event);
            markDirty();
        }
        redraw();
    });

    window.addEventListener("beforeunload", (event) => {
        if (isDirty) {
            event.preventDefault();
            event.returnValue = "";
        }
    });

    // Subscribe to real-time live whiteboard collaboration channel
    syncChannel = auth.client.channel(`coboard:ws:${workspaceOwnerId}:board`, {
        config: { broadcast: { self: false } }
    });
    syncChannel
        .on("broadcast", { event: "board-update" }, async ({ payload }) => {
            if (!payload || payload.sender === clientInstanceId || !Array.isArray(payload.shapes)) return;
            const loaded = await hydrateShapes(payload.shapes);
            shapes.splice(0, shapes.length, ...loaded);
            selectedobj = -1;
            redraw();
            isDirty = false;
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

    await loadBoard();
});
