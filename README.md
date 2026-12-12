# Neo Prompt Tools

A lightweight Forge extension for editing the txt2img and img2img positive and negative prompts.
Disable Prompt Commander and Prompt All in One before using it to avoid duplicate controls.
Restart Forge after installation or disabling extensions.

Each prompt has its own editor underneath. Drag chips, including ghosts and BREAK dividers,
to the highlighted insertion position. Use
**-** and **+** to change weights by 0.1, the circle to ghost or restore a chip, and **x**
to delete it. Ghosts are excluded from the actual prompt and survive edits during the current UI session only;
reloading the page loses them. The BREAK button appends a separator. Existing prompt formatting
is preserved where possible; moving, adding or removing chips can adjust adjacent separators.
The underlying prompt is not rewritten just by typing or pasting. Use **Hide** or **Show**
on each panel to collapse or expand its editor; its header and controls remain visible.

Only a complete comma-delimited tag equal to `BREAK` renders as a divider. `BREAK` followed
by a newline and another word in the same tag is not a divider. Lowercase `break` stays a
normal chip with a **Use BREAK** correction button. Adding or moving BREAK keeps it a
separate tag.
Inline occurrences such as `OTHER BREAK THERE TAG` or `BREAK` followed by a newline and
`anthro` get a yellow warning outline and a clickable preview such as **Use OTHER, BREAK,
THERE TAG**. Clicking splits the text into proper tags; nothing changes automatically.
Nested/escaped BREAK text is left alone, and correcting ghosts keeps the resulting chips inactive.

Blue chips are plain, green are parenthesized, orange have explicit weights, purple are LoRAs,
and red marks negative weights in the positive prompt. A dashed yellow outline warns that a LoRA
is missing from Forge's current list. Turn warnings off under **Settings > Neo Prompt Tools**.
Choose **Fix** on a missing LoRA to select a close match from the current list; its weight and
other parameters are retained. Nothing is replaced automatically.
Refresh Forge's LoRA list through its normal extra-networks refresh first, then use **Refresh
LoRAs / tags** here to fetch the updated list.

## LoRA completion

Type `<` in a prompt to see all installed LoRA names in a floating, scrollable popup
anchored below the prompt input (or above it when space is limited). It follows the input
when scrolling or resizing, without expanding the editor panel. `<a` filters
case-insensitively, with names starting with `a` first and names containing it below.
`<lora:a` works too. Click a name, or use **Arrow Up / Down** and **Enter**; **Escape**
dismisses the list until the text or cursor changes. New entries use `<lora:name:1>`;
completing a name inside an existing LoRA preserves its weights.

Completion works even when the chip editor is collapsed. It yields to tag autocomplete
when that extension's suggestion popup is visible, and can be disabled in **Settings >
Neo Prompt Tools**. With usage tracking enabled, frequently generated LoRAs rank first
within each prefix/contains group.

## Popular tags

Enable **Record prompt tags on generation and show popular tag suggestions** under **Settings >
Neo Prompt Tools**. Each generation request counts each simple tag at most once across its
positive and negative prompts, regardless of batch size. LoRA usage is counted independently
of its weights, using `<lora:name>` keys. The extension stores counts in
`usage.json` in this directory; delete that file while Forge is stopped to reset counts.
When typing a tag, up to five previously used prefix matches appear above the chips. This
separate suggestion row also works when tag autocomplete is not installed and does not replace
its suggestions when it is installed. Tracking and suggestions are off by default.

## Spelling suggestions

A **Spelling suggestions** section appears above each editor, enabled by default. It reuses
the existing English and tag CSV dictionaries in `extensions/a1111-sd-webui-tagcomplete/tags`.
Known words/tags are accepted; unknown words are highlighted and get up to five fuzzy
suggestions, with explicit typo mappings preferred. Tag aliases help match domain-specific
words such as `anto` -> `anthro`. A word inside an artist/character name does not automatically
become a valid standalone word. Tagcomplete may be disabled; its dictionary files only need
to remain installed. No dictionary is downloaded or copied and no external service is contacted.

Click a correction to replace matching words in that prompt, preserving weights, punctuation
and capitalization. LoRA names, wildcards and escaped words are excluded. Nothing is changed
automatically. The checkbox disables suggestions for that prompt during the UI session;
**Settings > Neo Prompt Tools > Show spelling suggestions above the prompt tools** is the
persistent master switch. Checks are debounced while typing and cached in the backend;
**Refresh** reloads the installed vocabularies and whitelist.

Use **Whitelist** beside a suggested word, or the **✓** chip button to whitelist an entire
tag. The chip button is hidden for known or already-whitelisted tags. Open **Whitelist** to
add entries manually or remove them. Entries are case-insensitive,
ignore spacing differences, and treat underscores like spaces. They are stored atomically in
`spelling_whitelist.json` in this extension and shared across prompts and browser sessions.
A whitelisted tag suppresses checks inside that exact tag, not inside unrelated tags. Removing
an entry brings its suggestions back without modifying the prompt.
Long grouped expressions are still checked word by word.

Sentence-style prompts are supported: known multi-word tags and aliases are recognized inside
longer phrases, for example `judy hopps in white dress`. Only the recognized phrase is excluded
from spelling checks; extra words are still checked. Names are not split into globally accepted
words, and whitelisted whole tags still apply only to the exact tag.

Fuzzy matches are suggestions, not proof of an error; no automatic replacements occur.
Unknown words without close matches can still be whitelisted. Words shorter than three
letters are left alone. If all dictionaries are missing, the section explains why checking
is unavailable; whitelist management and other prompt tools still work. Browser-native
spellcheck and its dictionary remain unchanged.
The terminal warning includes the tagcomplete install URL for **Extensions > Install from URL**;
restart Forge after installing.

## Limitations

- Spelling suggestions do not check grammar or word meaning in context.
- Complex nested prompt syntax is kept inside a single chip; plain-tag popularity tracking
  deliberately ignores complex expressions.
- Undo in the prompt box is managed by the browser/Forge rather than a separate chip history.

## License

GNU General Public License, version 3. See [LICENSE](LICENSE).
