# SPDX-License-Identifier: Elastic-2.0

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Dict, List, Optional

from allye_mcp.application.presenters import entity_team, team_line
from allye_mcp.domain._service_base import _format_date


def _format_maintainer(value: object) -> Optional[str]:
    if isinstance(value, str):
        return value
    if not isinstance(value, Mapping):
        return None

    nested_person = value.get("user")
    person: Mapping[str, object] = (
        nested_person if isinstance(nested_person, Mapping) else value
    )
    label = next(
        (
            candidate
            for key in ("name", "email", "id")
            for candidate in (person.get(key),)
            if isinstance(candidate, str) and candidate
        ),
        None,
    )
    if label is None:
        return None

    identifier = person.get("id")
    if isinstance(identifier, str) and identifier and identifier != label:
        return f"{label} ({identifier})"
    return label


def _format_internal_skill(
    skill: Dict[str, Any],
    *,
    header: Optional[str] = None,
    show_content: bool = False,
) -> str:
    lines: List[str] = []
    if header:
        lines.append(header)
        lines.append("")

    name = skill.get("name", "Untitled")
    scope = skill.get("scope", "unknown")
    scope_emoji = {
        "personal": "👤",
        "team": "👥",
        "organization": "🏢",
    }.get(scope, "🧠")

    revision = skill.get("revision")
    revision_version = revision.get("version") if isinstance(revision, dict) else None
    release = skill.get("release")
    release_version = release.get("version") if isinstance(release, dict) else None
    version = skill.get("version") or revision_version or release_version or "1.0"
    lines.extend(
        [
            f"{scope_emoji} **{name}**",
            f"ID: {skill.get('id', 'N/A')}",
            f"Scope: {scope}",
            f"Version: {version}",
        ]
    )

    if skill.get("category"):
        lines.append(f"Category: {skill.get('category')}")

    lifecycle = skill.get("lifecycle_status") or skill.get("status")
    lifecycle_object = skill.get("lifecycle")
    if isinstance(lifecycle_object, dict):
        lifecycle = lifecycle_object.get("status") or lifecycle
    if lifecycle:
        lines.append(f"Lifecycle: {lifecycle}")
    if isinstance(release, dict):
        lines.append(
            f"Release: {release.get('version') or release.get('id', 'not released')}"
        )
    elif release:
        lines.append(f"Release: {release}")
    if isinstance(release, Mapping):
        has_canonical_hash = "canonical_hash" in release or "canonicalHash" in release
        canonical_hash = (
            release.get("canonical_hash")
            if "canonical_hash" in release
            else release.get("canonicalHash")
        )
        if has_canonical_hash and canonical_hash is None:
            # A missing immutable artifact is not evidence that its optional
            # metadata was explicitly omitted.
            lines.extend(
                [
                    "Canonical package hash: artifact unavailable",
                    "Package origin: artifact unavailable",
                    "License: artifact unavailable",
                    "Release compatibility: artifact unavailable",
                ]
            )
        else:
            if canonical_hash:
                lines.append(f"Canonical package hash: {canonical_hash}")
            release_origin = release.get("origin")
            if isinstance(release_origin, Mapping):
                lines.append(f"Package origin: {dict(release_origin)}")
            elif release_origin is None and "origin" in release:
                lines.append("Package origin: explicitly absent")
            if release.get("license"):
                lines.append(f"License: {release['license']}")
            elif "license" in release and release.get("license") is None:
                lines.append("License: explicitly absent")
            compatibility = release.get("compatibility")
            if isinstance(compatibility, Mapping):
                lines.append(f"Release compatibility: {dict(compatibility)}")
            elif "compatibility" in release and compatibility is None:
                lines.append("Release compatibility: explicitly absent")
    revision_id = skill.get("revision_id") or skill.get("revisionId")
    if revision_id:
        lines.append(f"Revision: {revision_id}")
    explicit_current = (
        skill.get("is_current") if "is_current" in skill else skill.get("isCurrent")
    )
    if explicit_current is not None:
        lines.append(f"Current: {'true' if explicit_current is True else 'false'}")
    if skill.get("approved_revision_id"):
        current = (
            " (current)"
            if (
                explicit_current is True
                if explicit_current is not None
                else revision_id == skill.get("approved_revision_id")
            )
            else ""
        )
        lines.append(f"Approved revision: {skill.get('approved_revision_id')}{current}")
    source_release = skill.get("source_release") or skill.get("sourceRelease")
    source_digest = (
        source_release.get("content_digest") or source_release.get("contentDigest")
        if isinstance(source_release, dict)
        else None
    )
    if isinstance(source_release, dict):
        lines.append(
            f"Source release: {source_release.get('version') or source_release.get('id', 'N/A')}"
        )
        if source_digest:
            lines.append(f"Source release digest: {source_digest}")
    digest = (
        skill.get("content_digest") or skill.get("contentDigest") or skill.get("digest")
    )
    if digest:
        lines.append(f"Digest: {digest}")
    origin = skill.get("origin")
    if isinstance(origin, dict):
        origin_label = origin.get("kind") or origin.get("type") or "unknown"
        lines.append(f"Origin: {origin_label}")
        for label, key in (
            ("Repository", "repository"),
            ("Path", "path"),
            ("Branch", "branch"),
            ("Commit", "commit"),
            ("URL", "url"),
        ):
            if origin.get(key):
                lines.append(f"{label}: {origin[key]}")
    elif skill.get("origin_kind"):
        lines.append(f"Origin: {skill.get('origin_kind')}")

    if skill.get("description"):
        lines.append(f"Description: {skill.get('description')}")

    author = skill.get("author")
    if isinstance(author, dict):
        lines.append(
            f"Author: {author.get('name', 'Unknown')} ({author.get('id', skill.get('author_id', 'unknown'))})"
        )
    elif skill.get("author_id") or skill.get("authorId"):
        lines.append(f"Author: {skill.get('author_id') or skill.get('authorId')}")

    owner = skill.get("owner") or skill.get("container")
    if isinstance(owner, dict):
        owner_label = owner.get("name") or owner.get("type", "unknown")
        lines.append(f"Owner: {owner_label} ({owner.get('id', 'unknown')})")

    maintainers = skill.get("maintainers") or skill.get("maintainer_grants") or []
    if isinstance(maintainers, str):
        maintainers = [maintainers]
    if isinstance(maintainers, list):
        formatted_maintainers = [
            formatted
            for maintainer in maintainers
            if (formatted := _format_maintainer(maintainer)) is not None
        ]
        if formatted_maintainers:
            lines.append(f"Maintainers: {', '.join(formatted_maintainers)}")

    agents = (
        skill.get("supported_agents")
        or skill.get("supportedAgents")
        or skill.get("supported_runtimes")
        or skill.get("supportedRuntimes")
        or []
    )
    if isinstance(agents, str):
        agents = [agents]
    if agents:
        lines.append(f"Compatibility: {', '.join(str(agent) for agent in agents)}")

    team_text = team_line(entity_team(skill))
    if team_text:
        lines.append(team_text)

    tenant = skill.get("tenant")
    if isinstance(tenant, dict):
        lines.append(
            f"Organization: {tenant.get('name', 'Unknown')} ({tenant.get('id', skill.get('tenant_id', 'unknown'))})"
        )
    elif skill.get("tenant_id"):
        lines.append(f"Organization: {skill.get('tenant_id')}")

    forked_from = skill.get("forked_from") or skill.get("forkedFrom")
    if isinstance(forked_from, dict):
        forked_author = forked_from.get("author", {})
        author_name = (
            forked_author.get("name", "Unknown")
            if isinstance(forked_author, dict)
            else "Unknown"
        )
        lines.append(
            f"Forked from: {forked_from.get('name', 'Unknown')} by {author_name}"
        )

    if skill.get("is_active") is False:
        lines.append("Status: Inactive")

    if skill.get("updated_at") or skill.get("updatedAt"):
        lines.append(
            f"Updated: {_format_date(skill.get('updated_at') or skill.get('updatedAt'))}"
        )

    if show_content and skill.get("content"):
        lines.append("")
        lines.append("**Content:**")
        lines.append(str(skill.get("content") or ""))

    return "\n".join(lines)


