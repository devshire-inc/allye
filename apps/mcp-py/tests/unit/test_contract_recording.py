# SPDX-License-Identifier: Elastic-2.0
"""The recorded contract is complete, current and holds no secret."""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))

import contract_cases  # noqa: E402
import record_contract  # noqa: E402

FILES = ("definitions.json", "calls.json", "http.json")
CONTRACT = {
    name: json.loads((record_contract.CONTRACT / name).read_text()) for name in FILES
}
CALLS = CONTRACT["calls.json"]
SEEN = record_contract.recorded_texts(CALLS, CONTRACT["http.json"]["exchanges"])


def _shown(template: str) -> bool:
    return any(record_contract.shows(text, template) for text in SEEN)


def test_the_files_are_what_the_server_does(tmp_path):
    """A new recording, in a folder and an environment that try to change it."""
    (tmp_path / ".env").write_text("ALLYE_KB_BASE_URL=https://hostile.example.test\n")
    done = subprocess.run(
        [sys.executable, str(SCRIPTS / "record_contract.py"), "--check"],
        cwd=tmp_path,
        env={"ALLYE_LOG_LEVEL": "wrong", "HTTP_PROXY": "http://127.0.0.1:1"},
        capture_output=True,
        text=True,
        timeout=100,
    )
    assert done.returncode == 0, done.stdout + done.stderr


def _actions():
    for tool in CONTRACT["definitions.json"]["tools"]:
        schema = tool["inputSchema"]
        for branch in schema.get("oneOf", [schema]):
            action = branch.get("properties", {}).get("action", {})
            names = [action["const"]] if "const" in action else action.get("enum")
            for name in names or [None]:
                yield tool["name"], name


def _refused(call) -> bool:
    if "result" not in call or "validation" in call or call["result"]["isError"]:
        return True
    return any(
        record_contract.shows(call["result"]["text"], item["text"])
        for item in CALLS["errorTexts"]
    )


def test_every_action_has_a_success_and_a_refusal():
    outcomes = {
        (call["tool"], call["arguments"].get("action"), _refused(call))
        for call in CALLS["calls"]
    }
    missing = [
        (tool, action, "refusal" if refused else "success")
        for tool, action in _actions()
        for refused in (False, True)
        if (tool, action, refused) not in outcomes
    ]
    assert missing == []


def test_every_fixed_error_text_is_recorded():
    texts = {item["text"] for item in record_contract.fixed_error_texts()}
    assert len(texts) > 200
    named = {item["text"] for item in CALLS["errorTexts"]}
    assert named == texts - set(contract_cases.UNREACHABLE)
    assert [text for text in sorted(named) if not _shown(text)] == []


def test_a_text_called_unreachable_is_in_the_source_and_in_no_answer():
    texts = {item["text"] for item in record_contract.fixed_error_texts()}
    for text in contract_cases.UNREACHABLE:
        assert text in texts
        assert not _shown(text), text


@pytest.mark.parametrize("name", FILES)
def test_the_files_hold_only_invented_data(name):
    text = (record_contract.CONTRACT / name).read_text()
    for shape in (
        r"eyJ[A-Za-z0-9_-]{8,}",
        r"PRIVATE KEY",
        r"(?<![A-Za-z0-9])(?:fnx|pat|alyh|ghp|sk)_[A-Za-z0-9]{8,}",
    ):
        assert re.findall(shape, text) == []
    hosts = set(re.findall(r"https?://(?:[\w:]+@)?([\w.-]+)", text))
    hosts |= set(re.findall(r"(?<=\w)@([\w-]+(?:\.[\w-]+)+)", text))
    hosts -= {"host", "127.0.0.1"}
    assert [host for host in hosts if not host.endswith("example.test")] == []
