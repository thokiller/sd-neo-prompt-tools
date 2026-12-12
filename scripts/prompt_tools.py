import csv
import json
import logging
import os
import re
import threading
from difflib import SequenceMatcher, get_close_matches
from functools import lru_cache
from pathlib import Path

import gradio as gr
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field, field_validator

from modules import script_callbacks, scripts, shared

logger = logging.getLogger("PromptTools")
DATA_FILE = Path(scripts.basedir()) / "usage.json"
SPELLING_FILE = DATA_FILE.parent.parent / "a1111-sd-webui-tagcomplete" / "tags" / "EnglishDictionary.csv"
WHITELIST_FILE = DATA_FILE.parent / "spelling_whitelist.json"
lock = threading.Lock()

@lru_cache(maxsize=1)
def spelling_dictionary(path, modified, size):
    entries = []
    words = set()
    with Path(path).open(encoding="utf-8-sig", newline="") as file:
        for row in csv.reader(file):
            if not row:
                continue
            if len(row) < 4:
                raise ValueError("EnglishDictionary.csv must contain word, category, frequency and typo aliases")
            word = row[0].strip().lower()
            if not re.fullmatch(r"[a-z]+(?:'[a-z]+)?", word):
                continue
            words.add(word)
            entries.append((word, int(row[2] or 0), row[3].split(",")))
    if not words:
        raise ValueError("EnglishDictionary.csv contains no English words")
    corrections = {}
    for word, frequency, aliases in entries:
        for alias in aliases:
            alias = alias.strip().lower()
            if alias not in words and re.fullmatch(r"[a-z]+(?:'[a-z]+)?", alias):
                corrections.setdefault(alias, {})[word] = frequency
    return {
        alias: sorted(matches, key=lambda word: (-matches[word], word))[:5]
        for alias, matches in corrections.items()
    }


def read_spelling_dictionary():
    metadata = SPELLING_FILE.stat()
    return spelling_dictionary(str(SPELLING_FILE), metadata.st_mtime_ns, metadata.st_size)

def normalize_spelling(value):
    return " ".join(value.lower().replace("_", " ").split())


class SpellingVocabulary:
    def __init__(self, files):
        self.known = {"break"}
        self.tags = set()
        self.targets = {}
        self.frequencies = {}
        self.corrections = {}
        self.sources = []
        for filename, modified, size in files:
            path = Path(filename)
            english = path.name == SPELLING_FILE.name
            self.sources.append(path.name)
            if english:
                self.corrections.update(spelling_dictionary(filename, modified, size))
            with path.open(encoding="utf-8-sig", newline="") as file:
                for row in csv.reader(file):
                    if not row or not row[0].strip():
                        continue
                    name = normalize_spelling(row[0])
                    frequency = int(row[2]) if len(row) > 2 and row[2].isdigit() else 0
                    self.known.add(name)
                    self.targets[name] = name
                    self.frequencies[name] = max(frequency, self.frequencies.get(name, 0))
                    if not english:
                        self.tags.add(name)
                        aliases = row[3].split(",") if len(row) > 3 else []
                        for alias in aliases:
                            alias = normalize_spelling(alias)
                            if alias:
                                self.known.add(alias)
                                self.targets.setdefault(alias, name)
        self.buckets = {}
        for term in self.targets:
            if re.fullmatch(r"[a-z]+(?:'[a-z]+)?", term):
                for key in {(len(term), term[0]), (len(term), term[-2:])}:
                    self.buckets.setdefault(key, []).append(term)

    @lru_cache(maxsize=4096)
    def phrases(self, text):
        words = list(re.finditer(r"[^\W_]+(?:['-][^\W_]+)*", text))
        matches = set()
        for start, first in enumerate(words):
            phrase = first.group()
            for end in range(start + 1, len(words)):
                if not text[words[end - 1].end():words[end].start()].isspace():
                    break
                phrase += " " + words[end].group()
                if phrase in self.known:
                    matches.add(phrase)
        return tuple(sorted(matches))

    @lru_cache(maxsize=4096)
    def suggest(self, word):
        if word in self.known or len(word) < 3:
            return None
        if word in self.corrections:
            return self.corrections[word]
        candidates = set()
        for length in range(max(3, len(word) - 2), len(word) + 3):
            candidates.update(self.buckets.get((length, word[0]), []))
            candidates.update(self.buckets.get((length, word[-2:]), []))
        scored = {}
        for term in get_close_matches(word, candidates, n=30, cutoff=0.65):
            target = self.targets[term]
            score = SequenceMatcher(None, word, term).ratio()
            scored[target] = max(score, scored.get(target, 0))
        return sorted(scored, key=lambda target: (
            -scored[target], -(target in self.tags), -self.frequencies.get(target, 0), target,
        ))[:5]


@lru_cache(maxsize=1)
def spelling_vocabulary(files):
    SpellingVocabulary.suggest.cache_clear()
    SpellingVocabulary.phrases.cache_clear()
    return SpellingVocabulary(files)