def _format_library_skill(
    skill: Dict[str, Any],
    *,
    header: Optional[str] = None,
    show_content: bool = False,
) -> str:
    """Render the editable document without lifecycle or release internals."""
    lines: List[str] = []
    if header:
        lines.extend([header, ""])

    lines.extend(
        [
            f"**{skill.get('name') or 'Untitled'}**",
            f"ID: {skill.get('id') or 'N/A'}",
            f"Scope: {skill.get('scope') or 'unknown'}",
        ]
    )

    if skill.get("category"):
        lines.append(f"Category: {skill['category']}")

    revision = skill.get("revision")
    revision_data = revision if isinstance(revision, Mapping) else {}
    revision_id = (
        revision_data.get("id")
        or revision_data.get("revision_id")
        or revision_data.get("revisionId")
        or skill.get("revision_id")
        or skill.get("revisionId")
    )
    revision_version = revision_data.get("version") or skill.get("version")
    if revision_id:
        lines.append(f"Revision: {revision_id}")
    if revision_version:
        lines.append(f"Version: {revision_version}")

    owner = skill.get("owner") or skill.get("container") or skill.get("author")
    if isinstance(owner, Mapping):
        owner_label = owner.get("name") or owner.get("id") or "unknown"
        owner_id = owner.get("id")
        owner_suffix = f" ({owner_id})" if owner_id and owner_id != owner_label else ""
        lines.append(f"Owner: {owner_label}{owner_suffix}")
    elif isinstance(owner, str) and owner:
        lines.append(f"Owner: {owner}")

    updated_at = skill.get("updated_at") or skill.get("updatedAt")
    if updated_at:
        lines.append(f"Updated: {updated_at}")
    if skill.get("description"):
        lines.append(f"Description: {skill['description']}")

    if show_content:
        lines.extend(["", "**Content:**", str(skill.get("content") or "")])

    return "\n".join(lines)


