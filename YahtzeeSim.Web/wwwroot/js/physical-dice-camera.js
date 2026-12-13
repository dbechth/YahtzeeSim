window.yahtzeeSimPhysicalDice = (function () {
    "use strict";

    const width = 640;
    const height = 360;
    const processInterval = 120;
    const stableFramesRequired = 5;

    let video = null;
    let canvas = null;
    let context = null;
    let stream = null;
    let listener = null;
    let timer = 0;
    let processing = false;
    let paused = false;
    let pending = false;
    let requireMotion = false;
    let reframePending = false;
    let rollCount = 0;
    let engineValues = [0, 0, 0, 0, 0];
    let previousGray = null;
    let stableCandidate = null;
    let pendingCandidate = null;
    let stableFrames = 0;
    let committedBoxes = [];
    let lastPublished = "";
    let lastPublishTime = 0;

    const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

    function emptyMessage(state, message, values, held, confidence) {
        return { state, values: values || [], held: held || [], confidence: confidence || [], message };
    }

    async function publish(state, message, candidate, force) {
        if (!listener) {
            return;
        }

        const key = state + ":" + message + ":" + (candidate ? candidate.values.join("") : "");
        const now = performance.now();
        if (!force && key === lastPublished && now - lastPublishTime < 900) {
            return;
        }

        lastPublished = key;
        lastPublishTime = now;
        const payload = candidate
            ? {
                state,
                values: candidate.values,
                held: candidate.held,
                confidence: candidate.confidence,
                message
            }
            : emptyMessage(state, message);

        try {
            await listener.invokeMethodAsync("OnCameraDetection", payload);
        } catch {
            // Blazor may be disposing while the final camera frame is being delivered.
        }
    }

    function otsu(gray) {
        const histogram = new Uint32Array(256);
        for (let i = 0; i < gray.length; i++) {
            histogram[gray[i]]++;
        }

        let total = gray.length;
        let sum = 0;
        for (let i = 0; i < 256; i++) {
            sum += i * histogram[i];
        }

        let backgroundWeight = 0;
        let backgroundSum = 0;
        let best = 0;
        let threshold = 120;
        for (let i = 0; i < 256; i++) {
            backgroundWeight += histogram[i];
            if (backgroundWeight === 0 || backgroundWeight === total) {
                continue;
            }

            backgroundSum += i * histogram[i];
            const foregroundWeight = total - backgroundWeight;
            const backgroundMean = backgroundSum / backgroundWeight;
            const foregroundMean = (sum - backgroundSum) / foregroundWeight;
            const variance = backgroundWeight * foregroundWeight * Math.pow(backgroundMean - foregroundMean, 2);
            if (variance > best) {
                best = variance;
                threshold = i;
            }
        }

        return threshold;
    }

    function componentsForMask(gray, threshold, light, margin) {
        const mask = new Uint8Array(gray.length);
        const visited = new Uint8Array(gray.length);
        for (let y = margin; y < height - margin; y++) {
            for (let x = margin; x < width - margin; x++) {
                const index = y * width + x;
                mask[index] = light ? (gray[index] >= threshold ? 1 : 0) : (gray[index] <= threshold ? 1 : 0);
            }
        }

        const queue = new Int32Array(gray.length);
        const result = [];
        const frameArea = width * height;
        const minArea = Math.max(55, Math.round(frameArea * 0.00024));
        const maxArea = Math.round(frameArea * 0.035);

        for (let y = margin; y < height - margin; y++) {
            for (let x = margin; x < width - margin; x++) {
                const start = y * width + x;
                if (!mask[start] || visited[start]) {
                    continue;
                }

                let head = 0;
                let tail = 0;
                queue[tail++] = start;
                visited[start] = 1;
                let minX = x;
                let maxX = x;
                let minY = y;
                let maxY = y;
                let area = 0;

                while (head < tail) {
                    const current = queue[head++];
                    const cy = Math.floor(current / width);
                    const cx = current - cy * width;
                    area++;
                    minX = Math.min(minX, cx);
                    maxX = Math.max(maxX, cx);
                    minY = Math.min(minY, cy);
                    maxY = Math.max(maxY, cy);

                    const neighbors = [
                        cx > margin ? current - 1 : -1,
                        cx < width - margin - 1 ? current + 1 : -1,
                        cy > margin ? current - width : -1,
                        cy < height - margin - 1 ? current + width : -1
                    ];
                    for (const neighbor of neighbors) {
                        if (neighbor >= 0 && mask[neighbor] && !visited[neighbor]) {
                            visited[neighbor] = 1;
                            queue[tail++] = neighbor;
                        }
                    }
                }

                if (area < minArea || area > maxArea) {
                    continue;
                }

                const boxWidth = maxX - minX + 1;
                const boxHeight = maxY - minY + 1;
                const aspect = boxWidth / boxHeight;
                const fill = area / (boxWidth * boxHeight);
                if (boxWidth < 12 || boxHeight < 12 || boxWidth > 105 || boxHeight > 105
                    || aspect < 0.56 || aspect > 1.78 || fill < 0.31) {
                    continue;
                }

                result.push({
                    x: minX,
                    y: minY,
                    w: boxWidth,
                    h: boxHeight,
                    cx: (minX + maxX) / 2,
                    cy: (minY + maxY) / 2,
                    area,
                    fill,
                    aspect,
                    light,
                    threshold
                });
            }
        }

        return result;
    }

    function pipBlobs(gray, die) {
        const borderX = Math.max(2, Math.round(die.w * 0.14));
        const borderY = Math.max(2, Math.round(die.h * 0.14));
        const innerX = die.x + borderX;
        const innerY = die.y + borderY;
        const innerRight = die.x + die.w - borderX;
        const innerBottom = die.y + die.h - borderY;
        if (innerRight <= innerX || innerBottom <= innerY) {
            return [];
        }

        const samples = [];
        for (let y = innerY; y < innerBottom; y++) {
            for (let x = innerX; x < innerRight; x++) {
                samples.push(gray[y * width + x]);
            }
        }
        samples.sort((a, b) => a - b);
        const face = samples[Math.floor(samples.length * (die.light ? 0.78 : 0.22))];
        const innerWidth = innerRight - innerX;
        const innerHeight = innerBottom - innerY;
        const innerLength = innerWidth * innerHeight;
        const mask = new Uint8Array(innerLength);
        const distanceThreshold = Math.max(20, Math.round(Math.abs(face - 128) * 0.08 + 18));
        for (let y = innerY; y < innerBottom; y++) {
            for (let x = innerX; x < innerRight; x++) {
                const pixel = gray[y * width + x];
                mask[(y - innerY) * innerWidth + (x - innerX)] = die.light
                    ? (face - pixel >= distanceThreshold ? 1 : 0)
                    : (pixel - face >= distanceThreshold ? 1 : 0);
            }
        }

        const visited = new Uint8Array(innerLength);
        const queue = new Int32Array(innerLength);
        const blobs = [];
        const innerArea = innerLength;
        const minArea = Math.max(2, Math.round(innerArea * 0.0025));
        const maxArea = Math.round(innerArea * 0.075);

        for (let localY = 0; localY < innerHeight; localY++) {
            for (let localX = 0; localX < innerWidth; localX++) {
                const start = localY * innerWidth + localX;
                if (!mask[start] || visited[start]) {
                    continue;
                }

                let head = 0;
                let tail = 0;
                queue[tail++] = start;
                visited[start] = 1;
                let minX = innerX + localX;
                let maxX = innerX + localX;
                let minY = innerY + localY;
                let maxY = innerY + localY;
                let area = 0;
                while (head < tail) {
                    const current = queue[head++];
                    const y = Math.floor(current / innerWidth);
                    const x = current - y * innerWidth;
                    const cx = innerX + x;
                    const cy = innerY + y;
                    area++;
                    minX = Math.min(minX, cx);
                    maxX = Math.max(maxX, cx);
                    minY = Math.min(minY, cy);
                    maxY = Math.max(maxY, cy);
                    const neighbors = [
                        x > 0 ? current - 1 : -1,
                        x < innerWidth - 1 ? current + 1 : -1,
                        y > 0 ? current - innerWidth : -1,
                        y < innerHeight - 1 ? current + innerWidth : -1
                    ];
                    for (const neighbor of neighbors) {
                        if (neighbor >= 0 && mask[neighbor] && !visited[neighbor]) {
                            visited[neighbor] = 1;
                            queue[tail++] = neighbor;
                        }
                    }
                }

                const bw = maxX - minX + 1;
                const bh = maxY - minY + 1;
                const aspect = bw / bh;
                if (area >= minArea && area <= maxArea && aspect > 0.45 && aspect < 2.2) {
                    blobs.push({ x: (minX + maxX) / 2, y: (minY + maxY) / 2, area });
                }
            }
        }

        if (blobs.length > 10) {
            return [];
        }
        return blobs;
    }

    function chooseDice(candidates) {
        if (candidates.length < 5) {
            return [];
        }

        const sorted = candidates.slice().sort((a, b) => a.area - b.area);
        let best = [];
        let bestScore = -Infinity;
        for (let start = 0; start <= sorted.length - 5; start++) {
            for (const polarity of [true, false]) {
                const group = sorted.slice(start, start + 5).filter(item => item.light === polarity);
                if (group.length !== 5) {
                    continue;
                }

                const areas = group.map(item => item.area).sort((a, b) => a - b);
                const median = areas[2];
                if (areas[4] / areas[0] > 2.5) {
                    continue;
                }

                const sizeScore = 1 - group.reduce((sum, item) => sum + Math.abs(item.area - median) / median, 0) / 5;
                const shapeScore = group.reduce((sum, item) =>
                    sum + clamp(1 - Math.abs(item.aspect - 1) * 0.65, 0, 1) + clamp(item.fill, 0, 1), 0) / 10;
                const score = sizeScore + shapeScore;
                if (score > bestScore) {
                    bestScore = score;
                    best = group;
                }
            }
        }

        if (best.length !== 5) {
            const byPolarity = [candidates.filter(c => c.light), candidates.filter(c => !c.light)];
            best = byPolarity.filter(group => group.length >= 5).sort((a, b) => b.length - a.length)[0] || [];
            if (best.length > 5) {
                best.sort((a, b) => b.area - a.area);
                best = best.slice(0, 5);
            }
        }
        return best;
    }

    function findDice(gray) {
        const threshold = otsu(gray);
        const margin = 12;
        const raw = componentsForMask(gray, threshold, true, margin)
            .concat(componentsForMask(gray, threshold, false, margin));
        const selected = chooseDice(raw);
        if (selected.length !== 5) {
            return { dice: [], totalCandidates: raw.length };
        }

        return {
            dice: selected.map(die => {
                const blobs = pipBlobs(gray, die);
                const shapeConfidence = clamp(1 - Math.abs(die.aspect - 1) * 0.58, 0, 1) * 0.45
                    + clamp((die.fill - 0.3) / 0.6, 0, 1) * 0.25;
                const pipConfidence = blobs.length >= 1 && blobs.length <= 6 ? 0.3 : 0;
                return {
                    ...die,
                    value: blobs.length >= 1 && blobs.length <= 6 ? blobs.length : 0,
                    confidence: clamp(shapeConfidence + pipConfidence, 0, 1)
                };
            }),
            totalCandidates: raw.length
        };
    }

    function estimateTranslation(previous, current) {
        if (!previous.length || !current.length) {
            return { x: 0, y: 0, score: 0 };
        }

        const candidates = [];
        for (const oldBox of previous) {
            for (const newBox of current) {
                candidates.push({ x: newBox.cx - oldBox.cx, y: newBox.cy - oldBox.cy, score: 0 });
            }
        }

        for (const shift of candidates) {
            shift.score = previous.reduce((sum, oldBox) => {
                const target = { x: oldBox.cx + shift.x, y: oldBox.cy + shift.y };
                const nearest = Math.min(...current.map(box => distance(target, { x: box.cx, y: box.cy })));
                return sum + (nearest < Math.max(oldBox.w, oldBox.h) * 0.72 ? 1 : 0);
            }, 0);
        }

        candidates.sort((a, b) => b.score - a.score);
        return candidates[0] || { x: 0, y: 0, score: 0 };
    }

    function orderAndTrack(dice) {
        if (!committedBoxes.length || rollCount === 0) {
            return dice
                .slice()
                .sort((a, b) => Math.abs(a.cy - b.cy) < height * 0.09 ? a.cx - b.cx : a.cy - b.cy)
                .map(box => ({ ...box, held: false }));
        }

        const shift = estimateTranslation(committedBoxes, dice);
        const remaining = dice.slice();
        const ordered = [];
        for (let index = 0; index < committedBoxes.length; index++) {
            const oldBox = committedBoxes[index];
            const target = { x: oldBox.cx + shift.x, y: oldBox.cy + shift.y };
            let best = -1;
            let bestDistance = Infinity;
            for (let i = 0; i < remaining.length; i++) {
                const d = distance(target, { x: remaining[i].cx, y: remaining[i].cy });
                if (d < bestDistance) {
                    best = i;
                    bestDistance = d;
                }
            }

            const current = remaining.splice(best, 1)[0];
            const heldRadius = Math.max(oldBox.w, oldBox.h, current.w, current.h) * 0.72;
            ordered.push({
                ...current,
                held: bestDistance <= heldRadius && current.value === engineValues[index]
            });
        }

        return ordered;
    }

    function candidateFromDice(dice) {
        const tracked = orderAndTrack(dice);
        return {
            dice: tracked,
            values: tracked.map(item => item.value),
            held: tracked.map(item => item.held),
            confidence: tracked.map(item => item.confidence)
        };
    }

    function sameCandidate(first, second) {
        if (!first || !second || first.values.join() !== second.values.join()) {
            return false;
        }

        for (let i = 0; i < first.dice.length; i++) {
            const tolerance = Math.max(first.dice[i].w, first.dice[i].h, 18) * 0.38;
            if (distance(first.dice[i], second.dice[i]) > tolerance) {
                return false;
            }
        }
        return true;
    }

    function hasNewOutcome(candidate) {
        if (!committedBoxes.length || !candidate.values.length) {
            return true;
        }

        if (candidate.values.some((value, index) => value !== engineValues[index])) {
            return true;
        }

        const shift = estimateTranslation(committedBoxes, candidate.dice);
        return candidate.dice.some((box, index) => {
            const target = {
                x: committedBoxes[index].cx + shift.x,
                y: committedBoxes[index].cy + shift.y
            };
            return distance({ x: box.cx, y: box.cy }, target) > Math.max(box.w, box.h) * 0.64;
        });
    }

    function drawOverlay(dice) {
        context.strokeStyle = "rgba(255, 255, 255, 0.5)";
        context.lineWidth = 2;
        context.setLineDash([8, 8]);
        context.strokeRect(width * 0.08, height * 0.08, width * 0.84, height * 0.84);
        context.setLineDash([]);

        for (const die of dice) {
            const good = die.confidence >= 0.72 && die.value > 0;
            context.strokeStyle = good ? "#7cf3a5" : "#ffd166";
            context.fillStyle = good ? "rgba(12, 90, 48, 0.78)" : "rgba(96, 56, 0, 0.82)";
            context.lineWidth = good ? 3 : 2;
            context.strokeRect(die.x, die.y, die.w, die.h);
            context.fillRect(die.x, Math.max(0, die.y - 22), 34, 22);
            context.fillStyle = "#ffffff";
            context.font = "bold 16px system-ui, sans-serif";
            context.fillText(die.value || "?", die.x + 11, Math.max(16, die.y - 6));
        }
    }

    async function process() {
        if (processing || paused || !video || video.readyState < 2) {
            return;
        }
        processing = true;
        try {
            context.drawImage(video, 0, 0, width, height);
            const image = context.getImageData(0, 0, width, height);
            const gray = new Uint8ClampedArray(width * height);
            for (let pixel = 0, i = 0; pixel < gray.length; pixel++, i += 4) {
                gray[pixel] = Math.round(
                    image.data[i] * 0.299 +
                    image.data[i + 1] * 0.587 +
                    image.data[i + 2] * 0.114
                );
            }

            let movingPixels = 0;
            if (previousGray) {
                for (let i = 0; i < gray.length; i++) {
                    if (Math.abs(gray[i] - previousGray[i]) > 24) {
                        movingPixels++;
                    }
                }
            }
            previousGray = gray;
            const motion = previousGray ? movingPixels / gray.length : 0;
            if (motion > 0.026 && !reframePending) {
                requireMotion = false;
                if (!pending) {
                    await publish("moving", "Dice are moving. Waiting for the table to settle.");
                }
            }

            const found = findDice(gray);
            drawOverlay(found.dice);
            if (found.dice.length !== 5) {
                stableFrames = 0;
                stableCandidate = null;
                if (!pending && motion <= 0.02) {
                    const missing = found.dice.length === 0
                        ? "I cannot isolate five dice. Improve lighting, contrast, or camera height."
                        : `${found.dice.length} dice visible. Keep all five flat and fully visible.`;
                    await publish("incomplete", missing);
                }
                return;
            }

            const candidate = candidateFromDice(found.dice);
            if (motion > 0.018) {
                stableFrames = 0;
                stableCandidate = null;
                return;
            }

            if (sameCandidate(stableCandidate, candidate)) {
                stableFrames++;
            } else {
                stableCandidate = candidate;
                stableFrames = 1;
            }

            if (stableFrames < stableFramesRequired || pending) {
                return;
            }

            const readable = candidate.values.every(value => value >= 1 && value <= 6);
            const confident = candidate.confidence.every(value => value >= 0.72);
            if (!readable || !confident) {
                await publish(
                    "uncertain",
                    "A die is cocked, blurred, or unclear. Correct the highlighted value or reroll it.",
                    candidate
                );
                return;
            }

            if (reframePending) {
                committedBoxes = candidate.dice;
                reframePending = false;
                requireMotion = true;
                stableFrames = 0;
                await publish("ready", "Camera position updated. The next roll will be tracked automatically.", candidate, true);
                return;
            }

            if (requireMotion || !hasNewOutcome(candidate)) {
                await publish("ready", "Waiting for movement. Roll the dice you want to reroll.", candidate);
                return;
            }

            if (rollCount >= 3) {
                return;
            }

            pending = true;
            pendingCandidate = candidate;
            requireMotion = false;
            await publish("stable", `Roll detected: ${candidate.values.join(", ")}.`, candidate, true);
        } catch (error) {
            await publish("error", "Vision processing paused after an unexpected camera-frame error.", null, true);
            if (listener) {
                try {
                    await listener.invokeMethodAsync("OnCameraError", String(error && error.message ? error.message : error));
                } catch {
                    // The component may have been removed.
                }
            }
            paused = true;
        } finally {
            processing = false;
        }
    }

    function startLoop() {
        if (timer) {
            clearInterval(timer);
        }
        timer = setInterval(process, processInterval);
    }

    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = 0;
        }
        if (stream) {
            for (const track of stream.getTracks()) {
                track.stop();
            }
        }
        if (video) {
            video.srcObject = null;
        }
        video = null;
        canvas = null;
        context = null;
        stream = null;
        listener = null;
        pending = false;
    }

    return {
        start: async function (videoElement, canvasElement, dotNetListener, currentRoll, values) {
            stop();
            video = videoElement;
            canvas = canvasElement;
            listener = dotNetListener;
            rollCount = currentRoll || 0;
            engineValues = Array.isArray(values) ? values.slice() : [0, 0, 0, 0, 0];
            committedBoxes = [];
            previousGray = null;
            stableCandidate = null;
            pendingCandidate = null;
            pending = false;
            paused = false;
            stableFrames = 0;
            requireMotion = true;
            reframePending = false;
            canvas.width = width;
            canvas.height = height;
            context = canvas.getContext("2d", { willReadFrequently: true });
            if (!context) {
                throw new Error("This browser cannot provide a camera analysis canvas.");
            }
            if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
                throw new Error("Camera access is not available in this browser or context.");
            }

            stream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: {
                    facingMode: { ideal: "environment" },
                    width: { ideal: 1280 },
                    height: { ideal: 720 }
                }
            });
            video.srcObject = stream;
            await video.play();
            startLoop();
            return "Frame all five dice. Processing is local; leave dice still for about a second after each roll.";
        },
        stop,
        reframe: function () {
            previousGray = null;
            stableCandidate = null;
            stableFrames = 0;
            pending = false;
            reframePending = rollCount > 0;
            paused = false;
            return reframePending
                ? "Hold the camera steady with the current five dice visible. This updates positions without counting a roll."
                : "Hold the camera steady, then roll the five dice.";
        },
        acceptRoll: function (values) {
            const accepted = pendingCandidate || stableCandidate;
            if (accepted) {
                committedBoxes = accepted.dice;
                engineValues = Array.isArray(values) ? values.slice() : accepted.values.slice();
            }
            pendingCandidate = null;
            pending = false;
            stableFrames = 0;
            requireMotion = true;
            lastPublished = "";
        },
        setPaused: function (value) {
            paused = Boolean(value);
            if (!paused) {
                previousGray = null;
                stableFrames = 0;
            }
        },
        diagnostics: function () {
            return {
                rollCount,
                pending,
                requireMotion,
                paused,
                reframePending,
                committedBoxes: committedBoxes.map(box => ({
                    cx: box.cx,
                    cy: box.cy,
                    value: box.value,
                    held: box.held
                })),
                engineValues,
                stableFrames
            };
        },
        setTurnState: function (currentRoll, values) {
            const nextRoll = currentRoll || 0;
            const accepted = pendingCandidate || stableCandidate;
            if (nextRoll > rollCount && accepted) {
                committedBoxes = accepted.dice;
            }
            rollCount = nextRoll;
            engineValues = Array.isArray(values) ? values.slice() : [0, 0, 0, 0, 0];
            pending = false;
            pendingCandidate = null;
            stableCandidate = null;
            stableFrames = 0;
            requireMotion = true;
            previousGray = null;
            if (rollCount === 0) {
                committedBoxes = [];
            }
        }
    };
})();
