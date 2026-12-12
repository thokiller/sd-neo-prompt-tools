import importlib.util
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def load_extension():
    modules = types.ModuleType("modules")
    modules.scripts = types.SimpleNamespace(basedir=lambda: str(ROOT), Script=object, AlwaysVisible=object())
    modules.shared = types.SimpleNamespace(opts=types.SimpleNamespace(prompt_tools_popular=True))
    modules.script_callbacks = types.SimpleNamespace(on_ui_settings=lambda callback: None, on_app_started=lambda callback: None)
    spec = importlib.util.spec_from_file_location("neo_prompt_tools", ROOT / "scripts" / "prompt_tools.py")
    extension = importlib.util.module_from_spec(spec)
    with mock.patch.dict(sys.modules, {"modules": modules}):
        spec.loader.exec_module(extension)
    return extension


class PromptToolsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.extension = load_extension()

    def test_usage_counts_once_per_request_and_persists(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "usage.json"
            with mock.patch.object(self.extension, "DATA_FILE", path):
                self.extension.record_usage([
                    "Black stockings, black stockings, (blue eyes:-1.4), BREAK, black hair, <lora:foo:1>",
                    "black stockings, low quality, (smile), [blur]",
                ])
                self.extension.record_usage(["black stockings"])
                with path.open(encoding="utf-8") as file:
                    self.assertEqual(json.load(file), {
                        "black stockings": 2, "blue eyes": 1, "black hair": 1, "low quality": 1,
                        "smile": 1, "blur": 1, "<lora:foo>": 1,
                    })

    def test_invalid_usage_file_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "usage.json"
            path.write_text('{"tag": -1}', encoding="utf-8")
            with mock.patch.object(self.extension, "DATA_FILE", path):
                with self.assertRaises(ValueError):
                    self.extension.record_usage(["cat"])
            self.assertEqual(path.read_text(encoding="utf-8"), '{"tag": -1}')

    def test_api_uses_forge_lora_aliases_and_usage(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "model.safetensors"
            path.touch()
            network = types.SimpleNamespace(filename=str(path))
            networks = types.SimpleNamespace(
                available_network_aliases={"model": network, "alias": network, "blocked": network},
                available_networks={"model": network},
                forbidden_network_aliases={"blocked"},
            )
            app = self.extension.FastAPI()
            self.extension.on_app_started(None, app)
            endpoint = next(route.endpoint for route in app.routes if route.path == "/neo-prompt-tools/data")
            with mock.patch.object(self.extension, "DATA_FILE", Path(directory) / "usage.json"):
                with mock.patch.dict(sys.modules, {"networks": networks}):
                    self.extension.record_usage(["cat"])
                    self.assertEqual(endpoint(), {"usage": {"cat": 1}, "loras": ["model", "alias"]})

    def test_generation_hook_obeys_setting_and_handles_prompt_lists(self):
        processing = types.SimpleNamespace(prompt=["cat", "dog"], negative_prompt="blur")
        options = self.extension.shared.opts
        with mock.patch.object(self.extension, "record_usage") as record:
            with mock.patch.object(options, "prompt_tools_popular", True):
                self.extension.PromptTools().process(processing)
                record.assert_called_once_with(["cat", "dog", "blur"])
            with mock.patch.object(options, "prompt_tools_popular", False):
                self.extension.PromptTools().process(processing)
                self.assertEqual(record.call_count, 1)

    def test_lora_usage_is_weight_independent_and_break_is_not_split_inside_tags(self):
        tags = self.extension.prompt_tags("BREAK\nanthro, break, BREAK, <lora:Model:0.5>, (<lora:MODEL:-1:0.2>)")
        self.assertEqual(tags, {"<lora:model>"})

    def test_spelling_dictionary_uses_aliases_but_never_marks_known_words(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "EnglishDictionary.csv"
            path.write_text(
                'quality,0,10,"qaulity,word"\nword,0,5,\nthat,0,8,thast\n',
                encoding="utf-8",
            )
            with mock.patch.object(self.extension, "SPELLING_FILE", path):
                self.assertEqual(self.extension.read_spelling_dictionary(), {
                    "qaulity": ["quality"], "thast": ["that"],
                })
                path.write_text("beautiful,0,15,beuatiful\n", encoding="utf-8")
                self.assertEqual(self.extension.read_spelling_dictionary(), {"beuatiful": ["beautiful"]})

    def test_missing_spelling_dictionary_returns_explicit_api_error(self):
        app = self.extension.FastAPI()
        self.extension.on_app_started(None, app)
        endpoint = next(route.endpoint for route in app.routes if route.path == "/neo-prompt-tools/spelling")
        with tempfile.TemporaryDirectory() as directory:
            with mock.patch.object(self.extension, "SPELLING_FILE", Path(directory) / "missing.csv"):
                with self.assertLogs(self.extension.logger, level="WARNING") as logs:
                    with self.assertRaises(self.extension.HTTPException) as error:
                        endpoint()
        self.assertEqual(error.exception.status_code, 404)
        self.assertIn("Extensions > Install from URL", logs.output[0])
        self.assertIn("https://github.com/DominikDoom/a1111-sd-webui-tagcomplete.git", logs.output[0])
        self.assertIn("restart Forge", logs.output[0])

    def test_fuzzy_vocabulary_accepts_real_tags_and_suggests_anthro(self):
        with tempfile.TemporaryDirectory() as directory:
            english = Path(directory) / "EnglishDictionary.csv"
            english.write_text("into,0,10,\nquality,0,20,qaulity\n", encoding="utf-8")
            tags = Path(directory) / "e621.csv"
            tags.write_text("anthro,0,300,antho\nanto_mel,1,1,\n", encoding="utf-8")
            with mock.patch.object(self.extension, "SPELLING_FILE", english):
                vocabulary = self.extension.read_spelling_vocabulary()
                self.assertEqual(vocabulary.suggest("anto")[0], "anthro")
                self.assertIsNone(vocabulary.suggest("anthro"))
                self.assertIsNone(vocabulary.suggest("anto mel"))
                self.assertEqual(vocabulary.suggest("qaulity"), ["quality"])
                self.assertEqual(vocabulary.suggest("zzzzzzzz"), [])

    def test_word_and_tag_whitelist_persists_and_removal_restores_suggestions(self):
        with tempfile.TemporaryDirectory() as directory:
            english = Path(directory) / "EnglishDictionary.csv"
            english.write_text("quality,0,20,qaulity\n", encoding="utf-8")
            (Path(directory) / "e621.csv").write_text("anthro,0,300,antho\n", encoding="utf-8")
            whitelist = Path(directory) / "spelling_whitelist.json"
            with mock.patch.object(self.extension, "SPELLING_FILE", english):
                with mock.patch.object(self.extension, "WHITELIST_FILE", whitelist):
                    request = self.extension.SpellingRequest(words=["anto", "qaulity"], tags=["anto_stockings"])
                    self.extension.change_whitelist("  ANTO_stockings  ")
                    result = self.extension.check_spelling(request)
                    self.assertEqual(result["accepted_tags"], ["anto stockings"])
                    self.assertIn("anthro", result["corrections"]["anto"])
                    self.extension.change_whitelist("ANTO")
                    self.assertNotIn("anto", self.extension.check_spelling(request)["corrections"])
                    self.assertEqual(self.extension.read_whitelist(), ["anto", "anto stockings"])
                    self.extension.change_whitelist("anto", remove=True)
                    self.assertIn("anto", self.extension.check_spelling(request)["corrections"])
                    self.assertEqual(json.loads(whitelist.read_text(encoding="utf-8")), ["anto stockings"])

    def test_sentence_spelling_recognizes_known_phrases_without_accepting_individual_name_parts(self):
        with tempfile.TemporaryDirectory() as directory:
            english = Path(directory) / "EnglishDictionary.csv"
            english.write_text("in,0,10,\nwhite,0,10,\ndress,0,10,\nfemale,0,10,\nquality,0,20,qaulity\n", encoding="utf-8")
            (Path(directory) / "e621.csv").write_text(
                "judy_hopps,4,300,judy_bunny\nblack_panter,0,100,\nanto_mel,1,1,\n", encoding="utf-8",
            )
            with mock.patch.object(self.extension, "SPELLING_FILE", english):
                with mock.patch.object(self.extension, "WHITELIST_FILE", Path(directory) / "whitelist.json"):
                    self.extension.change_whitelist("anto stockings")
                    result = self.extension.check_spelling(self.extension.SpellingRequest(
                        words=["judy", "hopps", "in", "white", "dress", "female", "black", "panter", "qaulity", "anto"],
                        tags=["judy hopps in white dress", "female black panter", "judy bunny in white dress",
                              "notjudy hoppsworth", "judy, hopps", "anto stockings in white dress"],
                    ))
            self.assertEqual(result["accepted_phrases"], ["black panter", "judy bunny", "judy hopps"])
            self.assertEqual(result["accepted_tags"], [])
            self.assertEqual(result["corrections"]["qaulity"], ["quality"])
            self.assertIn("hopps", result["corrections"])
            self.assertIn("anto", result["corrections"])

    def test_corrupt_whitelist_is_never_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "spelling_whitelist.json"
            path.write_text('{"invalid": true}', encoding="utf-8")
            with mock.patch.object(self.extension, "WHITELIST_FILE", path):
                with self.assertRaises(ValueError):
                    self.extension.change_whitelist("anto")
            self.assertEqual(path.read_text(encoding="utf-8"), '{"invalid": true}')


if __name__ == "__main__":
    unittest.main()
