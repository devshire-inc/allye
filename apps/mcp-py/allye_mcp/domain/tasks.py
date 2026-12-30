# SPDX-License-Identifier: Elastic-2.0
"""Tasks domain service and local validation of bulk batches."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence

from allye_mcp.domain.projects import Page, ProjectsServiceBase

BULK_MAX_ITEMS = 50


def _field(item: Any, name: str) -> Any:
    if isinstance(item, Mapping):
        return item.get(name)
    return getattr(item, name, None)


def _find_cycle(graph: Dict[str, List[str]]) -> Optional[List[str]]:
    visiting: List[str] = []
    state: Dict[str, int] = {}

    def visit(node: str) -> Optional[List[str]]:
        state[node] = 1
        visiting.append(node)
        for nxt in graph.get(node, []):
            if state.get(nxt) == 1:
                return visiting[visiting.index(nxt) :] + [nxt]
            if state.get(nxt) is None:
                found = visit(nxt)
                if found:
                    return found
        visiting.pop()
        state[node] = 2
        return None

    for node in graph:
        if state.get(node) is None:
            found = visit(node)
            if found:
                return found
    return None


def validate_bulk(items: Sequence[Any]) -> List[str]:
    """Return human-readable problems of a bulk batch (empty when valid).

    Mirrors the API's structural checks: size (1-50), unique ``temp_id``,
    unique title (the idempotency key), ``depends_on_temp_ids`` pointing
    inside the batch (not to itself) and cycles. The API revalidates all of
    it (``BULK_INVALID`` / ``DEPENDENCY_CYCLE``) and validates anchors
    (``TASK_INVALID_REFS``).
    """
    if not items:
        return ["tasks must contain 1-50 items"]
    if len(items) > BULK_MAX_ITEMS:
        return [
            f"tasks has {len(items)} items; the limit is {BULK_MAX_ITEMS} per batch"
        ]
    problems: List[str] = []
    seen: Dict[str, int] = {}
    for index, item in enumerate(items):
        temp_id = _field(item, "temp_id")
        if temp_id in seen:
            problems.append(
                f"item {index} ({temp_id}): duplicate temp_id (also item {seen[temp_id]})"
            )
        else:
            seen[temp_id] = index
    titles: Dict[str, int] = {}
    for index, item in enumerate(items):
        title = str(_field(item, "title") or "").strip()
        if title in titles:
            problems.append(
                f"item {index} ({_field(item, 'temp_id')}): duplicate title "
                f"(also item {titles[title]})"
            )
        else:
            titles[title] = index
    graph: Dict[str, List[str]] = {}
    for index, item in enumerate(items):
        temp_id = _field(item, "temp_id")
        deps = list(_field(item, "depends_on_temp_ids") or [])
        for dep in deps:
            if dep == temp_id:
                problems.append(f"item {index} ({temp_id}): depends on itself")
            elif dep not in seen:
                problems.append(
                    f"item {index} ({temp_id}): depends_on_temp_ids has unknown '{dep}'"
                )
        graph[temp_id] = [dep for dep in deps if dep in seen and dep != temp_id]
    if not problems:
        cycle = _find_cycle(graph)
        if cycle:
            problems.append("Dependency cycle: " + " → ".join(cycle))
    return problems


@dataclass(slots=True)
class TaskService(ProjectsServiceBase):
    api: Any
    logger: Any = None

    async def list(self, *, team_id: Optional[str] = None, **filters: Any) -> Page:
        return await self._call_page(self.api.list_tasks, team_id=team_id, **filters)

    async def mine(
        self,
        *,
        project: Optional[str] = None,
        include_done: bool = True,
        include_cancelled: bool = False,
        limit: int = 20,
        team_id: Optional[str] = None,
    ) -> Page:
        return await self._call_page(
            self.api.list_tasks,
            team_id=team_id,
            mine=True,
            project_id=project,
            include_done=include_done,
            include_cancelled=include_cancelled,
            limit=limit,
        )

    async def next(
        self,
        *,
        project: Optional[str] = None,
        spec: Optional[str] = None,
        assignee: Optional[str] = "me",
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """``GET /tasks/next`` → ``{task: TaskDetail | None, reason?}``."""
        result = await self._call_dict(
            self.api.next_task,
            team_id=team_id,
            project_id=project,
            spec_id=spec,
            assignee_id=assignee,
        )
        return {"task": result.get("task") or None, "reason": result.get("reason")}

    async def get(self, task: str, *, team_id: Optional[str] = None):
        return await self._call_dict(self.api.get_task, task, team_id=team_id)

    async def create(self, payload: Dict[str, Any], *, team_id: Optional[str] = None):
        return await self._call_dict(self.api.create_task, payload, team_id=team_id)

    async def update(
        self, task: str, payload: Dict[str, Any], *, team_id: Optional[str] = None
    ):
        return await self._call_dict(
            self.api.update_task, task, payload, team_id=team_id
        )

    async def bulk_create(
        self,
        spec: str,
        tasks: List[Dict[str, Any]],
        *,
        team_id: Optional[str] = None,
    ):
        return await self._call_dict(
            self.api.bulk_create_tasks, spec, tasks, team_id=team_id
        )

    async def transition(
        self,
        task: str,
        transition: str,
        payload: Optional[Dict[str, Any]] = None,
        *,
        team_id: Optional[str] = None,
    ):
        return await self._call_dict(
            self.api.transition_task, task, transition, payload or {}, team_id=team_id
        )

    async def apply_dependency_changes(
        self,
        task: str,
        *,
        add: Iterable[str] = (),
        remove: Iterable[str] = (),
        team_id: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        """POST each new dependency, DELETE each removed one (target in path)."""
        last: Optional[Dict[str, Any]] = None
        for depends_on in add:
            last = await self._call_dict(
                self.api.add_task_dependency, task, depends_on, team_id=team_id
            )
        for depends_on in remove:
            last = await self._call_dict(
                self.api.remove_task_dependency, task, depends_on, team_id=team_id
            )
        return last


__all__ = ["BULK_MAX_ITEMS", "TaskService", "validate_bulk"]
