(function () {
    "use strict";

    const number = "[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)";
    const weighted = new RegExp("^\\((.*):\\s*(" + number + ")\\s*\\)$", "s");
    const lora = new RegExp("^<(lora):([^:>]+):(" + number + ")(:[^>]*)?>$", "i");
    const fields = ["txt2img_prompt", "txt2img_neg_prompt", "img2img_prompt", "img2img_neg_prompt"];
    const states = new Map();
    let remote = null;
    let loading = false;
    let spellingData = null;
    let spellingLoading = false;
    let spellingAttempted = false;
    let spellingError = "";
    let spellingWhitelist = [];
    let spellingRevision = 0;
    let whitelistError = "";
    let whitelistChanges = Promise.resolve();
    let whitelistGeneration = 0;

    function parse(text, splitBreak = false) {
        const parts = [];
        let current = "";
        let start = 0;
        const stack = [];
        const pairs = { ")": "(", "]": "[", "}": "{", ">": "<" };
        let escaped = false;
        function flush() {
            const value = current.trim();
            if (value) {
                const offset = current.length - current.trimStart().length;
                parts.push({ text: value, start: start + offset, end: start + offset + value.length });
            }
            current = "";
        }
        for (let i = 0; i < text.length; i++) {
            const char = text[i];
            if (!current) start = i;
            if (escaped) {
                current += char;
                escaped = false;
                continue;
            }
            if (char === "\\") {
                current += char;
                escaped = true;
                continue;
            }
            if (splitBreak && !stack.length && text.slice(i, i + 5).toUpperCase() === "BREAK" &&
                (i === 0 || !/\w/.test(text[i - 1])) &&
                (i + 5 === text.length || !/\w/.test(text[i + 5]))) {
                flush();
                parts.push({ text: "BREAK", start: i, end: i + 5 });
                i += 4;
                continue;
            }
            if ("([{<".includes(char)) stack.push(char);
            else if (pairs[char] && stack[stack.length - 1] === pairs[char]) stack.pop();
            if (char === "," && !stack.length) flush();
            else current += char;
        }
        flush();
        return parts;
    }

    function tokenize(text) {
        return parse(text).map(part => part.text);
    }

    function breakSuggestion(text) {
        if (tokenize(text).length !== 1) return null;
        const parts = parse(text, true);
        return parts.length > 1 && parts.some(part => part.text === "BREAK")
            ? parts.map(part => part.text).join(", ") : null;
    }

    function normalizeSpelling(text) {
        return text.toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ").trim();
    }

    function spellingTag(text) {
        const weight = text.match(weighted);
        if (weight) text = weight[1];
        else if (/^\([^()]*\)$|^\[[^[\]]*\]$/.test(text)) text = text.slice(1, -1);
        return normalizeSpelling(text);
    }

    function acceptedSpellingTag(text, whitelist, acceptedTags = []) {
        const tag = spellingTag(text);
        return whitelist.includes(tag) || acceptedTags.includes(tag);
    }

    function spellingPlain(text, acceptedTags = [], acceptedPhrases = []) {
        let plain = text.replace(/<[^>]*(?:>|$)|__.*?__/gs, match => " ".repeat(match.length));
        const accepted = new Set(acceptedTags.map(normalizeSpelling));
        for (const part of parse(plain)) {
            if (accepted.has(spellingTag(part.text))) {
                plain = plain.slice(0, part.start) + " ".repeat(part.end - part.start) + plain.slice(part.end);
            }
        }
        const source = plain;
        for (const phrase of acceptedPhrases) {
            const pattern = normalizeSpelling(phrase).split(" ")
                .map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s_]+");
            const expression = new RegExp(`(?<![\\p{L}\\p{N}'-])${pattern}(?![\\p{L}\\p{N}'-])`, "giu");
            for (const match of source.matchAll(expression)) {
                if (source[match.index - 1] === "\\") continue;
                plain = plain.slice(0, match.index) + " ".repeat(match[0].length) + plain.slice(match.index + match[0].length);
            }
        }
        return plain;
    }

    function spellingInput(text, additionalTags = []) {
        const plain = spellingPlain(text);
        const tags = [...new Set(parse(plain).map(part => spellingTag(part.text))
            .filter(tag => tag.length <= 200))];
        const extra = [...new Set(additionalTags)].filter(tag => !tags.includes(tag));
        tags.push(...extra.slice(0, Math.max(0, 1024 - tags.length)));
        return {
            words: [...new Set(Array.from(plain.matchAll(/[A-Za-z]+(?:'[A-Za-z]+)?/g))
                .filter(match => plain[match.index - 1] !== "\\").map(match => match[0].toLowerCase()))],
            tags,
        };
    }

    function spellingCandidates(text, corrections, acceptedTags = [], acceptedPhrases = []) {
        const plain = spellingPlain(text, acceptedTags, acceptedPhrases);
        const matches = [];
        for (const match of plain.matchAll(/[A-Za-z]+(?:'[A-Za-z]+)?/g)) {
            const word = match[0].toLowerCase();
            if (Object.hasOwn(corrections, word) && plain[match.index - 1] !== "\\") {
                matches.push({ word: match[0], start: match.index, end: match.index + match[0].length, corrections: corrections[word] });
            }
        }
        return matches;
    }

    function correctSpelling(text, word, correction, acceptedTags = [], acceptedPhrases = []) {
        const matches = spellingCandidates(text, { [word.toLowerCase()]: [correction] }, acceptedTags, acceptedPhrases);
        for (const match of matches.reverse()) {
            let replacement = correction;
            if (match.word === match.word.toUpperCase()) replacement = correction.toUpperCase();
            else if (match.word[0] === match.word[0].toUpperCase()) replacement = correction[0].toUpperCase() + correction.slice(1);
            text = text.slice(0, match.start) + replacement + text.slice(match.end);
        }
        return text;
    }

    function separators(text, parts) {
        const result = [];
        let end = 0;
        parts.forEach(part => {
            result.push(text.slice(end, part.start));
            end = part.end;
        });
        result.push(text.slice(end));
        return result;
    }

    function adjusted(text, delta) {
        const network = text.match(lora);
        if (network) {
            const value = Math.round((Number(network[3]) + delta) * 1e9) / 1e9;
            return `<${network[1]}:${network[2]}:${value}${network[4] || ""}>`;
        }
        const match = text.match(weighted);
        let inner = text;
        let value = 1;
        if (match) {
            inner = match[1];
            value = Number(match[2]);
        } else if (/^\([^()]*\)$/.test(text)) {
            inner = text.slice(1, -1);
            value = 1.1;
        } else if (/^\[[^[\]]*\]$/.test(text)) {
            inner = text.slice(1, -1);
            value = 1 / 1.1;
        }
        value = Math.round((value + delta) * 1e9) / 1e9;
        return value === 1 ? inner : `(${inner}:${value})`;
    }

    function serialize(items) {
        return items.filter(item => !item.ghost).map(item => item.text).join(", ");
    }

    function loraSuggestions(name, names) {
        const normalize = value => value.toLocaleLowerCase().replace(/[\s_-]+/g, "");
        const target = normalize(name);
        if (!target) return [];
        return [...new Set(names)].map(candidate => {
            const value = normalize(candidate);
            if (!value) return null;
            if (Math.min(target.length, value.length) / Math.max(target.length, value.length) < 0.5) return null;
            let previous = Array.from({ length: value.length + 1 }, (_, index) => index);
            for (let i = 1; i <= target.length; i++) {
                const current = [i];
                for (let j = 1; j <= value.length; j++) {
                    current[j] = Math.min(current[j - 1] + 1, previous[j] + 1,
                        previous[j - 1] + (target[i - 1] === value[j - 1] ? 0 : 1));
                }
                previous = current;
            }
            const score = 1 - previous[value.length] / Math.max(target.length, value.length);
            return { candidate, score };
        }).filter(result => result && result.score >= 0.5)
            .sort((a, b) => b.score - a.score || a.candidate.localeCompare(b.candidate))
            .slice(0, 5).map(result => result.candidate);
    }

    function loraCompletion(text, cursor, names, usage = {}) {
        const match = text.slice(0, cursor).match(/<(?:(?:lora):)?([^<>:\n,]*)$/i);
        if (!match) return null;
        const start = cursor - match[0].length;
        const escapes = text.slice(0, start).match(/\\+$/);
        if (escapes && escapes[0].length % 2) return null;
        const prefix = match[1].toLowerCase();
        const completed = text.slice(start).match(/^<(?:lora:)?[^<>:\n,]*(:[^<>\n,]*)?>/i);
        const end = completed ? start + completed[0].length :
            cursor + (text.slice(cursor).match(/^[^<>,\n]*/) || [""])[0].length;
        const parameters = completed && completed[1] ? completed[1] : ":1";
        const matches = [...new Set(names)].filter(name => name.toLowerCase().includes(prefix))
            .sort((a, b) => {
                const prefixOrder = Number(b.toLowerCase().startsWith(prefix)) - Number(a.toLowerCase().startsWith(prefix));
                return prefixOrder || (usage[`<lora:${b.toLowerCase()}>`] || 0) - (usage[`<lora:${a.toLowerCase()}>`] || 0) ||
                    a.localeCompare(b);
            });
        return { start, end, parameters, matches };
    }

    // Keep ghosts near their surviving neighbours when the textarea is edited externally.
    function reconcile(items, texts) {
        const old = items.filter(item => !item.ghost);
        const rows = Array.from({ length: old.length + 1 }, () => new Uint32Array(texts.length + 1));
        for (let i = old.length - 1; i >= 0; i--) {
            for (let j = texts.length - 1; j >= 0; j--) {
                rows[i][j] = old[i].text === texts[j]
                    ? rows[i + 1][j + 1] + 1
                    : Math.max(rows[i + 1][j], rows[i][j + 1]);
            }
        }
        const anchors = new Map();
        let i = 0, j = 0;
        while (i < old.length && j < texts.length) {
            if (old[i].text === texts[j]) {
                anchors.set(i++, j++);
            } else if (rows[i + 1][j] >= rows[i][j + 1]) i++;
            else j++;
        }
        const buckets = Array.from({ length: texts.length + 1 }, () => []);
        let seen = 0;
        for (const item of items) {
            if (!item.ghost) {
                seen++;
                continue;
            }
            let position = null;
            for (let next = seen; next < old.length; next++) {
                if (anchors.has(next)) { position = anchors.get(next); break; }
            }
            if (position === null) {
                for (let prev = seen - 1; prev >= 0; prev--) {
                    if (anchors.has(prev)) { position = anchors.get(prev) + 1; break; }
                }
            }
            buckets[position === null ? Math.min(seen, texts.length) : position].push(item);
        }
        const result = [];
        texts.forEach((text, index) => result.push(...buckets[index], { text, ghost: false }));
        result.push(...buckets[texts.length]);
        return result;
    }

    if (typeof module !== "undefined" && module.exports) {
        module.exports = { tokenize, parse, separators, adjusted, serialize, reconcile, loraSuggestions, loraCompletion, breakSuggestion,
            spellingCandidates, correctSpelling, spellingInput, acceptedSpellingTag };
        return;
    }

    function option(name, fallback) {
        return typeof opts !== "undefined" && name in opts ? opts[name] : fallback;
    }

    function root() {
        return typeof gradioApp === "function" ? gradioApp() : document;
    }

    async function loadData() {
        if (loading) return;
        loading = true;
        try {
            const response = await fetch("neo-prompt-tools/data");
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            remote = await response.json();
            states.forEach(state => {
                state.status.textContent = "";
                render(state);
            });
        } catch (error) {
            console.error("Neo Prompt Tools: unable to load LoRA and popularity data", error);
            states.forEach(state => {
                state.status.textContent = "Could not load LoRA and popularity data; see browser console.";
            });
        } finally {
            loading = false;
        }
    }

    async function spellingRequest(path, options) {
        const response = await fetch("neo-prompt-tools/spelling" + path, options);
        const data = await response.json();
        if (!response.ok) throw new Error(typeof data.detail === "string" ? data.detail : `HTTP ${response.status}: invalid spelling request`);
        return data;
    }

    async function loadWhitelist() {
        const generation = whitelistGeneration;
        try {
            const data = await spellingRequest("/whitelist");
            if (generation !== whitelistGeneration) return;
            spellingWhitelist = data.entries;
            whitelistError = "";
            spellingRevision++;
        } catch (error) {
            if (generation !== whitelistGeneration) return;
            whitelistError = error.message;
            console.error("Neo Prompt Tools: could not load the spelling whitelist", error);
        }
        states.forEach(state => { updateWhitelist(state); updateSpelling(state); });
    }

    function saveWhitelist(entry, remove = false) {
        whitelistChanges = whitelistChanges.then(async () => {
            whitelistGeneration++;
            try {
                const data = await spellingRequest("/whitelist", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ entry, remove }),
                });
                spellingWhitelist = data.entries;
                whitelistGeneration++;
                whitelistError = "";
                spellingRevision++;
            } catch (error) {
                whitelistError = error.message;
                console.error("Neo Prompt Tools: could not save the spelling whitelist", error);
            }
            states.forEach(state => { updateWhitelist(state); updateSpelling(state); });
        });
        return whitelistChanges;
    }

    function updateWhitelist(state) {
        state.whitelistSummary.textContent = `Whitelist (${spellingWhitelist.length})`;
        state.whitelistStatus.textContent = whitelistError;
        state.whitelistList.replaceChildren();
        spellingWhitelist.forEach(entry => state.whitelistList.append(button(`× ${entry}`,
            `Remove ${entry} from spelling whitelist`, () => saveWhitelist(entry, true))));
        if (!spellingWhitelist.length) state.whitelistList.textContent = "No whitelisted words or tags.";
    }

    async function loadSpelling() {
        if (spellingLoading) return;
        spellingLoading = true;
        spellingAttempted = true;
        spellingError = "";
        states.forEach(updateSpelling);
        try {
            const [data] = await Promise.all([spellingRequest(""), loadWhitelist()]);
            spellingData = data;
            spellingRevision++;
        } catch (error) {
            spellingData = null;
            spellingError = error.message;
            console.error("Neo Prompt Tools: could not load spelling suggestions", error);
        } finally {
            spellingLoading = false;
            states.forEach(updateSpelling);
        }
    }

    function updateSpelling(state) {
        const allowed = option("prompt_tools_spelling", true);
        const enabled = allowed && state.spellingEnabled !== false;
        state.spellingToggle.disabled = !allowed;
        state.spellingToggle.checked = enabled;
        state.spellingContent.hidden = !enabled;
        if (!enabled || spellingLoading || !spellingData) {
            clearTimeout(state.spellingTimer);
            if (state.spellingRequest) state.spellingRequest.abort();
            state.spellingKey = null;
            state.spellingResult = null;
            markSpelling(state);
            if (!enabled) return;
        }
        if (!spellingAttempted) {
            loadSpelling();
            return;
        }
        if (spellingLoading || !spellingData) {
            state.spellingContent.textContent = spellingLoading ? "Loading installed spelling dictionary..." : spellingError;
            return;
        }
        const ghostTags = state.items.filter(item => item.ghost)
            .flatMap(item => spellingInput(item.text).tags);
        const key = JSON.stringify([state.input.value, ghostTags, spellingRevision]);
        if (state.spellingKey === key) {
            markSpelling(state);
            return;
        }
        state.spellingKey = key;
        state.spellingResult = null;
        clearTimeout(state.spellingTimer);
        if (state.spellingRequest) state.spellingRequest.abort();
        markSpelling(state);
        state.spellingContent.textContent = "Checking spelling...";
        const text = state.input.value;
        state.spellingTimer = setTimeout(async () => {
            const controller = new AbortController();
            state.spellingRequest = controller;
            try {
                const result = await spellingRequest("/check", {
                    method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(spellingInput(text, ghostTags)), signal: controller.signal,
                });
                if (state.spellingKey !== key) return;
                state.spellingResult = result;
                showSpellingResults(state, text);
                markSpelling(state);
            } catch (error) {
                if (error.name === "AbortError" || state.spellingKey !== key) return;
                state.spellingContent.textContent = error.message;
                console.error("Neo Prompt Tools: spelling check failed", error);
            }
        }, 350);
    }

    function markSpelling(state) {
        state.chips.querySelectorAll(".npt-chip").forEach(chip => {
            const result = state.spellingResult;
            const label = chip.querySelector(".npt-label");
            chip.classList.toggle("npt-spelling-warning", !!(result && label && !chip.classList.contains("npt-ghost") &&
                spellingCandidates(label.textContent, result.corrections, result.accepted_tags, result.accepted_phrases).length));
            const whitelistButton = chip.querySelector(".npt-whitelist-tag");
            if (whitelistButton && label) {
                whitelistButton.hidden = acceptedSpellingTag(label.textContent, spellingWhitelist, result?.accepted_tags);
            }
        });
    }

    function showSpellingResults(state, text) {
        const { corrections, accepted_tags: acceptedTags, accepted_phrases: acceptedPhrases = [] } = state.spellingResult;
        const matches = spellingCandidates(text, corrections, acceptedTags, acceptedPhrases);
        const words = [...new Set(matches.map(match => match.word.toLowerCase()))];
        state.spellingContent.replaceChildren();
        if (!words.length) {
            state.spellingContent.textContent = "No spelling suggestions. LoRA names and whitelisted tags are excluded.";
            return;
        }
        words.forEach(word => {
            const row = document.createElement("div");
            row.className = "npt-spelling-row";
            const label = document.createElement("span");
            label.textContent = `${word}:`;
            row.append(label);
            corrections[word].forEach(correction => {
                row.append(button(correction, `Correct ${word} to ${correction}`, () => {
                    state.input.value = correctSpelling(state.input.value, word, correction, acceptedTags, acceptedPhrases);
                    if (typeof updateInput === "function") updateInput(state.input);
                    else state.input.dispatchEvent(new Event("input", { bubbles: true }));
                    sync(state);
                }));
            });
            if (!corrections[word].length) {
                const note = document.createElement("span");
                note.textContent = "Not in vocabulary; no close match.";
                row.append(note);
            }
            row.append(button("Whitelist", `Whitelist word ${word}`, () => saveWhitelist(word)));
            state.spellingContent.append(row);
        });
    }

    function apply(state) {
        const active = state.items.filter(item => !item.ghost);
        const canonical = serialize(state.items);
        if (canonical === state.serialized) {
            state.active = active.slice();
            render(state);
            return;
        }
        const previous = state.active;
        const layout = state.separators.slice();
        if (active.length < previous.length) {
            const index = previous.findIndex(item => !active.includes(item));
            if (!active.length) layout.splice(0, layout.length, "", "");
            else {
                const removed = previous[index];
                const after = index < previous.length - 1;
                const separatorIndex = after ? index + 1 : index;
                removed.removedSeparator = { text: layout.splice(separatorIndex, 1)[0], after };
            }
        } else if (active.length > previous.length) {
            const index = active.findIndex(item => !previous.includes(item));
            if (!previous.length) layout.splice(0, layout.length, "", "");
            else {
                const neighbour = active[index === 0 ? 1 : index - 1];
                const saved = active[index].removedSeparator;
                const after = index === 0 || (index < active.length - 1 && saved && saved.after);
                const separatorIndex = after ? index + 1 : index;
                const separator = saved ? saved.text :
                    (active[index].text === "BREAK" || neighbour.text === "BREAK" ? ",\n" : ", ");
                layout.splice(separatorIndex, 0, separator);
            }
        }
        for (let index = 0; index < active.length - 1; index++) {
            if (!layout[index + 1].includes(",")) {
                layout[index + 1] = "," + (layout[index + 1] || " ");
            }
        }
        let text = layout[0];
        active.forEach((item, index) => { text += item.text + layout[index + 1]; });
        state.active = active.slice();
        state.separators = layout;
        state.serialized = canonical;
        state.last = text;
        state.input.value = text;
        if (typeof updateInput === "function") updateInput(state.input);
        else state.input.dispatchEvent(new Event("input", { bubbles: true }));
        render(state);
    }

    function button(label, title, action) {
        const element = document.createElement("button");
        element.type = "button";
        element.textContent = label;
        element.title = title;
        element.setAttribute("aria-label", title);
        element.addEventListener("click", event => {
            event.preventDefault();
            event.stopPropagation();
            action();
        });
        return element;
    }

    function clearDropMarker(state) {
        if (state.dropMarker) {
            state.dropMarker.classList.remove("npt-drop-before", "npt-drop-after");
            state.dropMarker = null;
        }
    }

    function render(state) {
        if (!state.panel.isConnected) return;
        if (Number.isInteger(state.drag)) {
            state.renderPending = true;
            return;
        }
        state.renderPending = false;
        clearDropMarker(state);
        state.chips.replaceChildren();
        const known = remote ? new Set(remote.loras) : null;
        state.items.forEach((item, index) => {
            const chip = document.createElement("div");
            chip.className = "npt-chip";
            if (item.ghost) chip.classList.add("npt-ghost");
            if (item.text === "BREAK") chip.classList.add("npt-break");
            const network = item.text.match(lora);
            const weight = item.text.match(weighted);
            if (network) chip.classList.add("npt-lora");
            else if (weight) chip.classList.add("npt-weighted");
            else if (item.text.startsWith("(") && item.text.endsWith(")")) chip.classList.add("npt-parenthesized");
            if (!state.negative && /:\s*-(?:\d|\.\d)/.test(item.text)) chip.classList.add("npt-negative");
            const missing = Array.from(item.text.matchAll(/<lora:([^:>]+):/gi))
                .filter(match => known && !known.has(match[1]));
            if (missing.length && option("prompt_tools_validate_loras", true)) {
                chip.classList.add("npt-missing");
                chip.title = `LoRA not found in Forge's current LoRA list: ${missing.map(match => match[1]).join(", ")}`;
            }
            chip.draggable = true;
            chip.addEventListener("dragstart", event => {
                state.drag = index;
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", item.text);
            });
            chip.addEventListener("dragend", () => {
                state.drag = null;
                clearDropMarker(state);
                if (state.renderPending) render(state);
            });
            function dropAfter(event) {
                const bounds = chip.getBoundingClientRect();
                return item.text === "BREAK"
                    ? event.clientY >= bounds.top + bounds.height / 2
                    : event.clientX >= bounds.left + bounds.width / 2;
            }
            chip.addEventListener("dragover", event => {
                if (!Number.isInteger(state.drag)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                clearDropMarker(state);
                state.dropMarker = chip;
                chip.classList.add(dropAfter(event) ? "npt-drop-after" : "npt-drop-before");
            });
            chip.addEventListener("dragleave", event => {
                if (!chip.contains(event.relatedTarget) && state.dropMarker === chip) clearDropMarker(state);
            });
            chip.addEventListener("drop", event => {
                if (!Number.isInteger(state.drag)) return;
                event.preventDefault();
                const from = state.drag;
                const boundary = index + (dropAfter(event) ? 1 : 0);
                const destination = boundary - (from < boundary ? 1 : 0);
                state.drag = null;
                clearDropMarker(state);
                if (destination === from) {
                    if (state.renderPending) render(state);
                    return;
                }
                const [moved] = state.items.splice(from, 1);
                state.items.splice(destination, 0, moved);
                apply(state);
            });
            const label = document.createElement("span");
            label.className = "npt-label";
            label.textContent = item.text;
            chip.append(label);
            const suggestedBreak = breakSuggestion(item.text);
            if (suggestedBreak) {
                chip.classList.add("npt-break-warning");
                const suggestion = button(`Use ${suggestedBreak}`, `Separate BREAK: ${suggestedBreak}`, () => {
                    if (item.ghost) {
                        state.items.splice(index, 1, ...tokenize(suggestedBreak).map(text => ({ text, ghost: true })));
                        apply(state);
                        return;
                    }
                    const activeIndex = state.items.filter(value => !value.ghost).indexOf(item);
                    const part = parse(state.input.value)[activeIndex];
                    if (!part || part.text !== item.text) {
                        sync(state);
                        return;
                    }
                    state.input.value = state.input.value.slice(0, part.start) + suggestedBreak + state.input.value.slice(part.end);
                    if (typeof updateInput === "function") updateInput(state.input);
                    else state.input.dispatchEvent(new Event("input", { bubbles: true }));
                    sync(state);
                });
                suggestion.className = "npt-break-suggestion";
                chip.append(suggestion);
            }
            if (/^break$/i.test(item.text) && item.text !== "BREAK") {
                chip.append(button("Use BREAK", `Change ${item.text} to BREAK`, () => {
                    item.text = "BREAK";
                    apply(state);
                }));
            }
            if (option("prompt_tools_validate_loras", true)) {
                missing.forEach(match => {
                    const menu = document.createElement("details");
                    menu.className = "npt-lora-fix";
                    const summary = document.createElement("summary");
                    summary.textContent = missing.length > 1 ? `Fix ${match[1]}` : "Fix";
                    summary.title = `Suggest replacements for ${match[1]}`;
                    const choices = document.createElement("div");
                    choices.className = "npt-lora-choices";
                    menu.append(summary, choices);
                    menu.addEventListener("toggle", () => {
                        if (!menu.open) return;
                        choices.replaceChildren();
                        const candidates = loraSuggestions(match[1], remote.loras);
                        if (!candidates.length) choices.textContent = "No close matches";
                        candidates.forEach(candidate => choices.append(button(candidate,
                            `Replace missing LoRA ${match[1]} with ${candidate}`, () => {
                                const start = match.index + match[0].length - match[1].length - 1;
                                item.text = item.text.slice(0, start) + candidate + item.text.slice(start + match[1].length);
                                apply(state);
                            })));
                    });
                    chip.append(menu);
                });
            }
            if (item.text !== "BREAK") {
                chip.append(
                    button("−", `Decrease ${item.text} weight`, () => { item.text = adjusted(item.text, -0.1); apply(state); }),
                    button("+", `Increase ${item.text} weight`, () => { item.text = adjusted(item.text, 0.1); apply(state); }),
                    button(item.ghost ? "↩" : "◌", `${item.ghost ? "Restore" : "Ghost"} ${item.text}`, () => {
                        item.ghost = !item.ghost;
                        apply(state);
                    })
                );
                if (!network && option("prompt_tools_spelling", true)) {
                    const tag = spellingTag(item.text);
                    const whitelistButton = button("✓", `Whitelist tag ${tag}`, () => saveWhitelist(tag));
                    whitelistButton.className = "npt-whitelist-tag";
                    chip.append(whitelistButton);
                }
            } else if (item.ghost) {
                chip.append(button("↩", "Restore BREAK", () => { item.ghost = false; apply(state); }));
            }
            chip.append(button("×", `Remove ${item.text}`, () => { state.items.splice(index, 1); apply(state); }));
            state.chips.append(chip);
        });
        if (!state.items.length) state.chips.textContent = "Prompt is empty";
        updateSuggestions(state);
    }

    function updateSuggestions(state) {
        updateSpelling(state);
        updateLoraCompletion(state);
        state.suggestions.replaceChildren();
        if (!remote || !option("prompt_tools_popular", false) ||
            state.input.getRootNode().activeElement !== state.input) return;
        const cursor = state.input.selectionStart;
        const before = state.input.value.slice(0, cursor);
        const start = Math.max(before.lastIndexOf(","), before.lastIndexOf("\n")) + 1;
        const fragment = before.slice(start).trim().toLowerCase();
        if (!fragment || !/^[\w '-]+$/.test(fragment)) return;
        const matches = Object.entries(remote.usage)
            .filter(([tag]) => tag.startsWith(fragment) && tag !== fragment)
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, 5);
        matches.forEach(([tag, count]) => {
            const suggestion = button(tag, `Insert ${tag} (used in ${count} generation requests)`, () => {
                const text = state.input.value;
                const nextComma = text.indexOf(",", cursor);
                const nextNewline = text.indexOf("\n", cursor);
                const tail = Math.min(nextComma < 0 ? text.length : nextComma, nextNewline < 0 ? text.length : nextNewline);
                state.input.value = text.slice(0, start) + (start ? " " : "") + tag + text.slice(tail);
                state.input.selectionStart = state.input.selectionEnd = start + (start ? 1 : 0) + tag.length;
                state.input.focus();
                if (typeof updateInput === "function") updateInput(state.input);
                else state.input.dispatchEvent(new Event("input", { bubbles: true }));
                sync(state);
            });
            suggestion.addEventListener("mousedown", event => event.preventDefault());
            state.suggestions.append(suggestion);
        });
    }

    function tagcompleteVisible(state) {
        return Array.from(state.input.parentElement.querySelectorAll(".autocompleteParent"))
            .some(element => element.getClientRects().length && getComputedStyle(element).visibility !== "hidden");
    }

    function positionLoraPopup(state) {
        const bounds = state.input.getBoundingClientRect();
        const width = document.documentElement.clientWidth;
        const height = document.documentElement.clientHeight;
        const visible = bounds.width > 0 && bounds.height > 0 &&
            bounds.bottom > 0 && bounds.top < height && bounds.right > 0 && bounds.left < width;
        state.completions.hidden = !visible;
        if (!visible) return;
        const below = height - bounds.bottom - 12;
        const above = bounds.top - 12;
        const upwards = below < 150 && above > below;
        const available = Math.max(0, upwards ? above : below);
        if (available < 40) {
            state.completions.hidden = true;
            return;
        }
        state.completions.style.width = `${Math.max(0, Math.min(Math.max(240, bounds.width), width - 16))}px`;
        state.completions.style.left = `${Math.max(8, Math.min(bounds.left, width - state.completions.offsetWidth - 8))}px`;
        state.completions.style.maxHeight = `${Math.min(240, available)}px`;
        const top = upwards ? bounds.top - state.completions.offsetHeight - 4 : bounds.bottom + 4;
        state.completions.style.top = `${Math.max(8, top)}px`;
    }

    function updateLoraCompletion(state) {
        const key = JSON.stringify([state.input.value, state.input.selectionStart, state.input.selectionEnd]);
        if (state.completionQuery !== key) {
            state.dismissedCompletion = null;
            state.completionQuery = key;
        }
        const focused = state.input.getRootNode().activeElement === state.input;
        const context = remote && focused && state.input.selectionStart === state.input.selectionEnd &&
            option("prompt_tools_lora_completion", true) && !tagcompleteVisible(state) &&
            state.dismissedCompletion !== key
            ? loraCompletion(state.input.value, state.input.selectionStart, remote.loras,
                option("prompt_tools_popular", false) ? remote.usage : {}) : null;
        if (!context || !context.matches.length) {
            state.completionKey = null;
            state.completions.replaceChildren();
            state.completions.hidden = true;
            state.completionButtons = [];
            return;
        }
        if (state.completionKey === key && state.completionData === remote) {
            positionLoraPopup(state);
            return;
        }
        state.completionKey = key;
        state.completionData = remote;
        state.completionIndex = -1;
        state.completions.replaceChildren();
        state.completionButtons = context.matches.map(name => {
            const choice = button(name, `Insert LoRA ${name}`, () => {
                const current = loraCompletion(state.input.value, state.input.selectionStart, remote.loras);
                if (!current || current.start !== context.start) return;
                const replacement = `<lora:${name}${current.parameters}>`;
                state.input.value = state.input.value.slice(0, current.start) + replacement + state.input.value.slice(current.end);
                state.input.selectionStart = state.input.selectionEnd = current.start + replacement.length;
                state.input.focus();
                if (typeof updateInput === "function") updateInput(state.input);
                else state.input.dispatchEvent(new Event("input", { bubbles: true }));
                sync(state);
            });
            choice.setAttribute("role", "option");
            choice.setAttribute("aria-selected", "false");
            choice.addEventListener("mousedown", event => event.preventDefault());
            state.completions.append(choice);
            return choice;
        });
        positionLoraPopup(state);
    }

    function navigateLoras(state, event) {
        if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
            !["ArrowDown", "ArrowUp", "Enter", "Escape"].includes(event.key)) return;
        updateLoraCompletion(state);
        const choices = state.completionButtons;
        if (!choices || !choices.length || state.completions.hidden) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.key === "Escape") {
            state.dismissedCompletion = state.completionKey;
            updateLoraCompletion(state);
        } else if (event.key === "Enter") {
            choices[Math.max(0, state.completionIndex)].click();
        } else {
            state.completionIndex = event.key === "ArrowDown"
                ? (state.completionIndex + 1) % choices.length
                : (state.completionIndex < 0 ? choices.length - 1 : (state.completionIndex - 1 + choices.length) % choices.length);
            choices.forEach((choice, index) => choice.setAttribute("aria-selected", String(index === state.completionIndex)));
            choices[state.completionIndex].scrollIntoView({ block: "nearest" });
        }
    }

    function sync(state) {
        if (state.input.value !== state.last) {
            state.drag = null;
            clearDropMarker(state);
            const parts = parse(state.input.value);
            state.items = reconcile(state.items, parts.map(part => part.text));
            state.active = state.items.filter(item => !item.ghost);
            state.separators = separators(state.input.value, parts);
            state.serialized = serialize(state.items);
            state.last = state.input.value;
            render(state);
        } else updateSuggestions(state);
    }

    function mount(id, input) {
        const host = input.closest("#" + id);
        if (!host) return;
        const state = states.get(id) || { items: [], last: null, negative: id.includes("neg_prompt"), collapsed: false };
        if (state.panel) state.panel.remove();
        if (state.completions) state.completions.remove();
        if (state.listeners) state.listeners.abort();
        clearTimeout(state.spellingTimer);
        if (state.spellingRequest) state.spellingRequest.abort();
        state.listeners = new AbortController();
        state.input = input;
        state.panel = document.createElement("section");
        state.panel.className = "npt-panel";
        const spelling = document.createElement("section");
        spelling.className = "npt-spelling";
        const spellingLabel = document.createElement("label");
        state.spellingToggle = document.createElement("input");
        state.spellingToggle.type = "checkbox";
        state.spellingToggle.addEventListener("change", () => {
            state.spellingEnabled = state.spellingToggle.checked;
            state.spellingKey = null;
            updateSpelling(state);
        });
        spellingLabel.append(state.spellingToggle, " Spelling suggestions");
        spelling.append(spellingLabel, button("Refresh", "Reload installed spelling dictionary", loadSpelling));
        state.spellingContent = document.createElement("div");
        state.spellingContent.className = "npt-spelling-content";
        state.spellingKey = null;
        spelling.append(state.spellingContent);
        const whitelist = document.createElement("details");
        whitelist.className = "npt-whitelist";
        state.whitelistSummary = document.createElement("summary");
        state.whitelistSummary.textContent = "Whitelist";
        const entry = document.createElement("input");
        entry.type = "text";
        entry.placeholder = "Word or tag";
        entry.setAttribute("aria-label", "Word or tag to whitelist");
        const addEntry = () => {
            if (!entry.value.trim()) {
                state.whitelistStatus.textContent = "Enter a word or tag.";
                return;
            }
            saveWhitelist(entry.value);
            entry.value = "";
        };
        entry.addEventListener("keydown", event => {
            if (event.key === "Enter") { event.preventDefault(); addEntry(); }
        });
        state.whitelistList = document.createElement("div");
        state.whitelistList.className = "npt-whitelist-list";
        state.whitelistStatus = document.createElement("div");
        state.whitelistStatus.className = "npt-whitelist-status";
        state.whitelistStatus.setAttribute("role", "alert");
        whitelist.append(state.whitelistSummary, entry, button("Add", "Add spelling whitelist entry", addEntry), state.whitelistList);
        spelling.append(state.whitelistStatus, whitelist);
        updateWhitelist(state);
        const heading = document.createElement("div");
        heading.className = "npt-heading";
        heading.textContent = state.negative ? "Negative prompt" : "Positive prompt";
        const tools = document.createElement("span");
        const body = document.createElement("div");
        body.className = "npt-editor-body";
        body.id = `npt-body-${id}`;
        const collapse = button("", "", () => {
            state.collapsed = !state.collapsed;
            updateCollapse();
        });
        collapse.setAttribute("aria-controls", body.id);
        function updateCollapse() {
            body.hidden = state.collapsed;
            collapse.textContent = state.collapsed ? "Show" : "Hide";
            const title = state.collapsed ? "Show prompt tools" : "Hide prompt tools";
            collapse.title = title;
            collapse.setAttribute("aria-label", title);
            collapse.setAttribute("aria-expanded", String(!state.collapsed));
        }
        updateCollapse();
        tools.append(
            button("BREAK", "Insert a BREAK at the end", () => { state.items.push({ text: "BREAK", ghost: false }); apply(state); }),
            button("Refresh LoRAs / tags", "Reload the current Forge LoRA list and popular tags", loadData),
            collapse
        );
        heading.append(tools);
        state.status = document.createElement("div");
        state.status.className = "npt-status";
        state.suggestions = document.createElement("div");
        state.suggestions.className = "npt-suggestions";
        state.completionKey = null;
        state.completions = document.createElement("div");
        state.completions.className = "npt-lora-completions";
        state.completions.hidden = true;
        state.completions.setAttribute("role", "listbox");
        state.completions.setAttribute("aria-label", "Installed LoRAs");
        state.chips = document.createElement("div");
        state.chips.className = "npt-chips";
        body.append(state.suggestions, state.chips);
        state.panel.append(spelling, heading, state.status, body);
        const inputRoot = input.getRootNode();
        (inputRoot === document ? document.body : inputRoot).append(state.completions);
        let anchor = host;
        while (anchor.parentElement) {
            const style = getComputedStyle(anchor.parentElement);
            if (!["flex", "inline-flex"].includes(style.display) || !["row", "row-reverse"].includes(style.flexDirection)) break;
            anchor = anchor.parentElement;
        }
        anchor.after(state.panel);
        const listenerOptions = { signal: state.listeners.signal };
        input.addEventListener("input", () => sync(state), listenerOptions);
        input.addEventListener("click", () => updateSuggestions(state), listenerOptions);
        input.addEventListener("keyup", () => updateSuggestions(state), listenerOptions);
        input.addEventListener("focus", () => updateSuggestions(state), listenerOptions);
        input.addEventListener("keydown", event => navigateLoras(state, event), { ...listenerOptions, capture: true });
        input.addEventListener("blur", () => setTimeout(() => updateSuggestions(state), 100), listenerOptions);
        state.last = null;
        states.set(id, state);
        sync(state);
    }

    function refresh() {
        fields.forEach(id => {
            const host = root().getElementById(id);
            const input = host && host.querySelector("textarea");
            if (!input) return;
            const state = states.get(id);
            if (!state || state.input !== input || !state.panel.isConnected || !state.completions.isConnected) mount(id, input);
            else sync(state);
        });
    }

    onUiLoaded(() => {
        refresh();
        loadData();
        setInterval(refresh, 500);
        setInterval(loadData, 30000);
        const reposition = () => states.forEach(state => {
            if (state.input.isConnected && state.completions.isConnected && state.completionButtons && state.completionButtons.length) {
                updateLoraCompletion(state);
            }
        });
        window.addEventListener("resize", reposition);
        window.addEventListener("scroll", reposition, { capture: true, passive: true });
    });
})();
