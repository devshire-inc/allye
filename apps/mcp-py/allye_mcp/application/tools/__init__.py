# SPDX-License-Identifier: Elastic-2.0
"""Factory functions to instantiate all tools."""

from __future__ import annotations

from typing import List

from allye_mcp.application.tool_base import Tool
from allye_mcp.infrastructure.context import AppContext

from .health import HealthTool
from .hooks import HooksTool
from .initialize import InitializeTool
from .intelligence import IntelligenceTool
from .productivity import ProductivityTool
from .projects import ProjectsTool
from .specs import SpecsTool
from .api_catalog import ApiCatalogTool
from .epics import EpicsTool
from .kb import KbTool
from .library_skills import LibrarySkillsTool
from .tasks import TasksTool
from .team import TeamTool
from .user_config import UserConfigTool


def build_tools(context: AppContext) -> List[Tool]:
    """Instantiate all available tools."""

    return [
        HealthTool(context),
        InitializeTool(context),
        IntelligenceTool(context),
        ProductivityTool(context),
        KbTool(context),
        LibrarySkillsTool(context),
        ApiCatalogTool(context),
        TeamTool(context),
        UserConfigTool(context),
        ProjectsTool(context),
        EpicsTool(context),
        SpecsTool(context),
        TasksTool(context),
        HooksTool(context),
    ]