def _format_library_revision(revision: Dict[str, Any]) -> str:
    """Render only the information needed to choose a revision to restore."""
    revision_id = (
        revision.get("id")
        or revision.get("revision_id")
        or revision.get("revisionId")
        or "N/A"
    )
    lines = [f"Revision: {revision_id}"]
    if revision.get("version"):
        lines.append(f"Version: {revision['version']}")

    author = revision.get("author")
    if isinstance(author, Mapping):
        author_label = author.get("name") or author.get("email") or author.get("id")
        author_id = author.get("id")
        if author_label:
            author_suffix = (
                f" ({author_id})" if author_id and author_id != author_label else ""
            )
            lines.append(f"Author: {author_label}{author_suffix}")
    elif revision.get("author_name") or revision.get("author_id"):
        lines.append(
            f"Author: {revision.get('author_name') or revision.get('author_id')}"
        )

    created_at = (
        revision.get("created_at")
        or revision.get("createdAt")
        or revision.get("updated_at")
        or revision.get("updatedAt")
    )
    if created_at:
        lines.append(f"Date: {created_at}")
    return "\n".join(lines)


def _format_skill_grant(
    grant: Dict[str, Any],
    *,
    header: Optional[str] = None,
) -> str:
    """Render explicit editor-grant metadata without inventing local policy."""
    lines: List[str] = []
    if header:
        lines.extend([header, ""])
    subject = grant.get("subject_id") or grant.get("user_id") or "N/A"
    container = grant.get("container_id") or grant.get("skill_id") or "N/A"
    lines.extend(
        [
            f"Grant: {grant.get('id', 'N/A')}",
            f"Subject: {subject}",
            f"Container: {container}",
            f"Role: {grant.get('role', 'editor')}",
            f"Elevated action: {grant.get('elevated_action', 'skills:manage')}",
        ]
    )
    if grant.get("granted_by"):
        lines.append(f"Granted by: {grant['granted_by']}")
    granted_at = grant.get("granted_at") or grant.get("created_at")
    if granted_at:
        lines.append(f"Granted at: {_format_date(str(granted_at))}")
    if grant.get("revoked_by"):
        lines.append(f"Revoked by: {grant['revoked_by']}")
    if grant.get("revoked_at"):
        lines.append(f"Revoked at: {_format_date(str(grant['revoked_at']))}")
    if grant.get("code"):
        lines.append(f"Authorization code: {grant['code']}")
    return "\n".join(lines)


