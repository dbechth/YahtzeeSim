window.yahtzeeSimPhysicalDice = (function () {
    "use strict";

    const processInterval = 120;
    const stableFramesRequired = 5;
    const maxProcessingDimension = 720;
    const detectionRoi = { x: 0.07, y: 0.28, width: 0.86, height: 0.65 };

    let width = 640;
    let height = 360;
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
    let observedCandidate = null;
    let motionObserved = false;
    let lastMotionScore = 0;
    let stableFrames = 0;
    let committedBoxes = [];
    let lastPublished = "";
    let lastPublishTime = 0;
    let selectedDeviceId = "";
    let digitalZoom = 1;
    let maxZoom = 3;
    let minZoom = 1;
    let zoomStep = 0.1;
    let hardwareZoom = false;
    let recovering = false;
    let lifecycleInstalled = false;
    let lastCandidateCount = 0;
    let lastDiceCount = 0;
    let lastThreshold = 0;
    let lastCandidates = [];

    const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
    const roiBounds = () => ({
        left: Math.floor(width * detectionRoi.x),
        top: Math.floor(height * detectionRoi.y),
        right: Math.ceil(width * (detectionRoi.x + detectionRoi.width)),
        bottom: Math.ceil(height * (detectionRoi.y + detectionRoi.height))
    });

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
        const roi = roiBounds();
        const histogram = new Uint32Array(256);
        let total = 0;
        for (let y = roi.top; y < roi.bottom; y++) {
            for (let x = roi.left; x < roi.right; x++) {
                histogram[gray[y * width + x]]++;
                total++;
            }
        }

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

    function componentsForMask(mask, gray, light, margin) {
        const roi = roiBounds();
        const left = Math.max(roi.left, margin);
        const top = Math.max(roi.top, margin);
        const right = Math.min(roi.right, width - margin);
        const bottom = Math.min(roi.bottom, height - margin);
        const visited = new Uint8Array(gray.length);

        const mergeRadius = 3;
        for (let pass = 0; pass < mergeRadius; pass++) {
            const expanded = new Uint8Array(gray.length);
            for (let y = top; y < bottom; y++) {
                for (let x = left; x < right; x++) {
                    const index = y * width + x;
                    if (!mask[index]) {
                        continue;
                    }
                    for (let offsetY = -1; offsetY <= 1; offsetY++) {
                        for (let offsetX = -1; offsetX <= 1; offsetX++) {
                            expanded[index + (offsetY * width) + offsetX] = 1;
                        }
                    }
                }
            }
            mask = expanded;
        }

        const queue = new Int32Array(gray.length);
        const result = [];
        const frameArea = (right - left) * (bottom - top);
        const minArea = Math.max(80, Math.round(frameArea * 0.0015));
        const maxArea = Math.round(frameArea * 0.045);

        for (let y = top; y < bottom; y++) {
            for (let x = left; x < right; x++) {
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
                        cx > left ? current - 1 : -1,
                        cx < right - 1 ? current + 1 : -1,
                        cy > top ? current - width : -1,
                        cy < bottom - 1 ? current + width : -1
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
                const maxDieSide = Math.max(80, Math.round(Math.min(width, height) * 0.24));
                if (boxWidth < 14 || boxHeight < 12 || boxWidth > maxDieSide || boxHeight > maxDieSide
                    || aspect < 0.48 || aspect > 1.95 || fill < 0.24) {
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
                    threshold: 0
                });
            }
        }

        return result;
    }

    function neutralLightMask(imageData, gray) {
        const mask = new Uint8Array(gray.length);
        const roi = roiBounds();
        for (let y = roi.top; y < roi.bottom; y++) {
            for (let x = roi.left; x < roi.right; x++) {
                const index = y * width + x;
                const pixel = index * 4;
                const red = imageData[pixel];
                const green = imageData[pixel + 1];
                const blue = imageData[pixel + 2];
                const maximum = Math.max(red, green, blue);
                const minimum = Math.min(red, green, blue);
                const chroma = (maximum - minimum) / Math.max(1, maximum);
                const neutral = chroma <= 0.32;
                const bright = gray[index] >= 92;
                mask[index] = neutral && bright ? 1 : 0;
            }
        }
        return mask;
    }

    function pipBlobs(gray, die) {
        const borderX = Math.max(2, Math.round(die.w * 0.14));
        const borderY = Math.max(2, Math.round(die.h * 0.14));
        const innerX = die.x + borderX;
        const innerY = die.y + borderY;
        const innerRight = die.x + die.w - borderX;
        const innerBottom = Math.round(die.y + Math.min(die.h - borderY, die.h * 0.72));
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
        const minArea = Math.max(1, Math.round(innerArea * 0.0018));
        const maxArea = Math.round(innerArea * 0.12);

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
                if (area >= minArea && area <= maxArea && aspect > 0.4 && aspect < 2.6) {
                    blobs.push({ x: (minX + maxX) / 2, y: (minY + maxY) / 2, area });
                }
            }
        }

        if (blobs.length > 10) {
            return [];
        }
        return blobs;
    }

    function globalPipCandidates(gray, lightMask) {
        const roi = roiBounds();
        const mask = new Uint8Array(gray.length);
        const visited = new Uint8Array(gray.length);
        for (let y = roi.top; y < roi.bottom; y++) {
            for (let x = roi.left; x < roi.right; x++) {
                const index = y * width + x;
                mask[index] = gray[index] <= 78 ? 1 : 0;
            }
        }

        const queue = new Int32Array(gray.length);
        const blobs = [];
        const minArea = 2;
        const maxArea = Math.max(100, Math.round(Math.min(width, height) * 0.24));
        for (let y = roi.top; y < roi.bottom; y++) {
            for (let x = roi.left; x < roi.right; x++) {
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
                        cx > roi.left ? current - 1 : -1,
                        cx < roi.right - 1 ? current + 1 : -1,
                        cy > roi.top ? current - width : -1,
                        cy < roi.bottom - 1 ? current + width : -1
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
                const fill = area / (bw * bh);
                if (area >= minArea && area <= maxArea
                    && bw >= 3 && bh >= 3 && bw <= 24 && bh <= 24
                    && aspect > 0.45 && aspect < 2.2
                    && fill > 0.28) {
                    blobs.push({ x: (minX + maxX) / 2, y: (minY + maxY) / 2, area });
                }
            }
        }

        const maxPipSpacing = clamp(Math.min(width, height) * 0.055, 13, 30);
        const maxGroupSpan = maxPipSpacing * 1.08;
        const used = new Uint8Array(blobs.length);
        const candidates = [];
        for (let seed = 0; seed < blobs.length; seed++) {
            if (used[seed]) {
                continue;
            }

            const group = [seed];
            used[seed] = 1;
            let changed = true;
            while (changed && group.length < 6) {
                changed = false;
                let best = -1;
                let bestDistance = Infinity;
                for (let candidate = 0; candidate < blobs.length; candidate++) {
                    if (used[candidate]) {
                        continue;
                    }
                    const prospective = group.concat(candidate).map(index => blobs[index]);
                    const span = Math.max(
                        Math.max(...prospective.map(point => point.x)) - Math.min(...prospective.map(point => point.x)),
                        Math.max(...prospective.map(point => point.y)) - Math.min(...prospective.map(point => point.y))
                    );
                    if (span > maxGroupSpan) {
                        continue;
                    }
                    const nearest = Math.min(...group.map(index => distance(blobs[index], blobs[candidate])));
                    if (nearest <= maxPipSpacing && nearest < bestDistance) {
                        best = candidate;
                        bestDistance = nearest;
                    }
                }
                if (best >= 0) {
                    used[best] = 1;
                    group.push(best);
                    changed = true;
                }
            }

            const points = group.map(index => blobs[index]);
            const minX = Math.min(...points.map(point => point.x));
            const maxX = Math.max(...points.map(point => point.x));
            const minY = Math.min(...points.map(point => point.y));
            const maxY = Math.max(...points.map(point => point.y));
            const span = Math.max(maxX - minX, maxY - minY);
            if (span > maxGroupSpan) {
                continue;
            }

            const padding = Math.max(9, maxPipSpacing * 0.48);
            const ySpan = maxY - minY;
            const topFacePoints = points.filter(point =>
                point.y <= minY + Math.max(18, ySpan * 0.66)
            );
            const value = topFacePoints.length >= 1 && topFacePoints.length <= 6
                ? topFacePoints.length
                : points.length;
            const x = Math.max(roi.left, Math.floor(minX - padding));
            const y = Math.max(roi.top, Math.floor(minY - padding));
            const w = Math.min(roi.right - x, Math.ceil(maxX - minX + padding * 2));
            const h = Math.min(roi.bottom - y, Math.ceil(maxY - minY + padding * 2));
            let whitePixels = 0;
            for (let py = y; py < y + h; py++) {
                for (let px = x; px < x + w; px++) {
                    whitePixels += lightMask[py * width + px];
                }
            }
            const whiteFraction = whitePixels / Math.max(1, w * h);
            if (whiteFraction < 0.18) {
                continue;
            }
            candidates.push({
                x,
                y,
                w,
                h,
                cx: x + (w / 2),
                cy: y + (h / 2),
                area: Math.max(1, w * h),
                fill: 0.72,
                aspect: w / h,
                light: true,
                value,
                confidence: value <= 6 ? Math.min(0.88, 0.68 + whiteFraction * 0.32) : 0,
                threshold: 55,
                pipBased: true
            });
        }
        return candidates;
    }

    function overlapRatio(first, second) {
        const left = Math.max(first.x, second.x);
        const top = Math.max(first.y, second.y);
        const right = Math.min(first.x + first.w, second.x + second.w);
        const bottom = Math.min(first.y + first.h, second.y + second.h);
        if (right <= left || bottom <= top) {
            return 0;
        }
        const overlap = (right - left) * (bottom - top);
        return overlap / Math.min(first.w * first.h, second.w * second.h);
    }

    function suppressDuplicateComponents(candidates) {
        const selected = [];
        for (const candidate of candidates
            .slice()
            .sort((a, b) => Number(Boolean(b.pipBased)) - Number(Boolean(a.pipBased)) || b.area - a.area)) {
            const overlapIndex = selected.findIndex(existing => overlapRatio(existing, candidate) > 0.16);
            if (overlapIndex >= 0) {
                continue;
            }
            selected.push(candidate);
        }
        return selected;
    }

    function chooseDice(candidates) {
        if (candidates.length < 5) {
            return [];
        }

        const ordered = candidates
            .slice()
            .sort((a, b) => a.area - b.area);
        let best = [];
        let bestScore = -Infinity;
        for (let start = 0; start <= ordered.length - 5; start++) {
            for (let end = start + 4; end < ordered.length; end++) {
                const candidatesInRange = ordered.slice(start, end + 1);
                if (candidatesInRange.length > 8) {
                    continue;
                }

                const groups = [
                    candidatesInRange
                        .slice()
                        .sort((a, b) => b.confidence - a.confidence)
                        .slice(0, 5),
                    candidatesInRange
                        .slice()
                        .sort((a, b) => Number(Boolean(b.pipBased)) - Number(Boolean(a.pipBased)) || b.confidence - a.confidence)
                        .slice(0, 5)
                ];
                for (const group of groups) {
                    if (group.length !== 5) {
                        continue;
                    }

                    const areas = group.map(item => item.area).sort((a, b) => a - b);
                    const median = areas[2];
                    if (areas[4] / Math.max(1, areas[0]) > 4.8) {
                        continue;
                    }

                    const sizeConsistency = 1 - (
                        group.reduce((sum, item) => sum + Math.abs(item.area - median) / median, 0) / group.length
                    );
                    const shapeConfidence = group.reduce((sum, item) => sum + (item.confidence || 0), 0) / group.length;
                    const spread = group.reduce((sum, item, index) =>
                        sum + group.slice(index + 1).reduce((inner, other) =>
                            inner + Math.min(1, distance(item, other) / Math.max(width, height)), 0), 0);
                    const score = (sizeConsistency * 1.8) + shapeConfidence + (spread * 0.2);
                    if (score > bestScore) {
                        bestScore = score;
                        best = group;
                    }
                }
            }
        }

        return best;
    }

    function findDice(gray, imageData) {
        const threshold = clamp(Math.max(otsu(gray), 150), 90, 210);
        const margin = 12;
        const lightMask = neutralLightMask(imageData, gray);
        const shapeCandidates = componentsForMask(lightMask, gray, true, margin)
            .map(die => {
            const blobs = pipBlobs(gray, die);
            const shapeConfidence = clamp(1 - Math.abs(die.aspect - 1) * 0.58, 0, 1) * 0.45
                + clamp((die.fill - 0.3) / 0.6, 0, 1) * 0.25;
            const pipConfidence = blobs.length >= 1 && blobs.length <= 6 ? 0.3 : 0;
            return {
                ...die,
                value: blobs.length >= 1 && blobs.length <= 6 ? blobs.length : 0,
                confidence: clamp(shapeConfidence + pipConfidence, 0, 1)
            };
        });
        const roi = roiBounds();
        const frameArea = (roi.right - roi.left) * (roi.bottom - roi.top);
        const pipCandidates = globalPipCandidates(gray, lightMask).filter(candidate =>
            candidate.area >= Math.max(300, frameArea * 0.0015)
            && candidate.area <= frameArea * 0.04);
        const readableBodies = suppressDuplicateComponents(shapeCandidates)
            .filter(die => die.value >= 1 && die.value <= 6);
        const raw = readableBodies.length >= 5
            ? readableBodies
            : suppressDuplicateComponents(pipCandidates);
        lastCandidates = raw;
        const readable = lastCandidates.filter(die => die.value >= 1 && die.value <= 6);
        const selected = chooseDice(readable);
        if (selected.length !== 5) {
            return { dice: [], totalCandidates: raw.length, threshold };
        }

        return {
            dice: selected,
            totalCandidates: raw.length,
            threshold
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

        return candidateMotion(first, second) <= 0.34;
    }

    function candidateMotion(first, second) {
        if (!first || !second || first.dice.length !== second.dice.length) {
            return 0;
        }

        const firstCenter = {
            x: first.dice.reduce((sum, die) => sum + die.cx, 0) / first.dice.length,
            y: first.dice.reduce((sum, die) => sum + die.cy, 0) / first.dice.length
        };
        const secondCenter = {
            x: second.dice.reduce((sum, die) => sum + die.cx, 0) / second.dice.length,
            y: second.dice.reduce((sum, die) => sum + die.cy, 0) / second.dice.length
        };
        let denominator = 0;
        let transformA = 0;
        let transformB = 0;
        for (let i = 0; i < first.dice.length; i++) {
            const px = first.dice[i].cx - firstCenter.x;
            const py = first.dice[i].cy - firstCenter.y;
            const qx = second.dice[i].cx - secondCenter.x;
            const qy = second.dice[i].cy - secondCenter.y;
            denominator += (px * px) + (py * py);
            transformA += (px * qx) + (py * qy);
            transformB += (px * qy) - (py * qx);
        }
        if (denominator === 0) {
            return 0;
        }
        transformA /= denominator;
        transformB /= denominator;
        let maximum = 0;
        for (let i = 0; i < second.dice.length; i++) {
            const px = first.dice[i].cx - firstCenter.x;
            const py = first.dice[i].cy - firstCenter.y;
            const predicted = {
                x: secondCenter.x + (transformA * px) - (transformB * py),
                y: secondCenter.y + (transformB * px) + (transformA * py)
            };
            const scale = Math.max(
                first.dice[i].w,
                first.dice[i].h,
                second.dice[i].w,
                second.dice[i].h,
                18
            );
            maximum = Math.max(
                maximum,
                Math.hypot(
                    second.dice[i].cx - predicted.x,
                    second.dice[i].cy - predicted.y
                ) / scale
            );
        }
        return maximum;
    }

    function hasNewOutcome(candidate) {
        if (!committedBoxes.length || !candidate.values.length) {
            return true;
        }

        if (candidate.values.some((value, index) => value !== engineValues[index])) {
            return true;
        }

        return candidateMotion({ dice: committedBoxes }, candidate) > 0.46;
    }

    function drawOverlay(dice) {
        const roi = roiBounds();
        context.strokeStyle = "rgba(255, 255, 255, 0.5)";
        context.lineWidth = 2;
        context.setLineDash([8, 8]);
        context.strokeRect(roi.left, roi.top, roi.right - roi.left, roi.bottom - roi.top);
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

    function updateFrameDimensions() {
        if (!video || !canvas || !video.videoWidth || !video.videoHeight) {
            return false;
        }

        const scale = Math.min(1, maxProcessingDimension / Math.max(video.videoWidth, video.videoHeight));
        width = Math.max(160, Math.round(video.videoWidth * scale));
        height = Math.max(120, Math.round(video.videoHeight * scale));
        if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
            previousGray = null;
            stableCandidate = null;
            observedCandidate = null;
            motionObserved = false;
            lastMotionScore = 0;
            stableFrames = 0;
        }
        return true;
    }

    function drawVideoFrame() {
        updateFrameDimensions();
        const cropZoom = hardwareZoom ? 1 : digitalZoom;
        const sourceWidth = video.videoWidth / cropZoom;
        const sourceHeight = video.videoHeight / cropZoom;
        const sourceX = (video.videoWidth - sourceWidth) / 2;
        const sourceY = (video.videoHeight - sourceHeight) / 2;
        context.drawImage(
            video,
            sourceX,
            sourceY,
            sourceWidth,
            sourceHeight,
            0,
            0,
            width,
            height
        );
    }

    async function process() {
        if (processing || paused || !video || video.readyState < 2) {
            return;
        }
        processing = true;
        try {
            drawVideoFrame();
            const image = context.getImageData(0, 0, width, height);
            const gray = new Uint8ClampedArray(width * height);
            for (let pixel = 0, i = 0; pixel < gray.length; pixel++, i += 4) {
                gray[pixel] = Math.round(
                    image.data[i] * 0.299 +
                    image.data[i + 1] * 0.587 +
                    image.data[i + 2] * 0.114
                );
            }

            previousGray = gray;

            const found = findDice(gray, image.data);
            lastCandidateCount = found.totalCandidates;
            lastDiceCount = found.dice.length;
            lastThreshold = found.threshold;
            drawOverlay(found.dice);
            if (found.dice.length !== 5) {
                if (observedCandidate) {
                    motionObserved = true;
                    lastMotionScore = 1;
                }
                stableFrames = 0;
                stableCandidate = null;
                if (!pending) {
                    const missing = found.dice.length === 0
                        ? "I cannot isolate five dice. Improve lighting, contrast, or camera height."
                        : `${found.dice.length} dice visible. Keep all five flat and fully visible.`;
                    await publish("incomplete", missing);
                }
                return;
            }

            const candidate = candidateFromDice(found.dice);
            lastMotionScore = candidateMotion(observedCandidate, candidate);
            if (lastMotionScore > 0.32) {
                motionObserved = true;
                requireMotion = false;
                if (!pending) {
                    await publish("moving", "Dice are moving. Waiting for the table to settle.");
                }
                stableFrames = 0;
                stableCandidate = null;
                observedCandidate = candidate;
                return;
            }
            if (rollCount > 0
                && candidate.values.some((value, index) => value !== engineValues[index])) {
                motionObserved = true;
                requireMotion = false;
            }
            observedCandidate = candidate;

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
                requireMotion = rollCount > 0;
                motionObserved = false;
                stableFrames = 0;
                await publish("ready", "Camera position updated. The next roll will be tracked automatically.", candidate, true);
                return;
            }

            if (requireMotion && !motionObserved) {
                await publish("ready", "Waiting for movement. Roll the dice you want to reroll.", candidate);
                return;
            }

            if (!motionObserved && !hasNewOutcome(candidate)) {
                await publish("ready", "Waiting for movement. Roll the dice you want to reroll.", candidate);
                return;
            }

            if (rollCount >= 3) {
                return;
            }

            pending = true;
            pendingCandidate = candidate;
            requireMotion = false;
            motionObserved = false;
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

    function stopLoop() {
        if (timer) {
            clearInterval(timer);
            timer = 0;
        }
    }

    function startLoop() {
        stopLoop();
        if (document.visibilityState === "visible" && stream && !paused) {
            timer = setInterval(process, processInterval);
        }
    }

    async function cameraConfiguration(message) {
        const track = stream && stream.getVideoTracks()[0];
        const capabilities = track && track.getCapabilities ? track.getCapabilities() : {};
        const settings = track && track.getSettings ? track.getSettings() : {};
        const devices = await navigator.mediaDevices.enumerateDevices();
        hardwareZoom = Boolean(capabilities.zoom);
        if (hardwareZoom) {
            minZoom = Number(capabilities.zoom.min ?? 1);
            maxZoom = Math.max(minZoom, Number(capabilities.zoom.max ?? minZoom));
            zoomStep = Number(capabilities.zoom.step || 0.1);
            digitalZoom = clamp(digitalZoom, minZoom, maxZoom);
        } else {
            minZoom = 1;
            maxZoom = 3;
            zoomStep = 0.1;
            digitalZoom = clamp(digitalZoom, minZoom, maxZoom);
        }

        selectedDeviceId = settings.deviceId || selectedDeviceId;
        const cameraDevices = devices
            .filter(device => device.kind === "videoinput")
            .map((device, index) => ({
                id: device.deviceId,
                label: device.label || `Camera ${index + 1}`
            }));
        updateFrameDimensions();
        return {
            message,
            devices: cameraDevices,
            selectedDeviceId,
            zoom: digitalZoom,
            minZoom,
            maxZoom,
            zoomStep,
            hardwareZoom,
            width: video ? video.videoWidth : width,
            height: video ? video.videoHeight : height,
            facingMode: settings.facingMode || "camera"
        };
    }

    function cameraConstraints() {
        const video = {
            facingMode: { ideal: "environment" },
            width: { ideal: 1280 },
            height: { ideal: 1920 }
        };
        if (selectedDeviceId) {
            video.deviceId = { exact: selectedDeviceId };
            delete video.facingMode;
        }
        return { audio: false, video };
    }

    async function acquireStream() {
        stream = await navigator.mediaDevices.getUserMedia(cameraConstraints());
        video.srcObject = stream;
        await video.play();
        for (const track of stream.getVideoTracks()) {
            track.addEventListener("ended", onTrackLost);
            track.addEventListener("mute", onTrackMuted);
            track.addEventListener("unmute", onTrackRestored);
        }
        await new Promise(resolve => {
            if (video.readyState >= 1 && video.videoWidth) {
                resolve();
            } else {
                video.addEventListener("loadedmetadata", resolve, { once: true });
            }
        });
        updateFrameDimensions();
    }

    function releaseStream() {
        if (stream) {
            for (const track of stream.getTracks()) {
                track.removeEventListener("ended", onTrackLost);
                track.removeEventListener("mute", onTrackMuted);
                track.removeEventListener("unmute", onTrackRestored);
                track.stop();
            }
        }
        if (video) {
            video.srcObject = null;
        }
        stream = null;
        previousGray = null;
    }

    async function recoverCamera(reason) {
        if (recovering || paused || document.visibilityState !== "visible" || !video || !canvas || !listener) {
            return;
        }

        recovering = true;
        try {
            const live = stream
                && video.readyState >= 2
                && stream.getVideoTracks().some(track => track.readyState === "live" && !track.muted);
            if (!live) {
                releaseStream();
                await acquireStream();
            } else {
                await video.play();
            }
            updateFrameDimensions();
            previousGray = null;
            stableCandidate = null;
            stableFrames = 0;
            startLoop();
            await publish("ready", `${reason}. Camera preview resumed.`, null, true);
        } catch (error) {
            await publish("error", "Camera access was interrupted. Tap Reframe camera or enable the camera again.", null, true);
        } finally {
            recovering = false;
        }
    }

    function onVisibilityChange() {
        if (document.visibilityState === "hidden") {
            stopLoop();
            return;
        }
        void recoverCamera("Returned to the game");
    }

    function onPageShow() {
        if (document.visibilityState === "visible") {
            void recoverCamera("Page restored");
        }
    }

    function onTrackLost() {
        stopLoop();
        void recoverCamera("Camera connection changed");
    }

    function onTrackMuted() {
        stopLoop();
        if (document.visibilityState === "visible") {
            void publish("moving", "Camera image paused by the device. Waiting for the preview to resume.", null, true);
        }
    }

    function onTrackRestored() {
        void recoverCamera("Camera preview restored");
    }

    function installLifecycle() {
        if (lifecycleInstalled) {
            return;
        }
        document.addEventListener("visibilitychange", onVisibilityChange);
        window.addEventListener("pageshow", onPageShow);
        window.addEventListener("focus", onPageShow);
        lifecycleInstalled = true;
    }

    function removeLifecycle() {
        if (!lifecycleInstalled) {
            return;
        }
        document.removeEventListener("visibilitychange", onVisibilityChange);
        window.removeEventListener("pageshow", onPageShow);
        window.removeEventListener("focus", onPageShow);
        lifecycleInstalled = false;
    }

    function stop() {
        stopLoop();
        removeLifecycle();
        releaseStream();
        if (video) {
            video.style.transform = "";
        }
        video = null;
        canvas = null;
        context = null;
        listener = null;
        pending = false;
    }

    async function setZoom(value) {
        const next = clamp(Number(value) || 1, minZoom, maxZoom);
        digitalZoom = next;
        const track = stream && stream.getVideoTracks()[0];
        if (hardwareZoom && track && track.applyConstraints) {
            await track.applyConstraints({ advanced: [{ zoom: next }] });
            video.style.transform = "";
        } else {
            video.style.transform = `scale(${next})`;
        }
        previousGray = null;
        stableCandidate = null;
        observedCandidate = null;
        motionObserved = false;
        lastMotionScore = 0;
        stableFrames = 0;
        requireMotion = rollCount > 0;
        return cameraConfiguration("Zoom updated. Keep the dice inside the detection guide.");
    }

    return {
        start: async function (
            videoElement,
            canvasElement,
            dotNetListener,
            currentRoll,
            values,
            deviceId,
            zoom
        ) {
            stop();
            video = videoElement;
            canvas = canvasElement;
            listener = dotNetListener;
            selectedDeviceId = deviceId || "";
            digitalZoom = Number(zoom) || 1;
            rollCount = currentRoll || 0;
            engineValues = Array.isArray(values) ? values.slice() : [0, 0, 0, 0, 0];
            committedBoxes = [];
            previousGray = null;
            stableCandidate = null;
            pendingCandidate = null;
            observedCandidate = null;
            motionObserved = false;
            lastMotionScore = 0;
            pending = false;
            paused = false;
            stableFrames = 0;
            requireMotion = rollCount > 0;
            reframePending = false;
            context = canvas.getContext("2d", { willReadFrequently: true });
            if (!context) {
                throw new Error("This browser cannot provide a camera analysis canvas.");
            }
            if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
                throw new Error("Camera access is not available in this browser or context.");
            }

            await acquireStream();
            installLifecycle();
            const initialConfiguration = await cameraConfiguration("");
            await setZoom(initialConfiguration.zoom);
            startLoop();
            return cameraConfiguration(
                "Keep the five dice inside the dashed lower guide, then roll and let the table settle."
            );
        },
        stop,
        reframe: function () {
            previousGray = null;
            stableCandidate = null;
            stableFrames = 0;
            pending = false;
            reframePending = rollCount > 0;
            paused = false;
            requireMotion = rollCount > 0;
            motionObserved = false;
            observedCandidate = null;
            startLoop();
            void recoverCamera("Camera reframed");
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
            motionObserved = false;
            observedCandidate = null;
            lastPublished = "";
        },
        setPaused: function (value) {
            paused = Boolean(value);
            if (paused) {
                stopLoop();
            } else {
                previousGray = null;
                stableFrames = 0;
                startLoop();
                void recoverCamera("Detection resumed");
            }
        },
        setZoom,
        diagnostics: function () {
            return {
                width,
                height,
                sourceWidth: video ? video.videoWidth : 0,
                sourceHeight: video ? video.videoHeight : 0,
                selectedDeviceId,
                zoom: digitalZoom,
                hardwareZoom,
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
                stableFrames,
                motionObserved,
                lastMotionScore,
                lastCandidateCount,
                lastDiceCount,
                lastThreshold,
                lastCandidates: lastCandidates.map(die => ({
                    x: Math.round(die.x),
                    y: Math.round(die.y),
                    w: Math.round(die.w),
                    h: Math.round(die.h),
                    area: Math.round(die.area),
                    value: die.value,
                    confidence: Math.round(die.confidence * 100),
                    pipBased: Boolean(die.pipBased)
                }))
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
            requireMotion = nextRoll > 0;
            motionObserved = false;
            observedCandidate = null;
            previousGray = null;
            if (rollCount === 0) {
                committedBoxes = [];
            }
        }
    };
})();
