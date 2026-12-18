// CoBoard — Whiteboard Colors, Brush, Eyedropper & Flood Fill
(function () {
    const toHex = (rgb) => "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("");
    const CLOSED_TYPES = new Set([
        "rectangle", "square", "circle", "heart",
        "triangle", "hexagon", "pentagon", "star", "diamond"
    ]);
    const scratch = document.createElement("canvas").getContext("2d");

    function init(api) {
        const picker = document.createElement("input");
        picker.type = "color";
        picker.style.cssText = "position:absolute;opacity:0;width:0;height:0;pointer-events:none";
        document.getElementById("paint").after(picker);

        const intensity = document.getElementById("intensity");
        const intensityValue = document.getElementById("intensity-value");
        let opacityBeforeDrag = null;

        function apply(changes, skipDuplicateCheck = false) {
            const shape = api.getSelectedShape();
            if (!shape) return;

            if (!skipDuplicateCheck) {
                const changed = Object.entries(changes).some(([k, v]) => shape[k] !== v);
                if (!changed) return;
            }

            api.saveState();
            Object.assign(shape, changes);
            api.redraw();
            api.markDirty();
        }

        function setColor(color, recolour = true) {
            api.setCurrentColor(color);
            document.getElementById("current-color").style.background = color;
            document.querySelectorAll(".palette-color").forEach((b) =>
                b.classList.toggle("selected", b.dataset.value.toLowerCase() === color.toLowerCase())
            );
            if (recolour) apply({ color });
        }

        document.querySelectorAll(".palette-color").forEach((b) =>
            b.addEventListener("click", () => setColor(b.dataset.value))
        );
        document.getElementById("paint").addEventListener("click", () => picker.click());
        picker.addEventListener("change", () => setColor(picker.value));

        // Live opacity preview while dragging slider; single undo entry on release
        intensity.addEventListener("pointerdown", () => {
            const shape = api.getSelectedShape();
            opacityBeforeDrag = shape ? api.copyShapes() : null;
        });

        intensity.addEventListener("input", () => {
            const nextOpacity = Number(intensity.value) / 100;
            intensityValue.textContent = `${intensity.value}%`;
            api.setCurrentOpacity(nextOpacity);
            const shape = api.getSelectedShape();
            if (shape) {
                shape.opacity = nextOpacity;
                api.redraw();
            }
        });

        intensity.addEventListener("change", () => {
            const shape = api.getSelectedShape();
            if (shape && opacityBeforeDrag) {
                api.saveState(opacityBeforeDrag);
                api.markDirty();
            }
            opacityBeforeDrag = null;
        });

        function drawBrush(c, shape) {
            if (!shape.points || !shape.points.length) return;
            c.lineWidth = 10;
            c.beginPath();
            c.moveTo(shape.points[0].x, shape.points[0].y);
            for (const p of shape.points) c.lineTo(p.x, p.y);
            c.stroke();
        }

        function drawSnapshot(c, shape) {
            if (shape.image) {
                c.drawImage(shape.image, 0, 0);
            }
        }

        function pick(x, y) {
            const px = Math.max(0, Math.min(api.canvas.width - 1, Math.floor(x)));
            const py = Math.max(0, Math.min(api.canvas.height - 1, Math.floor(y)));
            const [r, g, b, a] = api.ctx.getImageData(px, py, 1, 1).data;
            setColor(a ? toHex([r, g, b]) : "#ffffff", false);
        }

        function fill(x, y) {
            const shapes = api.shapes;
            // Inside a closed shape: store fill on the shape so it moves/resizes cleanly
            for (let i = shapes.length - 1; i >= 0; i--) {
                const shape = shapes[i];
                if (!CLOSED_TYPES.has(shape.type)) continue;
                api.drawShape(shape, scratch);
                if (!scratch.isPointInPath(x, y)) continue;

                const nextFill = api.getCurrentColor();
                const nextOpacity = api.getCurrentOpacity();
                if (shape.fill === nextFill && shape.fillOpacity === nextOpacity) return;

                api.saveState();
                shape.fill = nextFill;
                shape.fillOpacity = nextOpacity;
                api.redraw();
                api.markDirty();
                return;
            }
            floodFill(x, y);
        }

        function floodFill(x, y) {
            const w = api.canvas.width;
            const h = api.canvas.height;
            const startX = Math.max(0, Math.min(w - 1, Math.floor(x)));
            const startY = Math.max(0, Math.min(h - 1, Math.floor(y)));

            const src = api.ctx.getImageData(0, 0, w, h).data;
            const out = new ImageData(w, h);
            const start = (startY * w + startX) * 4;
            const target = src.slice(start, start + 4);
            const fillColor = api.getCurrentColor();
            const rgb = [1, 3, 5].map((i) => parseInt(fillColor.slice(i, i + 2), 16));
            const seen = new Uint8Array(w * h);
            const stack = [start / 4];

            while (stack.length) {
                const p = stack.pop();
                if (seen[p]) continue;
                seen[p] = 1;

                const idx = p * 4;
                if (target.some((v, i) => Math.abs(src[idx + i] - v) > 64)) {
                    const a = src[idx + 3] / 255;
                    if (a < 1) {
                        out.data.set(
                            [...rgb.map((v, i) => src[idx + i] * a + v * (1 - a)), 255],
                            idx
                        );
                    }
                    continue;
                }

                out.data.set([...rgb, 255], idx);
                const col = p % w;
                if (col > 0) stack.push(p - 1);
                if (col < w - 1) stack.push(p + 1);
                if (p >= w) stack.push(p - w);
                if (p < w * (h - 1)) stack.push(p + w);
            }

            const background =
                target[3] === 0 &&
                [0, w - 1, w * (h - 1), w * h - 1].every((corner) => seen[corner]);

            const image = document.createElement("canvas");
            image.width = w;
            image.height = h;
            const g = image.getContext("2d");
            g.putImageData(out, 0, 0);

            api.saveState();
            const layer = {
                type: "fill",
                image,
                opacity: api.getCurrentOpacity()
            };

            if (background) {
                g.fillStyle = fillColor;
                g.fillRect(0, 0, w, h);
                api.shapes.unshift(layer);
            } else {
                api.shapes.push(layer);
            }

            api.redraw();
            api.markDirty();
        }

        return { drawBrush, drawSnapshot, pick, fill };
    }

    window.ColorToolsFactory = { init };
})();
