// CoBoard — Whiteboard Resize Helpers (cleaned & scoped)
(function () {
    let originalShape = null;
    let resizeSide = "";

    function getResizeSide(shape, mouseX, mouseY, getShapeBounds) {
        const bounds = getShapeBounds(shape);
        if (!bounds) return "";

        const { left, top, right, bottom } = bounds;
        const tolerance = 8;
        const flat = bottom - top <= 2 * tolerance;
        const thin = right - left <= 2 * tolerance;
        const withinX = mouseX >= left - tolerance && mouseX <= right + tolerance;
        const withinY = mouseY >= top - tolerance && mouseY <= bottom + tolerance;

        if (!thin && withinY && Math.abs(mouseX - left) <= tolerance) return "left";
        if (!thin && withinY && Math.abs(mouseX - right) <= tolerance) return "right";
        if (!flat && withinX && Math.abs(mouseY - top) <= tolerance) return "top";
        if (!flat && withinX && Math.abs(mouseY - bottom) <= tolerance) return "bottom";
        return "";
    }

    function beginResize(shape, side) {
        originalShape = structuredClone(shape);
        resizeSide = side;
    }

    function endResize() {
        originalShape = null;
        resizeSide = "";
    }

    function resizeShape(shape, dx, dy, getShapeBounds) {
        if (!originalShape || !resizeSide) return;
        const o = getShapeBounds(originalShape);
        if (!o) return;
        const n = { ...o };
        n[resizeSide] += (resizeSide === "left" || resizeSide === "right") ? dx : dy;

        // Prevent flipping inside out
        if (resizeSide === "left") n.left = Math.min(n.left, o.right - 5);
        if (resizeSide === "right") n.right = Math.max(n.right, o.left + 5);
        if (resizeSide === "top") n.top = Math.min(n.top, o.bottom - 5);
        if (resizeSide === "bottom") n.bottom = Math.max(n.bottom, o.top + 5);

        scaleShape(shape, originalShape, o, n);
    }

    function scaleShape(shape, from, o, n) {
        const sx = o.right > o.left ? (n.right - n.left) / (o.right - o.left) : 1;
        const sy = o.bottom > o.top ? (n.bottom - n.top) / (o.bottom - o.top) : 1;
        const X = (v) => n.left + (v - o.left) * sx;
        const Y = (v) => n.top + (v - o.top) * sy;

        // Keep proportions for circle, square, and heart
        const k = (resizeSide === "top" || resizeSide === "bottom") ? sy : (sx !== 1 ? sx : sy);
        const fromLeft = resizeSide === "left";
        const fromTop = resizeSide === "top";

        if (shape.type === "circle") {
            shape.radius = from.radius * k;
            shape.x = fromLeft ? n.right - shape.radius : n.left + shape.radius;
            shape.y = fromTop ? n.bottom - shape.radius : n.top + shape.radius;
        } else if (shape.type === "square") {
            shape.side = from.side * k;
            shape.startx = fromLeft ? n.right - shape.side : n.left;
            shape.starty = fromTop ? n.bottom - shape.side : n.top;
        } else if (shape.type === "heart") {
            shape.size = from.size * k;
            shape.x = fromLeft ? n.right - shape.size : n.left + shape.size;
            shape.y = fromTop ? n.bottom - shape.size : n.top + shape.size / 2;
        } else if (shape.type === "rectangle") {
            shape.x = X(from.x);
            shape.y = Y(from.y);
            shape.width = from.width * sx;
            shape.height = from.height * sy;
        } else if (shape.points) {
            shape.points = from.points.map((p) => ({ x: X(p.x), y: Y(p.y) }));
        } else {
            for (const [a, b] of [["x1", "y1"], ["x2", "y2"], ["startx", "starty"], ["endx", "endy"]]) {
                if (a in from) {
                    shape[a] = X(from[a]);
                    shape[b] = Y(from[b]);
                }
            }
        }
    }

    window.ResizeTools = {
        getResizeSide,
        beginResize,
        endResize,
        resizeShape
    };
})();