def _format_skill_submission(
    submission: Dict[str, Any],
    *,
    header: Optional[str] = None,
) -> str:
    """Format review metadata without implying approval or publication."""
    lines: List[str] = []
    if header:
        lines.extend([header, ""])
    status = submission.get("status", "pending")
    # A pending submission moves its linked revision to in_review; keep both
    # concepts explicit instead of presenting pending as publication.
    lines.extend(
        [
            f"📝 Submission: {submission.get('submission_id', 'N/A')}",
            f"Skill: {submission.get('skill_id', 'N/A')}",
            f"Scope: {submission.get('scope', 'unknown')}",
            f"Lifecycle: {'in_review' if status == 'pending' else status}",
            f"Submission status: {status}",
            f"Revision: {submission.get('revision_id', 'N/A')}",
            f"Release: {submission.get('version', 'N/A')}",
            f"Author: {submission.get('author_id', 'N/A')}",
            f"Submitter: {submission.get('submitter_id', 'N/A')}",
            f"Owner: {submission.get('owner_id', 'N/A')}",
            f"Organization: {submission.get('tenant_id', 'N/A')}",
        ]
    )
    team_text = team_line(entity_team(submission))
    if team_text:
        lines.append(team_text)
    if submission.get("content_digest"):
        lines.append(f"Digest: {submission['content_digest']}")
    if submission.get("submitted_at"):
        lines.append(f"Submitted: {_format_date(str(submission['submitted_at']))}")
    if submission.get("decided_at"):
        lines.append(f"Decided: {_format_date(str(submission['decided_at']))}")
    if submission.get("decided_by"):
        lines.append(f"Decided by: {submission['decided_by']}")
    if submission.get("decision_comment"):
        lines.append(f"Decision comment: {submission['decision_comment']}")
    elif submission.get("comment"):
        lines.append(f"Comment: {submission['comment']}")
    return "\n".join(lines)


def _format_skill_decision(
    decision: Dict[str, Any],
    *,
    header: Optional[str] = None,
) -> str:
    """Format a recorded submission decision with its full audit trail.

    The release identity is the approved SkillRevision.id; a rejection never
    implies a release and renders it explicitly as not released.
    """
    lines: List[str] = []
    if header:
        lines.extend([header, ""])
    submission = decision.get("submission")
    submission_scope = (
        submission.get("scope") if isinstance(submission, Mapping) else None
    ) or decision.get("scope")
    lines.extend(
        [
            f"📝 Submission: {decision.get('submission_id', 'N/A')}",
            f"Skill: {decision.get('skill_id', 'N/A')}",
            f"Scope: {submission_scope or 'unknown'}",
            f"Result: {decision.get('result', 'N/A')}",
            f"Decision: {decision.get('decision', 'N/A')}",
            f"Author: {decision.get('author_id', 'N/A')}",
            f"Decided by: {decision.get('decider_id', 'N/A')}",
        ]
    )
    if decision.get("decided_at"):
        lines.append(f"Decided: {_format_date(str(decision['decided_at']))}")
    if decision.get("comment"):
        lines.append(f"Comment: {decision['comment']}")
    lines.append(f"Revision: {decision.get('revision_id', 'N/A')}")
    release = decision.get("release")
    if isinstance(release, Mapping):
        release_id = release.get("release_id") or decision.get("release_id")
        lines.append(f"Release: {release.get('version', 'N/A')} ({release_id})")
        if release.get("published_at"):
            lines.append(f"Published: {_format_date(str(release['published_at']))}")
    else:
        lines.append("Release: not released")
    return "\n".join(lines)


def _format_skill(
    skill: Dict[str, Any],
    *,
    header: Optional[str] = None,
    show_content: bool = False,
) -> str:
    """Backward-compatible name for the internal skill formatter."""
    return _format_internal_skill(skill, header=header, show_content=show_content)


