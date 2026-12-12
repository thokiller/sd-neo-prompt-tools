const test = require("node:test");
const assert = require("node:assert/strict");
const { tokenize, parse, separators, adjusted, serialize, reconcile, loraSuggestions, loraCompletion, breakSuggestion,
    spellingCandidates, correctSpelling, spellingInput, acceptedSpellingTag } = require("../javascript/prompt_tools.js");

test("tokenizes nested, escaped and BREAK syntax without splitting groups", () => {
    assert.deepEqual(tokenize(String.raw`a\, b, (one, [two, three]), <lora:foo:0.5>, BREAK, (bad:-1.4)`), [
        String.raw`a\, b`, "(one, [two, three])", "<lora:foo:0.5>", "BREAK", "(bad:-1.4)",
    ]);
});

test("retains the exact punctuation and whitespace between prompt chunks", () => {
    const text = "  cat, BREAK, dog,\n(bad:-1.4)  ";
    const parts = parse(text);
    assert.deepEqual(parts.map(part => part.text), ["cat", "BREAK", "dog", "(bad:-1.4)"]);
    assert.deepEqual(separators(text, parts), ["  ", ", ", ", ", ",\n", "  "]);
});

test("BREAK only separates when it is an entire comma-delimited tag", () => {
    assert.deepEqual(tokenize("BREAK\nanthro, break, BREAK, (BREAK), cat BREAK dog, BREAKfast"),
        ["BREAK\nanthro", "break", "BREAK", "(BREAK)", "cat BREAK dog", "BREAKfast"]);
    assert.deepEqual(tokenize("\nBREAK\n, anthro"), ["BREAK", "anthro"]);
});

test("inline BREAK suggestions separate surrounding tags without changing nested syntax", () => {
    assert.equal(breakSuggestion("OTHER BREAK THERE TAG"), "OTHER, BREAK, THERE TAG");
    assert.equal(breakSuggestion("BREAK\nanthro"), "BREAK, anthro");
    assert.equal(breakSuggestion("other break there BREAK last"), "other, BREAK, there, BREAK, last");
    assert.equal(breakSuggestion("(other:1.2) BREAK <lora:foo:0.5>"), "(other:1.2), BREAK, <lora:foo:0.5>");
    for (const text of ["BREAK", "break", "OTHER, BREAK, THERE", "breakfast", "(other BREAK there)", "<lora:BREAK:1>", String.raw`other \BREAK there`]) {
        assert.equal(breakSuggestion(text), null);
    }
});

test("spelling suggestions use known mappings and skip LoRAs, wildcards and escaped words", () => {
    const text = String.raw`(qaulity:1.2), <lora:qaulity:0.8>, __qaulity__, \qaulity, QAULITY`;
    const matches = spellingCandidates(text, { qaulity: ["quality"] });
    assert.deepEqual(matches.map(match => match.word), ["qaulity", "QAULITY"]);
    assert.equal(correctSpelling(text, "qaulity", "quality"),
        String.raw`(quality:1.2), <lora:qaulity:0.8>, __qaulity__, \qaulity, QUALITY`);
    assert.equal(correctSpelling("Qaulity, custom_tag", "qaulity", "quality"), "Quality, custom_tag");
    assert.deepEqual(spellingCandidates("unknown_name, correct", { qaulity: ["quality"] }), []);
});

test("whitelisted whole tags are protected without hiding the same typo elsewhere", () => {
    const text = "anto, (anto_stockings:1.2), <lora:anto:0.8>";
    const accepted = ["anto stockings"];
    assert.equal(correctSpelling(text, "anto", "anthro", accepted),
        "anthro, (anto_stockings:1.2), <lora:anto:0.8>");
    assert.equal(spellingCandidates(text, { anto: [] }, accepted).length, 1);
    assert.deepEqual(spellingInput(text), {
        words: ["anto", "stockings"], tags: ["anto", "anto stockings"],
    });
    assert.equal(correctSpelling("(anto, stockings), anto", "anto", "anthro", ["anto, stockings"]),
        "(anto, stockings), anthro");
});

test("complex and long grouped expressions still check words without invalid tag requests", () => {
    const text = `(${Array(30).fill("anto stockings").join(", ")}:1.2), qaulity`;
    assert.deepEqual(spellingInput(text), {
        words: ["anto", "stockings", "qaulity"], tags: ["qaulity"],
    });
    assert.deepEqual(spellingInput("(anto, stockings), qaulity"), {
        words: ["anto", "stockings", "qaulity"], tags: ["anto, stockings", "qaulity"],
    });
});