def read_spelling_vocabulary():
    files = []
    for path in sorted(SPELLING_FILE.parent.glob("*.csv")):
        metadata = path.stat()
        files.append((str(path), metadata.st_mtime_ns, metadata.st_size))
    if not files:
        raise FileNotFoundError("No English or tag dictionaries are installed in tagcomplete's tags folder.")
    return spelling_vocabulary(tuple(files))


def read_whitelist():
    if not WHITELIST_FILE.exists():
        return []
    with WHITELIST_FILE.open(encoding="utf-8") as file:
        entries = json.load(file)
    if not isinstance(entries, list) or any(
        not isinstance(entry, str) or not entry.strip() or len(entry) > 200 for entry in entries
    ):
        raise ValueError("Invalid spelling whitelist; expected a JSON list of words/tags.")
    return sorted({normalize_spelling(entry) for entry in entries})


def change_whitelist(entry, remove=False):
    entry = normalize_spelling(entry)
    if not entry or len(entry) > 200:
        raise ValueError("A whitelist entry must contain 1 to 200 characters.")
    with lock:
        entries = set(read_whitelist())
        if remove:
            entries.discard(entry)
        else:
            entries.add(entry)
        result = sorted(entries)
        temporary = WHITELIST_FILE.with_suffix(".json.tmp")
        with temporary.open("w", encoding="utf-8") as file:
            json.dump(result, file, ensure_ascii=False, indent=2)
        os.replace(temporary, WHITELIST_FILE)
    return result


class SpellingRequest(BaseModel):
    words: list[str] = Field(max_length=1024)
    tags: list[str] = Field(default_factory=list, max_length=1024)

    @field_validator("words", "tags")
    @classmethod
    def valid_lengths(cls, values: list[str]) -> list[str]:
        if any(len(value) > 200 for value in values):
            raise ValueError("Words/tags submitted for spelling checks must not exceed 200 characters.")
        return values


class WhitelistChange(BaseModel):
    entry: str = Field(min_length=1, max_length=200)
    remove: bool = False


def check_spelling(request):
    vocabulary = read_spelling_vocabulary()
    with lock:
        whitelist = set(read_whitelist())
    corrections = {}
    for word in {normalize_spelling(word) for word in request.words}:
        if word not in whitelist and re.fullmatch(r"[a-z]+(?:'[a-z]+)?", word):
            matches = vocabulary.suggest(word)
            if matches is not None:
                corrections[word] = matches
    tags = {normalize_spelling(tag) for tag in request.tags}
    accepted = [
        tag for tag in tags
        if tag in vocabulary.known or tag in whitelist
    ]
    phrases = {phrase for tag in tags for phrase in vocabulary.phrases(tag)}
    return {"corrections": corrections, "accepted_tags": sorted(accepted), "accepted_phrases": sorted(phrases)}


def prompt_tags(prompt):
    """Extract plain top-level tags and LoRA usage keys for popularity tracking."""
    tags = []
    current = []
    stack = []
    pairs = {")": "(", "]": "[", "}": "{", ">": "<"}
    escaped = False
    for char in prompt:
        if escaped:
            current.append(char)
            escaped = False
            continue
        if char == "\\":
            current.append(char)
            escaped = True
            continue
        if char in "([{<":
            stack.append(char)
        elif char in pairs and stack and stack[-1] == pairs[char]:
            stack.pop()
        if char == "," and not stack:
            tags.append("".join(current).strip())
            current = []
        else:
            current.append(char)
    tags.append("".join(current).strip())

    result = {
        f"<lora:{match.group(1).lower()}>"
        for match in re.finditer(r"(?<!\\)<lora:([^:>]+):[^>]+>", prompt, flags=re.IGNORECASE)
    }
    for tag in tags:
        if tag.lower() == "break":
            continue
        match = re.fullmatch(r"\(([^()\[\]<>:,]+):\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*\)", tag)
        if match:
            tag = match.group(1).strip()
        else:
            match = re.fullmatch(r"\(([^()\[\]<>:,]+)\)|\[([^()\[\]<>:,]+)\]", tag)
            if match:
                tag = (match.group(1) or match.group(2)).strip()
        if re.fullmatch(r"[\w][\w '\-]*", tag, flags=re.UNICODE):
            result.add(tag.lower())
    return result


def read_usage():
    if not DATA_FILE.exists():
        return {}
    with DATA_FILE.open(encoding="utf-8") as file:
        data = json.load(file)
    if not isinstance(data, dict) or any(
        not isinstance(key, str) or not isinstance(value, int) or value < 0
        for key, value in data.items()
    ):
        raise ValueError(f"Invalid popularity data in {DATA_FILE}")
    return data