def _format_skill_release(
    release: Dict[str, Any], *, header: Optional[str] = None, show_content: bool = False
) -> str:
    """Render API-provided release data without creating a second identity."""
    release_id = (
        release.get("release_id") or release.get("revision_id") or release.get("id")
    )
    digest = (
        release.get("content_hash")
        or release.get("content_digest")
        or release.get("digest")
    )
    author = release.get("author_id") or release.get("created_by")
    status = release.get("lifecycle_status") or release.get("status")
    lines = [header, ""] if header else []
    lines.extend(
        [
            f"Release ID: {release_id or 'N/A'}",
            f"Skill: {release.get('skill_id', 'N/A')}",
            f"Version: {release.get('version', 'N/A')}",
            f"Status: {status or 'N/A'}",
            f"Content hash: {digest or 'N/A'}",
            f"Author: {author or 'N/A'}",
        ]
    )
    has_canonical_hash = "canonical_hash" in release or "canonicalHash" in release
    canonical_hash = (
        release.get("canonical_hash")
        if "canonical_hash" in release
        else release.get("canonicalHash")
    )
    if has_canonical_hash and canonical_hash is None:
        lines.extend(
            [
                "Canonical package hash: artifact unavailable",
                "Package origin: artifact unavailable",
                "License: artifact unavailable",
                "Compatibility: artifact unavailable",
            ]
        )
    else:
        if canonical_hash:
            lines.append(f"Canonical package hash: {canonical_hash}")
        origin = release.get("origin")
        if isinstance(origin, Mapping):
            lines.append(f"Package origin: {dict(origin)}")
        elif "origin" in release and origin is None:
            lines.append("Package origin: explicitly absent")
        if release.get("license"):
            lines.append(f"License: {release['license']}")
        elif "license" in release and release.get("license") is None:
            lines.append("License: explicitly absent")
        compatibility = release.get("compatibility")
        if isinstance(compatibility, Mapping):
            lines.append(f"Compatibility: {dict(compatibility)}")
        elif "compatibility" in release and compatibility is None:
            lines.append("Compatibility: explicitly absent")
    container = release.get("container")
    if isinstance(container, Mapping):
        lines.append(
            f"Container: {container.get('type', 'unknown')} ({container.get('id', 'unknown')})"
        )
    if release.get("changelog"):
        lines.append(f"Changelog: {release['changelog']}")
    reason = (
        release.get("reason")
        or release.get("deprecation_reason")
        or release.get("revocation_reason")
    )
    if reason:
        lines.append(f"Reason: {reason}")
    reason_at = (
        release.get("reason_at")
        or release.get("revoked_at")
        or release.get("deprecated_at")
    )
    if reason_at:
        lines.append(f"Reason timestamp: {reason_at}")
    released_at = release.get("published_at") or release.get("created_at")
    if released_at:
        lines.append(f"Date: {released_at}")
    if show_content and release.get("content"):
        lines.extend(["", str(release["content"])])
    return "\n".join(lines)


def _format_skill_compatibility(
    decision: Dict[str, Any], *, header: Optional[str] = None
) -> str:
    """Render an API decision verbatim; MCP never derives runtime policy."""
    lines = [header, ""] if header else []
    lines.extend(
        [
            f"State: {decision.get('state', 'unknown')}",
            f"Distribution: {'allowed' if decision.get('allowed') is True else 'blocked'}",
            f"Runtime: {decision.get('runtime', 'N/A')}",
            f"Contract version: {decision.get('contract_version', 'N/A')}",
            f"Release: {decision.get('release_id', 'N/A')}",
            f"Canonical hash: {decision.get('canonical_hash', 'N/A')}",
        ]
    )
    adapter = decision.get("adapter")
    adapter_version = decision.get("adapter_version")
    lines.append(
        f"Adapter: {adapter or 'Unavailable'}{f' ({adapter_version})' if adapter_version else ''}"
    )
    limitations = decision.get("limitations")
    if isinstance(limitations, list):
        lines.extend(f"Limitation: {limitation}" for limitation in limitations)
    if decision.get("code"):
        lines.append(f"Code: {decision['code']}")
    if decision.get("diagnostic"):
        lines.append(f"Diagnostic: {decision['diagnostic']}")
    return "\n".join(lines)