test("sentence spelling protects known tag phrases but still checks surrounding words", () => {
    const text = "(Judy_Hopps in white dreess:1.2), hopps, female black panter";
    const phrases = ["judy hopps", "black panter"];
    const corrections = { judy: [], hopps: [], dreess: ["dress"], panter: [] };
    assert.deepEqual(spellingCandidates(text, corrections, [], phrases).map(match => match.word),
        ["dreess", "hopps"]);
    assert.equal(correctSpelling(text, "dreess", "dress", [], phrases),
        "(Judy_Hopps in white dress:1.2), hopps, female black panter");
    assert.equal(correctSpelling(text, "hopps", "hops", [], phrases),
        "(Judy_Hopps in white dreess:1.2), hops, female black panter");
    assert.equal(spellingCandidates("judy   hopps in white dress", corrections, [], phrases).length, 0);
    assert.equal(spellingCandidates("notjudy hoppsworth", { notjudy: [], hoppsworth: [] }, [], phrases).length, 2);
    assert.equal(spellingCandidates("anto judy hopps", { anto: [], judy: [], hopps: [] }, [],
        ["anto judy", "judy hopps"]).length, 0);
});

test("sentence support does not expand whole-tag whitelist entries into other phrases", () => {
    assert.deepEqual(spellingCandidates("anto stockings, anto stockings in white dress",
        { anto: [] }, ["anto stockings"]).map(match => match.start), [16]);
});

test("known and whitelisted tags do not need a whitelist button", () => {
    assert.equal(acceptedSpellingTag("(BLACK_stockings:1.2)", [], ["black stockings"]), true);
    assert.equal(acceptedSpellingTag("[Custom_Tag]", ["custom tag"]), true);
    assert.equal(acceptedSpellingTag("unknown", [], ["black stockings"]), false);
    assert.equal(acceptedSpellingTag("custom tag extra", ["custom tag"]), false);
});

test("include inactive tags in spelling validation without checking ghost words", () => {
    assert.deepEqual(spellingInput("anto", ["anthro", "anto", "anthro"]), {
        words: ["anto"], tags: ["anto", "anthro"],
    });
    const ghosts = Array.from({ length: 1024 }, (_, index) => `ghost ${index}`);
    const input = spellingInput("anto", ghosts);
    assert.equal(input.tags.length, 1024);
    assert.equal(input.tags[0], "anto");
});

test("adjusts regular and negative weights and preserves LoRA extra weights", () => {
    assert.equal(adjusted("cat", 0.1), "(cat:1.1)");
    assert.equal(adjusted("(cat:1.1)", -0.1), "cat");
    assert.equal(adjusted("(cat:-1.4)", 0.1), "(cat:-1.3)");
    assert.equal(adjusted("[cat]", 0.1), "(cat:1.009090909)");
    assert.equal(adjusted("<lora:test:-0.5:0.7>", 0.1), "<lora:test:-0.4:0.7>");
    assert.equal(adjusted("<lora:test:0.1234>", 0.1), "<lora:test:0.2234>");
    assert.equal(adjusted("(red, blue)", 0.1), "(red, blue:1.2)");
});

test("ghosts are excluded from the actual prompt and stay near surviving neighbours", () => {
    const items = [
        { text: "a", ghost: false }, { text: "hidden", ghost: true },
        { text: "b", ghost: false }, { text: "c", ghost: false },
    ];
    assert.equal(serialize(items), "a, b, c");
    assert.deepEqual(reconcile(items, ["new", "a", "b", "c"]).map(item => item.text),
        ["new", "a", "hidden", "b", "c"]);
    assert.deepEqual(reconcile(items, ["a", "c"]).map(item => item.text), ["a", "hidden", "c"]);
});

test("LoRA suggestions rank similar actual names and exclude unrelated names", () => {
    const names = ["completely_different", "my_lora", "my-lora-v2", "my_lora", "cat"];
    assert.deepEqual(loraSuggestions("my-lroa", names), ["my_lora", "my-lora-v2"]);
    assert.deepEqual(loraSuggestions("", names), []);
    assert.deepEqual(loraSuggestions("zzzzzzzz", names), []);
    assert.equal(loraSuggestions("my_lora", ["MY-LORA"])[0], "MY-LORA");
});

test("LoRA completion offers all names, then prefixes before contains, ranked by usage", () => {
    const names = ["Zebra", "cat_A", "Alpine", "alpha", "Beta", "alpha"];
    const usage = { "<lora:alpine>": 3, "<lora:cat_a>": 10 };
    assert.equal(loraCompletion("<", 1, names).matches.length, 5);
    assert.deepEqual(loraCompletion("<a", 2, names, usage).matches, ["Alpine", "alpha", "cat_A", "Beta", "Zebra"]);
    assert.deepEqual(loraCompletion("<A", 2, names, usage).matches, loraCompletion("<a", 2, names, usage).matches);
    assert.equal(loraCompletion("<embedding:", 11, names), null);
    assert.equal(loraCompletion(String.raw`\<a`, 3, names), null);
    assert.deepEqual(loraCompletion("<zzz", 4, names).matches, []);
    const text = "cat, <lora:al:0.65:0.2>, dog";
    const context = loraCompletion(text, text.indexOf(":0.65"), names);
    assert.equal(context.parameters, ":0.65:0.2");
    assert.equal(text.slice(context.end), ", dog");
});