def record_usage(prompts):
    tags = set()
    for prompt in prompts:
        if isinstance(prompt, str):
            tags.update(prompt_tags(prompt))
    if not tags:
        return
    with lock:
        data = read_usage()
        for tag in tags:
            data[tag] = data.get(tag, 0) + 1
        temporary = DATA_FILE.with_suffix(".json.tmp")
        with temporary.open("w", encoding="utf-8") as file:
            json.dump(data, file, ensure_ascii=False, indent=2, sort_keys=True)
        os.replace(temporary, DATA_FILE)


class PromptTools(scripts.Script):
    create_group = False

    def title(self):
        return "Neo Prompt Tools"

    def show(self, is_img2img):
        return scripts.AlwaysVisible

    def ui(self, is_img2img):
        return []

    def process(self, p, *args):
        if shared.opts.prompt_tools_popular:
            try:
                positive = [p.prompt] if isinstance(p.prompt, str) else p.prompt
                negative = [p.negative_prompt] if isinstance(p.negative_prompt, str) else p.negative_prompt
                record_usage([*positive, *negative])
            except (OSError, ValueError, TypeError):
                logger.exception("Could not save prompt tag usage")


def on_ui_settings():
    section = ("neo_prompt_tools", "Neo Prompt Tools")
    shared.opts.add_option(
        "prompt_tools_popular",
        shared.OptionInfo(False, "Record prompt tags on generation and show popular tag suggestions", gr.Checkbox, section=section),
    )
    shared.opts.add_option(
        "prompt_tools_validate_loras",
        shared.OptionInfo(True, "Warn about missing LoRAs in prompt tools", gr.Checkbox, section=section),
    )
    shared.opts.add_option(
        "prompt_tools_lora_completion",
        shared.OptionInfo(True, "Show installed LoRAs when typing < (unless tag autocomplete is showing suggestions)", gr.Checkbox, section=section),
    )
    shared.opts.add_option(
        "prompt_tools_spelling",
        shared.OptionInfo(True, "Show spelling suggestions above the prompt tools", gr.Checkbox, section=section)
        .info("Checks installed English and tag vocabularies, even when tagcomplete is disabled. Whitelist custom words/tags to suppress false positives."),
    )


def on_app_started(_demo, app: FastAPI):
    @app.get("/neo-prompt-tools/spelling")
    def spelling():
        try:
            return {"sources": read_spelling_vocabulary().sources}
        except FileNotFoundError as error:
            logger.warning(
                "Spelling dictionaries not found: %s. "
                "For spelling suggestions, install a1111-sd-webui-tagcomplete via Extensions > Install from URL: "
                "https://github.com/DominikDoom/a1111-sd-webui-tagcomplete.git (then restart Forge).",
                SPELLING_FILE.parent,
            )
            raise HTTPException(
                status_code=404,
                detail="Install EnglishDictionary.csv or tag CSV dictionaries in tagcomplete's tags folder to use spelling suggestions.",
            ) from error
        except (OSError, ValueError) as error:
            logger.exception("Could not load the installed spelling dictionary")
            raise HTTPException(status_code=500, detail=str(error)) from error

    @app.post("/neo-prompt-tools/spelling/check")
    def spelling_check(request: SpellingRequest):
        try:
            return check_spelling(request)
        except FileNotFoundError as error:
            logger.warning("Spelling dictionary unavailable: %s", error)
            raise HTTPException(status_code=404, detail=str(error)) from error
        except (OSError, ValueError) as error:
            logger.exception("Spelling check failed")
            raise HTTPException(status_code=500, detail=str(error)) from error

    @app.get("/neo-prompt-tools/spelling/whitelist")
    def whitelist():
        try:
            with lock:
                return {"entries": read_whitelist()}
        except (OSError, ValueError) as error:
            logger.exception("Could not read the spelling whitelist")
            raise HTTPException(status_code=500, detail=str(error)) from error

    @app.post("/neo-prompt-tools/spelling/whitelist")
    def whitelist_change(request: WhitelistChange):
        if not normalize_spelling(request.entry):
            raise HTTPException(status_code=422, detail="Enter a word or tag to whitelist.")
        try:
            return {"entries": change_whitelist(request.entry, request.remove)}
        except (OSError, ValueError) as error:
            logger.exception("Could not update the spelling whitelist")
            raise HTTPException(status_code=500, detail=str(error)) from error

    @app.get("/neo-prompt-tools/data")
    def data():
        try:
            with lock:
                usage = read_usage() if shared.opts.prompt_tools_popular else {}
            import networks

            names = [
                name for name, network in networks.available_network_aliases.items()
                if os.path.isfile(network.filename)
                and (name.lower() not in networks.forbidden_network_aliases or name in networks.available_networks)
            ]
            return {"usage": usage, "loras": names}
        except (OSError, ValueError, ImportError) as error:
            logger.exception("Could not load prompt tools data")
            raise HTTPException(status_code=500, detail=str(error)) from error


script_callbacks.on_ui_settings(on_ui_settings)
script_callbacks.on_app_started(on_app_started)