def _format_skill_distribution(
    distribution: Dict[str, Any], *, header: Optional[str] = None
) -> str:
    """Render the API logical-ledger result without claiming a local install."""
    # The API owns status, evidence, ownership, and conflict decisions; this
    # formatter only renders the returned DistributionResult.
    distribution = dict(distribution)
    lines = [header, ""] if header else []
    status = distribution.get("status", "N/A")
    operation_id = distribution.get("operationId") or distribution.get(
        "distributionId", "N/A"
    )
    lines.extend(
        [
            f"Result: {status}",
            f"Operation type: {distribution.get('operation', 'install')}",
            f"Ledger status: {distribution.get('ledgerStatus', 'N/A')}",
            f"Operation ID: {operation_id}",
            f"Distribution: {distribution.get('distributionId', 'N/A')}",
            f"Skill: {distribution.get('skillId', 'N/A')}",
            f"Release: {distribution.get('releaseId', 'N/A')}",
            f"Version: {distribution.get('version', 'N/A')}",
            f"Previous release: {distribution.get('previousReleaseId', 'N/A')}",
            f"Runtime: {distribution.get('runtime', 'N/A')}",
            f"Target: {distribution.get('target', 'N/A')}",
            f"Expected hash: {distribution.get('expectedHash', 'N/A')}",
            f"Content hash: {distribution.get('contentHash', distribution.get('expectedHash', 'N/A'))}",
            f"Base observed hash: {distribution.get('baseObservedHash', 'N/A')}",
            f"Observed hash: {distribution.get('observedHash', 'N/A')}",
            f"Idempotency key: {distribution.get('idempotencyKey', 'N/A')}",
        ]
    )
    evidence = distribution.get("evidence")
    if isinstance(evidence, Mapping):
        lines.extend(
            [
                f"Evidence runtime: {evidence.get('runtime', 'N/A')} ({evidence.get('runtimeVersion', 'N/A')})",
                f"Evidence hash: {evidence.get('observedHash', 'N/A')}",
                f"Evidence verified: {evidence.get('verifiedAt', 'N/A')}",
            ]
        )
        pi_package = evidence.get("piPackage")
        if isinstance(pi_package, Mapping):
            lines.extend(
                [
                    f"Pi package: {pi_package.get('packageSource', 'N/A')} ({pi_package.get('packageVersion', 'N/A')})",
                    f"Pi manifest digest: {pi_package.get('packageManifestDigest', 'N/A')}",
                    f"Pi content digest: {pi_package.get('packageContentDigest', 'N/A')}",
                    f"Pi layout: {pi_package.get('layoutIdentity', 'N/A')}",
                ]
            )
    audit = distribution.get("audit")
    if isinstance(audit, dict):
        lines.extend(
            [
                f"From release: {audit.get('fromReleaseId', distribution.get('previousReleaseId', 'N/A'))}",
                f"Target release: {audit.get('targetReleaseId', distribution.get('releaseId', 'N/A'))}",
                f"Audit actor: {audit.get('actorId', 'N/A')}",
                f"Audit source: {audit.get('source', 'N/A')}",
                f"Audit target: {audit.get('target', distribution.get('target', 'N/A'))}",
                f"Audit reason: {audit.get('reason', 'N/A')}",
                f"Audit timestamp: {audit.get('timestamp', 'N/A')}",
                f"Audit status: {audit.get('status', 'N/A')}",
            ]
        )
    elif distribution.get("origin") == "api:rollback":
        lines.extend(
            [
                f"From release: {distribution.get('previousReleaseId', 'N/A')}",
                f"Target release: {distribution.get('releaseId', 'N/A')}",
            ]
        )
    if "eligible" in distribution:
        lines.append(f"Eligibility: {distribution.get('eligible')}")
    if distribution.get("release_id"):
        lines.append(f"Eligibility release: {distribution['release_id']}")
    if "canonical_hash" in distribution:
        lines.append(
            f"Eligibility canonical hash: {distribution.get('canonical_hash')}"
        )
    integrity_status = distribution.get("integrity_status")
    if integrity_status:
        lines.append(f"Integrity status: {integrity_status}")
    reason_codes = distribution.get("reason_codes")
    if isinstance(reason_codes, list):
        lines.extend(f"Eligibility reason: {reason}" for reason in reason_codes)
    findings = distribution.get("findings")
    if isinstance(findings, list):
        for finding in findings:
            if isinstance(finding, Mapping):
                lines.append(
                    f"Finding: {finding.get('code', 'N/A')} ({finding.get('severity', 'N/A')})"
                )
    policy_reason = distribution.get("policyReason") or distribution.get(
        "policy_reason"
    )
    if policy_reason:
        lines.append(f"Policy reason: {policy_reason}")
    if distribution.get("actorId"):
        lines.append(f"Actor: {distribution['actorId']}")
    if distribution.get("origin"):
        lines.append(f"Origin: {distribution['origin']}")
    if distribution.get("requestedAt"):
        lines.append(f"Requested: {_format_date(str(distribution['requestedAt']))}")
    if distribution.get("appliedAt"):
        lines.append(
            f"Applied evidence recorded: {_format_date(str(distribution['appliedAt']))}"
        )
    if distribution.get("failedAt"):
        lines.append(f"Failed: {_format_date(str(distribution['failedAt']))}")
    if distribution.get("failureCode"):
        lines.append(f"Failure code: {distribution['failureCode']}")
    if distribution.get("diagnostic"):
        lines.append(f"Diagnostic: {distribution['diagnostic']}")
    if distribution.get("operation") == "export" and status == "pending":
        lines.append("Artifact export is pending; no Claude installation is claimed.")
    elif status == "pending":
        lines.append(
            "Pending: runtime confirmation is still required; no local installation is claimed."
        )
    if status in {"blocked", "policy_blocked"}:
        lines.append(
            "Blocked: the API did not authorize a physical action; no local action was taken."
        )
    return "\n".join(lines)


