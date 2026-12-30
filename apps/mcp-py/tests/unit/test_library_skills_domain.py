"""Domain and HTTP adapter contracts for the Skills library operations."""

from __future__ import annotations

from unittest.mock import MagicMock, patch
from urllib.parse import parse_qs, urlsplit

from requests import Response

import pytest

from allye_mcp.domain.skills import InternalSkillFilters, SkillService
from allye_mcp.infrastructure.allye_api.client import AllyeApiClient, AllyeApiError

SKILL_ID = "11111111-1111-1111-1111-111111111111"
REVISION_ID = "22222222-2222-2222-2222-222222222222"
TEAM_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"


@pytest.fixture()
def service():
    return SkillService(api=MagicMock(), logger=MagicMock())


class TestSkillLibraryService:
    async def test_library_list_preserves_page_and_uses_the_workspace_adapter(
        self, service
    ):
        page = {
            "data": [{"id": SKILL_ID, "content": "# Current"}],
            "total": 12,
            "limit": 5,
            "offset": 5,
        }
        service.api.list_library_skills.return_value = page

        result = await service.skill_library_list(
            InternalSkillFilters(
                scope="organization", query="current", limit=5, offset=5
            ),
            team_id=TEAM_ID,
        )

        assert result == page
        service.api.list_library_skills.assert_called_once_with(
            team_id=TEAM_ID,
            scope="organization",
            query="current",
            limit=5,
            offset=5,
        )

    async def test_library_update_preserves_an_intentionally_empty_description(
        self, service
    ):
        service.api.update_skill.return_value = {"id": SKILL_ID, "description": ""}

        result = await service.skill_library_update(
            SKILL_ID,
            {"name": None, "description": ""},
            team_id=TEAM_ID,
        )

        assert result == {"id": SKILL_ID, "description": ""}
        service.api.update_skill.assert_called_once_with(
            SKILL_ID, {"description": ""}, team_id=TEAM_ID
        )

    async def test_trash_returns_the_api_resource(self, service):
        service.api.trash_skill.return_value = {"id": SKILL_ID, "is_active": False}

        result = await service.skill_trash(SKILL_ID, team_id=TEAM_ID)

        assert result == {"id": SKILL_ID, "is_active": False}
        service.api.trash_skill.assert_called_once_with(SKILL_ID, team_id=TEAM_ID)

    async def test_restore_returns_the_hydrated_canonical_skill(self, service):
        restored = {
            "id": SKILL_ID,
            "content": "# Historical content",
            "revision": {"id": "new-revision", "version": "8"},
            "capabilities": {"edit": True, "trash": True},
        }
        service.api.restore_skill_revision.return_value = restored

        result = await service.skill_restore_revision(
            SKILL_ID, REVISION_ID, team_id=TEAM_ID
        )

        assert result == restored
        service.api.restore_skill_revision.assert_called_once_with(
            SKILL_ID, REVISION_ID, team_id=TEAM_ID
        )

    @pytest.mark.parametrize("status", [403, 404, 409])
    async def test_library_mutation_errors_propagate_unchanged(self, service, status):
        error = AllyeApiError(
            f"HTTP {status} calling restore",
            status_code=status,
            api_message="restore rejected",
        )
        service.api.restore_skill_revision.side_effect = error

        with pytest.raises(AllyeApiError) as raised:
            await service.skill_restore_revision(SKILL_ID, REVISION_ID, team_id=TEAM_ID)

        assert raised.value is error
        assert raised.value.status_code == status
        assert raised.value.api_message == "restore rejected"


class TestSkillLibraryClient:
    def test_library_reads_latest_and_sends_scoped_non_destructive_mutations(self):
        client = AllyeApiClient("https://api.example.test", "fixture-token")
        response = Response()
        response.status_code = 200
        response._content = b'{"data": []}'
        with patch("requests.sessions.Session.send", return_value=response) as send:
            client.list_library_skills(scope="personal", query="guide", team_id=TEAM_ID)
            client.trash_skill(SKILL_ID, team_id=TEAM_ID)
            client.restore_skill_revision(SKILL_ID, "a" * 64, team_id=TEAM_ID)

        listed, trashed, restored = [call.args[0] for call in send.call_args_list]
        assert parse_qs(urlsplit(listed.url).query)["officialOnly"] == ["false"]
        assert parse_qs(urlsplit(listed.url).query)["scope"] == ["personal"]
        assert trashed.method == restored.method == "POST"
        assert urlsplit(trashed.url).path == f"/api/skills/{SKILL_ID}/trash"
        assert (
            urlsplit(restored.url).path
            == f"/api/skills/{SKILL_ID}/revisions/{'a' * 64}/restore"
        )
        assert trashed.body is None and restored.body is None
        for request in (listed, trashed, restored):
            assert request.headers["X-Team-Id"] == TEAM_ID
            assert request.headers["Authorization"] == "Bearer fixture-token"