def _format_skill_lifecycle(
    transition: Dict[str, Any], *, header: Optional[str] = None
) -> str:
    lines = [header] if header else []
    if header:
        lines.append("")
    lines.extend(
        [
            f"Skill: {transition.get('skill_id', 'N/A')}",
            f"Transition: {transition.get('previous_state', 'published')} → {transition.get('state', 'N/A')}",
            f"Actor: {transition.get('actor_id', 'N/A')}",
            f"Resource: {transition.get('resource', 'N/A')}",
            f"Reason: {transition.get('reason', 'N/A')}",
            f"Timestamp: {transition.get('timestamp', 'N/A')}",
        ]
    )
    return "\n".join(lines)


def _format_skill_resolution(resolution: Dict[str, Any]) -> str:
    selected = resolution.get("selected")
    lines = [
        "🧭 **Skill resolution**",
        f"Rule: {resolution.get('rule', 'team > organization > personal')}",
        f"Reason: {resolution.get('reason', 'No reason provided')}",
        f"Conflict: {'yes' if resolution.get('conflict') else 'no'}",
    ]
    if selected:
        lines.extend(["", _format_skill(selected, header="Selected")])
    else:
        lines.append("Selected: none")
    candidates = resolution.get("candidates") or []
    lines.append(f"Candidates: {len(candidates)}")
    return "\n".join(lines)


def _render_export_content(
    *, name: str, description: str, content: str, format: str
) -> str:
    normalized = (format or "").strip().lower()

    if normalized == "cursor":
        return (
            "---\n"
            f"description: {description}\n"
            "globs: \n"
            "alwaysApply: true\n"
            "---\n\n"
            f"{content}"
        )

    if normalized in {"raw", "markdown", ""}:
        return content

    fixed_headers = {
        "windsurf": "Windsurf Rules",
        "cline": "Cline Rules",
        "roo": "Roo Code Rules",
        "codex": "Codex Instructions",
        "aider": "Aider Conventions",
        "continue": "Continue Rules",
        "kiro": "Kiro Rules",
        "void": "Void Rules",
        "droid": "Droid Rules",
        "gemini": "Gemini Rules",
        "kilo": "Kilo Code Rules",
        "trae": "Trae Rules",
        "antigravity": "Antigravity Rules",
        "opencode": "OpenCode Instructions",
    }
    if normalized in fixed_headers:
        return f"# {fixed_headers[normalized]}\n\n{content}"

    if normalized in {"claude", "copilot"}:
        return f"# {name}\n\n{content}"

    return content


def _export_skill_format(skill: Dict[str, Any], format: str) -> str:
    name = str(skill.get("name") or "Untitled")
    description = str(skill.get("description") or "")
    content = str(skill.get("content") or "")
    return _render_export_content(
        name=name, description=description, content=content, format=format
    )


def _export_skills_merged_format(skills: List[Dict[str, Any]], format: str) -> str:
    merged_content = "\n\n---\n\n".join(
        str(skill.get("content") or "") for skill in skills
    )
    count = len(skills)
    name = f"Merged Skills ({count})"
    description = f"Merged export of {count} skills"
    return _render_export_content(
        name=name,
        description=description,
        content=merged_content,
        format=format,
    )


__all__ = [
    "_format_library_revision",
    "_format_library_skill",
    "_format_internal_skill",
    "_format_skill_decision",
    "_format_skill_grant",
    "_format_skill_submission",
    "_format_skill",
    "_format_skill_resolution",
    "_format_skill_lifecycle",
    "_format_skill_distribution",
    "_format_skill_release",
    "_export_skill_format",
    "_export_skills_merged_format",
]
