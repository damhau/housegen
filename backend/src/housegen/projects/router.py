from __future__ import annotations

import io
import json
import logging
import secrets
import shutil
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import Annotated

import anyio
from fastapi import APIRouter, File, Form, Query, Request, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from PIL import Image, ImageOps
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession
from sse_starlette.sse import EventSourceResponse
from starlette.background import BackgroundTask

from housegen.accounts.dependencies import ApiCaller, CurrentAccess
from housegen.agent import pipeline
from housegen.agent.estimate import Estimate, Kind, estimate
from housegen.agent.run_settings import ResolvedRunSettings, RunSettings, resolve
from housegen.agent.schemas import Critique
from housegen.core.config import get_settings
from housegen.core.db import DbSession
from housegen.core.exceptions import ConflictError, InvalidInputError, NotFoundError
from housegen.jobs import pictures as job_pictures
from housegen.jobs.manager import job_manager
from housegen.limits import service as limits
from housegen.projects import archive, crud
from housegen.projects.export import scene_assets, write_scene_zip
from housegen.projects.models import ChatMessage, Job, Project
from housegen.projects.schemas import (
    ChatMessageOut,
    GenerateRequest,
    IntakeOut,
    JobEventOut,
    JobOut,
    LiteralValueOut,
    PhotoOut,
    PlanDocumentOut,
    PointOut,
    ProjectOut,
    ProjectSummaryOut,
    RestyleRequest,
    SceneFileOut,
    SceneFilesOut,
    SceneVersionOut,
    ShareOut,
    ShareRequest,
    VersionStyleOut,
    questions_of,
)
from housegen.projects.storage import ProjectStorage
from housegen.projects.style import STYLES, Style, read_style, style_state
from housegen.render.kits import kit_dir, kit_with, requested_kit, viewer_kit

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/projects", tags=["projects"])

SIDES = {"north", "south", "east", "west", "other"}
MAX_PHOTO_PX = 1600  # phone photos are 4000 px; the model never needs more than this


def _store_photo(raw: bytes, path: Path) -> None:
    # the original feeds inspect_image crops; the working copy is what goes in every LLM call
    orig = path.parent / "orig" / path.name
    orig.parent.mkdir(parents=True, exist_ok=True)
    orig.write_bytes(raw)
    """Normalise an upload: apply EXIF rotation, cap the long side, save as JPEG."""
    img = ImageOps.exif_transpose(Image.open(io.BytesIO(raw)))
    assert img is not None
    img = img.convert("RGB")
    img.thumbnail((MAX_PHOTO_PX, MAX_PHOTO_PX), Image.Resampling.LANCZOS)
    img.save(path, "JPEG", quality=88, optimize=True)


def _run_settings(project: Project) -> RunSettings:
    return RunSettings.model_validate(project.settings) if project.settings else RunSettings()


def _project_out(project: Project) -> ProjectOut:
    st = ProjectStorage(project.id)
    stored = _run_settings(project)
    return ProjectOut(
        id=project.id,
        name=project.name,
        status=project.status,
        created_at=project.created_at,
        plans=[
            PlanDocumentOut(
                id=d.id,
                number=d.number,
                label=d.label,
                original_name=d.original_name,
                pages=d.pages,
                pages_total=d.pages_total if d.pages_total is not None else d.pages,
                page_urls=[st.plan_page_url(d.number, i + 1) for i in range(d.pages)],
                created_at=d.created_at,
            )
            for d in project.plans
        ],
        plan_pages=project.plan_pages,
        current_version=project.current_version,
        brief=project.brief,
        intake=IntakeOut.model_validate_json(project.intake_json) if project.intake_json else None,
        settings=stored,
        effective_settings=resolve(get_settings(), stored),
        photos=[
            PhotoOut(
                id=p.id, side=p.side, original_name=p.original_name, url=st.photo_url(p.filename)
            )
            for p in project.photos
        ],
        versions=[
            SceneVersionOut(
                id=v.id,
                number=v.number,
                kind=v.kind,
                label=v.label,
                summary=v.summary,
                critic_score=v.critic_score,
                critique=Critique.model_validate_json(v.critique_json) if v.critique_json else None,
                suggestions=json.loads(v.suggestions_json) if v.suggestions_json else [],
                questions=[q.question for q in questions_of(v.questions_json)],
                question_details=questions_of(v.questions_json),
                created_at=v.created_at,
                scene_url=st.scene_url(v.number),
                render_urls=st.render_urls(v.number),
                kit=st.version_kit(v.number),
                style=read_style(st.versions_dir / str(v.number)),
            )
            for v in project.versions
        ],
        scene_url=st.scene_url(),
        plan_page_urls=[
            st.plan_page_url(d.number, i + 1) for d in project.plans for i in range(d.pages)
        ],
        share=_share_out(project),
    )


def _share_out(project: Project) -> ShareOut | None:
    if not project.share_token:
        return None
    return ShareOut(
        token=project.share_token,
        url=f"/s/{project.share_token}",
        version=project.share_version,
    )


@router.get("")
async def list_projects(session: DbSession, caller: ApiCaller) -> list[ProjectSummaryOut]:
    """The projects of the organisation the caller works in (every organisation's for the
    read-only token)."""
    projects = await crud.list_projects(session, caller.organisation_id)
    jobs = await crud.active_job_kinds(session)
    saved = await crud.latest_version_times(session)
    out = []
    for p in projects:
        st = ProjectStorage(p.id)
        renders = st.render_urls(p.current_version) if p.current_version else {}
        out.append(
            ProjectSummaryOut(
                id=p.id,
                name=p.name,
                status=p.status,
                created_at=p.created_at,
                updated_at=saved.get(p.id, p.created_at),
                current_version=p.current_version,
                thumbnail_url=renders.get("aerial") or next(iter(renders.values()), None),
                job=jobs.get(p.id),
            )
        )
    return out


def _is_pdf(upload: UploadFile) -> bool:
    return upload.content_type in ("application/pdf", "application/x-pdf") or (
        upload.filename or ""
    ).lower().endswith(".pdf")


async def _add_plan(
    session: DbSession, project: Project, st: ProjectStorage, upload: UploadFile, label: str
) -> None:
    """Store one plan document under plans/<n>/ and rasterise its sheets (#10)."""
    if not _is_pdf(upload):
        raise InvalidInputError(f"'{upload.filename}' is not a PDF")
    n = st.next_plan_document()
    st.plan_dir(n).mkdir(parents=True, exist_ok=True)
    st.plan_pdf(n).write_bytes(await upload.read())
    try:
        pages, total = await anyio.to_thread.run_sync(st.rasterize_plan, n)
    except Exception as e:
        logger.exception("projects.plan.rasterize_failed", extra={"project_id": project.id})
        shutil.rmtree(st.plan_dir(n), ignore_errors=True)
        raise InvalidInputError(f"could not read the PDF '{upload.filename}': {e}") from e
    await crud.add_plan_document(
        session, project, n, label, upload.filename or "", pages, pages_total=total
    )


@router.post("", status_code=201)
async def create_project(
    session: DbSession,
    access: CurrentAccess,
    name: Annotated[str, Form(min_length=1, max_length=200)],
    # one or more PDF plan sets (the 1935 original, the 2024 survey…), with an optional label
    # each, same order. Plain lists with an empty default (not `| None`): the generated
    # client only knows how to put an array of files in the multipart body
    plans: Annotated[list[UploadFile], File(description="PDF plan set(s)")],
    plan_labels: Annotated[
        list[str], Form(description="label per plan document, same order (optional)")
    ] = [],  # noqa: B006
    photos: Annotated[
        list[UploadFile],
        File(description="photos of the house (optional: without any, the plans are read first)"),
    ] = [],  # noqa: B006
    sides: Annotated[
        list[str],
        Form(description="side per photo, same order: north|south|east|west|other"),
    ] = [],  # noqa: B006
    notes: Annotated[
        str,
        Form(
            max_length=4000,
            description="what the files cannot say: changes since the plan, materials, colours",
        ),
    ] = "",
    settings: Annotated[
        str,
        Form(
            max_length=2000,
            description="the project's run settings from the start, RunSettings as JSON (optional)",
        ),
    ] = "",
) -> ProjectOut:
    if not plans:
        raise InvalidInputError("at least one PDF plan set is required")
    try:
        run_settings = RunSettings.model_validate_json(settings) if settings else RunSettings()
    except ValidationError as e:
        raise InvalidInputError(f"invalid run settings: {e.errors()[0]['msg']}") from e
    for up in plans:
        if not _is_pdf(up):
            raise InvalidInputError(f"'{up.filename}' is not a PDF")
    if plan_labels and len(plan_labels) != len(plans):
        raise InvalidInputError("one label per plan document (or none)")
    if len(photos) != len(sides):
        raise InvalidInputError("one side label per photo is required")
    for s in sides:
        if s not in SIDES:
            raise InvalidInputError(f"invalid side '{s}'")
    labelled = [s for s in sides if s != "other"]
    if len(labelled) != len(set(labelled)):
        raise InvalidInputError("each façade side may only be given once")

    logger.info(
        "projects.create.requested", extra={"photos": len(photos), "notes": len(notes.strip())}
    )
    project = await crud.create_project(
        session,
        name,
        brief=notes.strip() or None,
        settings=run_settings.model_dump(exclude_none=True) or None,
        organisation_id=access.organisation.id,
    )
    st = ProjectStorage(project.id)
    st.ensure()
    for i, (photo, side) in enumerate(zip(photos, sides, strict=True)):
        if not (photo.content_type or "").startswith("image/"):
            raise InvalidInputError(f"'{photo.filename}' is not an image")
        filename = f"{side}{'' if side != 'other' else i}.jpg"
        raw = await photo.read()
        try:
            await anyio.to_thread.run_sync(_store_photo, raw, st.photos_dir / filename)
        except Exception as e:
            logger.exception("projects.photo.store_failed", extra={"name": photo.filename})
            raise InvalidInputError(f"could not read the photo '{photo.filename}': {e}") from e
        await crud.add_photo(session, project, side, filename, photo.filename or filename)
    try:
        for k, up in enumerate(plans):
            await _add_plan(session, project, st, up, plan_labels[k] if plan_labels else "")
    except InvalidInputError:
        await session.rollback()
        shutil.rmtree(st.root, ignore_errors=True)
        raise
    st.init_scene_from_template()
    await session.commit()
    await session.refresh(project)
    logger.info(
        "projects.create.succeeded", extra={"project_id": project.id, "pages": project.plan_pages}
    )
    return _project_out(project)


@router.post("/import", status_code=201)
async def import_project(
    session: DbSession,
    access: CurrentAccess,
    # a list for the generated client, as in create_project
    archives: Annotated[list[UploadFile], File(description="one project archive", max_length=1)],
) -> ProjectOut:
    """A new project from an archive (`GET /projects/{id}/archive`), in the caller's organisation."""
    archive_file = archives[0]
    limit = get_settings().IMPORT_MAX_MB * 1024 * 1024
    if (archive_file.size or 0) > limit:
        raise InvalidInputError(f"the archive is larger than {get_settings().IMPORT_MAX_MB} MB")
    folder, text = await anyio.to_thread.run_sync(
        archive.unpack_archive, archive_file.file, limit * 2
    )
    project_id: str | None = None
    try:
        project = await archive.add_project(session, folder, text, access.organisation.id)
        project_id = project.id
        await session.refresh(project)
        # what the pages will show, built before anything is kept: a manifest that cannot be shown
        # is refused here
        out = _project_out(project)
        for job in await crud.list_jobs(session, project.id):
            JobOut.model_validate(job)
        for message in await crud.list_chat(session, project.id):
            _chat_out(message, ProjectStorage(project.id))
        await session.commit()
    except BaseException as e:
        await session.rollback()
        shutil.rmtree(folder, ignore_errors=True)
        if project_id:
            shutil.rmtree(ProjectStorage(project_id).root, ignore_errors=True)
        if isinstance(e, (ValueError, TypeError, KeyError, AttributeError)):
            logger.warning("projects.import.refused", extra={"error": str(e)[:300]})
            raise InvalidInputError("the archive's manifest does not describe a project") from e
        raise
    logger.info(
        "projects.import.succeeded",
        extra={"project_id": project_id, "versions": len(out.versions)},
    )
    return out


@router.get("/{project_id}")
async def get_project(session: DbSession, project_id: str) -> ProjectOut:
    return _project_out(await crud.get_project(session, project_id))


@router.post("/{project_id}/plans", status_code=201)
async def add_plan_document(
    session: DbSession,
    project_id: str,
    plan: Annotated[UploadFile, File(description="PDF plan set")],
    label: Annotated[str, Form(max_length=200)] = "",
) -> ProjectOut:
    """Add a plan document later (the extension drawings, a survey). The next run sees it;
    when documents disagree the builder trusts the most recent one for today's state."""
    project = await crud.get_project(session, project_id)
    st = ProjectStorage(project_id)
    st.ensure()
    await _add_plan(session, project, st, plan, label)
    await session.commit()
    await session.refresh(project)
    return _project_out(project)


@router.delete("/{project_id}", status_code=204)
async def delete_project(session: DbSession, project_id: str) -> None:
    project = await crud.get_project(session, project_id)
    if await crud.active_job(session, project_id):
        raise ConflictError("a job is running for this project")
    await crud.delete_project(session, project)
    await session.commit()
    shutil.rmtree(ProjectStorage(project_id).root, ignore_errors=True)


async def _start_job(
    session: DbSession,
    project_id: str,
    kind: str,
    request_text: str = "",
    photos: list[UploadFile] | None = None,
    keep_photos: bool = True,
    point: dict[str, object] | None = None,
    options: dict[str, str] | None = None,
) -> Job:
    project = await crud.get_project(session, project_id)
    if kind == "chat":
        # the conversation goes on while the builder works (#35): one answer at a time
        if await crud.active_job(session, project_id, ("chat",)):
            raise ConflictError("wait for the answer to your last message")
    elif await crud.active_job(session, project_id, pipeline.SCENE_KINDS):
        raise ConflictError("a job is already running for this project")
    # the job runs with a snapshot of the project's settings taken now (#18)
    resolved = resolve(get_settings(), _run_settings(project), kind)
    async with limits.admission(session, project.organisation_id, kind) as admitted:
        job = await crud.create_job(
            session, project_id, kind, request_text, settings=resolved.model_dump(), options=options
        )
        admitted.record(job)
        # photos attached to a modification request (#8): stored like uploads, named after the
        # job, given to the builder and the verifier as ground truth for this request and,
        # unless the user opted out, kept as project extras for every later pass
        attachments: list[str] = []
        st = ProjectStorage(project_id)
        for i, photo in enumerate(photos or [], 1):
            if not (photo.content_type or "").startswith("image/"):
                raise InvalidInputError(f"'{photo.filename}' is not an image")
            filename = f"modify-{job.id}-{i}.jpg"
            raw = await photo.read()
            try:
                await anyio.to_thread.run_sync(_store_photo, raw, st.photos_dir / filename)
            except Exception as e:
                logger.exception("projects.photo.store_failed", extra={"name": photo.filename})
                raise InvalidInputError(f"could not read the photo '{photo.filename}': {e}") from e
            attachments.append(filename)
            if keep_photos:
                await crud.add_photo(
                    session, project, "other", filename, photo.filename or filename
                )
        if attachments:
            await crud.update_job(session, job.id, attachments=attachments)
        if request_text:
            # the request is the user's turn of the conversation (a modification, or the
            # answers to the intake's questions that start a build)
            await crud.add_chat_message(
                session, project_id, "user", request_text, job.id,
                attachments=attachments, point=point,
            )  # fmt: skip
        await session.commit()
    job_manager.submit(job.id, project_id, pipeline.JOB_BODIES[kind])
    logger.info(
        "jobs.started", extra={"job_id": job.id, "kind": kind, "attachments": len(attachments)}
    )
    return job


@router.post("/{project_id}/share")
async def share_project(
    session: DbSession, project_id: str, body: ShareRequest | None = None
) -> ShareOut:
    """Create (or return) the read-only public link of the project (#24). Optionally pin a
    version; sharing again with another version keeps the same token and re-pins it."""
    project = await crud.get_project(session, project_id)
    version = body.version if body else None
    if version is not None:
        await crud.get_version(session, project_id, version)
    token = project.share_token or secrets.token_urlsafe(24)
    await crud.set_share(session, project_id, token, version)
    await session.commit()
    logger.info("projects.shared", extra={"project_id": project_id, "version": version})
    return ShareOut(token=token, url=f"/s/{token}", version=version)


@router.delete("/{project_id}/share", status_code=204)
async def revoke_share(session: DbSession, project_id: str) -> None:
    """Revoke the public link: the URL stops working immediately."""
    await crud.get_project(session, project_id)
    await crud.set_share(session, project_id, None)
    await session.commit()
    logger.info("projects.share_revoked", extra={"project_id": project_id})


@router.patch("/{project_id}/settings")
async def update_settings(session: DbSession, project_id: str, body: RunSettings) -> ProjectOut:
    """Set the project's run settings (model, effort, critic rounds, step budget, in-loop
    render quality). Unset fields keep the .env defaults. A running job is not affected: it
    took its snapshot at start."""
    project = await crud.get_project(session, project_id)
    stored = body.model_dump(exclude_none=True)
    await crud.set_project_settings(session, project_id, stored or None)
    await session.commit()
    await session.refresh(project)
    logger.info("projects.settings", extra={"project_id": project_id, "settings": stored})
    return _project_out(project)


@router.get("/{project_id}/settings/effective")
async def effective_settings(session: DbSession, project_id: str) -> ResolvedRunSettings:
    """What a run started now would use (the stored settings over the .env defaults, effort
    values mapped onto the provider)."""
    project = await crud.get_project(session, project_id)
    return resolve(get_settings(), _run_settings(project))


@router.get("/{project_id}/estimate")
async def run_estimate(session: DbSession, project_id: str, kind: Kind = "generate") -> Estimate:
    """Rough duration and cost of the next run of `kind`, from this project's finished runs
    of that kind (or a typical profile before the first) and the price table."""
    project = await crud.get_project(session, project_id)
    jobs = await crud.list_jobs(session, project_id)
    settings = resolve(get_settings(), _run_settings(project), kind)
    return estimate(get_settings(), settings, kind, jobs)


@router.post("/{project_id}/intake", status_code=202)
async def intake(session: DbSession, project_id: str) -> JobOut:
    """Read the plan set before building (projects without photos): what the house is as
    drawn, which sheet is what, and the questions the drawings cannot answer."""
    project = await crud.get_project(session, project_id)
    if project.plan_pages == 0:
        raise InvalidInputError("the plan set has no sheets to read")
    return JobOut.model_validate(await _start_job(session, project_id, "intake"))


@router.post("/{project_id}/generate", status_code=202)
async def generate(
    session: DbSession, project_id: str, body: GenerateRequest | None = None
) -> JobOut:
    """Build from scratch. The optional body carries the owner's answers to the intake's
    questions (and any notes): they are added to the project's brief for this and every
    later pass, and shown as the request that started the build."""
    text = body.as_text() if body else ""
    if text:
        project = await crud.get_project(session, project_id)
        await crud.set_brief(
            session, project_id, "\n\n".join(x for x in (project.brief or "", text) if x.strip())
        )
    return JobOut.model_validate(await _start_job(session, project_id, "generate", text))


@router.post("/{project_id}/modify", status_code=202)
async def modify(
    session: DbSession,
    project_id: str,
    message: Annotated[str, Form(max_length=4000)] = "",
    photos: Annotated[
        list[UploadFile],
        File(
            description="photos of the detail to change (optional): ground truth for this request"
        ),
    ] = [],  # noqa: B006
    keep: Annotated[
        bool,
        Form(description="also keep the attached photos as reference photos of the project"),
    ] = True,
    apply_review_of: Annotated[
        int | None,
        Form(
            description="also apply the stored review findings of this version (the current one) "
            "in the same request, before the message"
        ),
    ] = None,
) -> JobOut:
    """Ask for a change, optionally with photographs of the detail to change, and optionally
    together with the review findings of the current version: one request, one job."""
    project = await crud.get_project(session, project_id)
    if project.current_version == 0:
        raise ConflictError("generate the scene before modifying it")
    if len(photos) > 12:
        raise InvalidInputError("at most 12 photos per request")
    text = message.strip()
    if apply_review_of is not None:
        review = await _review_request(session, project, apply_review_of)
        text = f"{review}\n\nAlso:\n{text}" if text else review
    if not text:
        raise InvalidInputError("say what to change, or apply a review")
    return JobOut.model_validate(
        await _start_job(session, project_id, "modify", text, photos, keep)
    )


@router.post("/{project_id}/chat", status_code=202)
async def chat_turn(
    session: DbSession,
    project_id: str,
    message: Annotated[str, Form(max_length=4000)] = "",
    photos: Annotated[
        list[UploadFile],
        File(description="photos of the detail to change or ask about (optional)"),
    ] = [],  # noqa: B006
    keep: Annotated[
        bool,
        Form(description="also keep the attached photos as reference photos of the project"),
    ] = True,
    apply_review_of: Annotated[
        int | None,
        Form(description="also apply the stored review findings of this version (the current one)"),
    ] = None,
    point: Annotated[
        str | None,
        Form(description="what the owner pointed at in the viewer: PointOut as JSON (optional)"),
    ] = None,
) -> JobOut:
    """One message of the conversation (#35): the assistant answers, asks back, makes a small
    change itself, or hands a bigger one to the builder (now, or once the running job ends).
    It may be sent while the builder works; one answer at a time."""
    project = await crud.get_project(session, project_id)
    if project.current_version == 0:
        raise ConflictError("generate the scene before talking about it")
    if len(photos) > 12:
        raise InvalidInputError("at most 12 photos per message")
    text = message.strip()
    if apply_review_of is not None:
        review = await _review_request(session, project, apply_review_of)
        text = f"{review}\n\nAlso:\n{text}" if text else review
    if not text:
        raise InvalidInputError("say something, or apply a review")
    pointed = None
    if point:
        try:
            pointed = PointOut.model_validate_json(point).model_dump(exclude_none=True)
        except ValueError as e:
            raise InvalidInputError(f"invalid point: {e}") from e
    return JobOut.model_validate(
        await _start_job(session, project_id, "chat", text, photos, keep, point=pointed)
    )


@router.post("/{project_id}/interior", status_code=202)
async def interior(
    session: DbSession,
    project_id: str,
    message: Annotated[
        str,
        Form(
            max_length=4000,
            description="what to furnish and how (optional): which floor or flat, a use per room",
        ),
    ] = "",
    style: Annotated[
        Style | None,
        Form(
            description="the house style, kept in src/style.js (default: the house's own, else "
            "scandinavian)"
        ),
    ] = None,
    kit: Annotated[
        str | None,
        Form(
            description="a listed renderer snapshot to build and draw with instead of the default "
            "(test runs of a renderer the viewer does not show by default yet)"
        ),
    ] = None,
) -> JobOut:
    """Build the interior of the current scene from the floor plans: rooms, partitions, doors,
    furniture and lights, checked against the plan sheets (#33), in the house style (#101)."""
    project = await crud.get_project(session, project_id)
    if project.current_version == 0:
        raise ConflictError("generate the exterior before the interior")
    if kit:
        requested_kit(kit, "interior.js")
    if style and not (kit_dir(kit or kit_with("interior.js")) / "styles.js").exists():
        raise InvalidInputError(f"renderer '{kit or kit_with('interior.js')}' has no styles")
    options = {k: v for k, v in (("style", style), ("kit", kit)) if v}
    return JobOut.model_validate(
        await _start_job(session, project_id, "interior", message.strip(), options=options)
    )


async def _review_request(session: AsyncSession, project: Project, number: int) -> str:
    """The modification text that applies the stored review findings of `number` (the current
    version: findings apply to the current scene)."""
    if number != project.current_version:
        raise ConflictError("restore this version first: findings apply to the current scene")
    v = await crud.get_version(session, project.id, number)
    if not v.critique_json:
        raise InvalidInputError("this version has no review findings")
    critique = Critique.model_validate_json(v.critique_json)
    if not critique.issues:
        raise InvalidInputError("the review found nothing to fix")
    return (
        f"Apply the findings of the independent review of version {number} "
        f"(score {critique.overall_score}/100). Fix every point below, most impactful first, "
        "verify with renders from the same sides, and keep everything else as it is.\n\n"
        + critique.as_builder_feedback()
    )


@router.post("/{project_id}/versions/{number}/fix", status_code=202)
async def fix_version(session: DbSession, project_id: str, number: int) -> JobOut:
    """Send the stored review findings of a version to the builder as a modification."""
    project = await crud.get_project(session, project_id)
    text = await _review_request(session, project, number)
    return JobOut.model_validate(await _start_job(session, project_id, "modify", text))


@router.get("/{project_id}/jobs")
async def list_jobs(session: DbSession, project_id: str) -> list[JobOut]:
    await crud.get_project(session, project_id)
    return [JobOut.model_validate(j) for j in await crud.list_jobs(session, project_id)]


@router.get("/{project_id}/jobs/{job_id}")
async def get_job(session: DbSession, project_id: str, job_id: str) -> JobOut:
    job = await crud.get_job(session, job_id)
    if job.project_id != project_id:
        raise NotFoundError("job not found")
    return JobOut.model_validate(job)


@router.post("/{project_id}/jobs/{job_id}/cancel", status_code=202)
async def cancel_job(session: DbSession, project_id: str, job_id: str) -> JobOut:
    """Stop a running job. It ends `cancelled` (never resumed); the scene working copy keeps
    what the builder had written so far, restore a version to discard it."""
    job = await crud.get_job(session, job_id)
    if job.project_id != project_id:
        raise NotFoundError("job not found")
    if job.status == "waiting":
        # a change asked while another job ran (#35): it never starts
        await crud.update_job(session, job_id, status="cancelled")
        await session.commit()
        await session.refresh(job)
        return JobOut.model_validate(job)
    if not job_manager.cancel(job_id):
        raise ConflictError("the job is not running")
    logger.info("jobs.cancel", extra={"job_id": job_id, "project_id": project_id})
    return JobOut.model_validate(job)


@router.get("/{project_id}/jobs/{job_id}/events")
async def job_events(
    session: DbSession, project_id: str, job_id: str, after: int = 0
) -> list[JobEventOut]:
    job = await crud.get_job(session, job_id)
    if job.project_id != project_id:
        raise NotFoundError("job not found")
    events = [
        {
            "seq": e.seq,
            "type": e.type,
            "payload": json.loads(e.payload_json),
            "created_at": e.created_at,
        }
        for e in await crud.list_job_events(session, job_id)
    ]
    return [
        JobEventOut.model_validate(e)
        for e in job_pictures.readable(ProjectStorage(project_id), events)
        if e["seq"] > after
    ]


@router.get(
    "/{project_id}/jobs/{job_id}/stream", response_class=StreamingResponse, include_in_schema=False
)
async def job_stream(
    request: Request,
    session: DbSession,
    project_id: str,
    job_id: str,
    after: Annotated[int, Query()] = 0,
) -> EventSourceResponse:
    job = await crud.get_job(session, job_id)
    if job.project_id != project_id:
        raise NotFoundError("job not found")

    st = ProjectStorage(project_id)

    async def gen() -> AsyncIterator[dict[str, str]]:
        async for ev in job_manager.stream(
            job_id, after, replayed=partial(job_pictures.readable, st)
        ):
            if await request.is_disconnected():
                break
            msg = {"event": ev["type"], "data": json.dumps(ev, default=str)}
            if not ev.get("transient"):
                msg["id"] = str(ev["seq"])
            yield msg
        yield {"event": "end", "data": "{}"}

    return EventSourceResponse(gen())


def _chat_out(m: ChatMessage, st: ProjectStorage) -> ChatMessageOut:
    return ChatMessageOut(
        id=m.id,
        role=m.role,
        content=m.content,
        job_id=m.job_id,
        version_number=m.version_number,
        attachments=[st.photo_url(f) for f in m.attachments],
        point=PointOut.model_validate(m.point) if m.point else None,
        pictures=m.pictures,
        created_at=m.created_at,
    )


@router.get("/{project_id}/chat")
async def chat_history(session: DbSession, project_id: str) -> list[ChatMessageOut]:
    await crud.get_project(session, project_id)
    st = ProjectStorage(project_id)
    return [_chat_out(m, st) for m in await crud.list_chat(session, project_id)]


@router.post("/{project_id}/versions/{number}/restore")
async def restore_version(session: DbSession, project_id: str, number: int) -> ProjectOut:
    project = await crud.get_project(session, project_id)
    if await crud.active_job(session, project_id, pipeline.SCENE_KINDS):
        raise ConflictError("a job is running for this project")
    n = await pipeline.restore_to(session, project_id, number)
    await session.commit()
    await session.refresh(project)
    logger.info("versions.restored", extra={"project_id": project_id, "from": number, "to": n})
    return _project_out(project)


def _version_style(project_id: str, number: int) -> VersionStyleOut:
    st = ProjectStorage(project_id)
    vdir = st.versions_dir / str(number)
    interior = pipeline.has_interior(vdir)
    kit = st.version_kit(number) or kit_with("interior.js")
    try:
        styled = (kit_dir(kit) / "styles.js").exists()
    except KeyError:
        styled = False
    state = style_state(vdir, interior, styled)
    return VersionStyleOut(
        version=number,
        interior=interior,
        style=state.style,
        styles=list(STYLES),
        restylable=state.reason is None,
        reason=state.reason,
        literals=[
            LiteralValueOut(file=v.file, line=v.line, role=v.role, text=v.text)
            for v in state.literals[:20]
        ],
        literal_count=len(state.literals),
    )


@router.get("/{project_id}/versions/{number}/style")
async def version_style(session: DbSession, project_id: str, number: int) -> VersionStyleOut:
    """A version's house style (#101), and whether a Restyle can switch it with no run: why not,
    with the pieces that name their own finish."""
    await crud.get_version(session, project_id, number)
    return _version_style(project_id, number)


@router.post("/{project_id}/versions/{number}/restyle")
async def restyle_version(
    session: DbSession, project_id: str, number: int, body: RestyleRequest
) -> ProjectOut:
    """Save a version in another house style as a new version, with no run (#101, #75): the same
    rooms and pieces, the style's finishes, fittings, textiles and decor. Restore undoes it."""
    project = await crud.get_project(session, project_id)
    await crud.get_version(session, project_id, number)
    if await crud.active_job(session, project_id, pipeline.SCENE_KINDS):
        raise ConflictError("a job is running for this project")
    state = _version_style(project_id, number)
    if state.reason:
        raise ConflictError(state.reason)
    if state.style == body.style:
        raise InvalidInputError(f"version {number} is already {body.style}")
    n = await pipeline.restyle_to(session, project_id, number, body.style)
    await session.commit()
    await session.refresh(project)
    logger.info(
        "versions.restyled",
        extra={"project_id": project_id, "from": number, "to": n, "style": body.style},
    )
    return _project_out(project)


@router.post("/{project_id}/versions/{number}/clear-interior")
async def clear_interior(session: DbSession, project_id: str, number: int) -> ProjectOut:
    """Save a furnished version without its interior as a new version, with no run (#118): the outside
    stays as it is, exterior changes made since the furnishing included. Restore undoes it."""
    project = await crud.get_project(session, project_id)
    await crud.get_version(session, project_id, number)
    if await crud.active_job(session, project_id, pipeline.SCENE_KINDS):
        raise ConflictError("a job is running for this project")
    if not pipeline.has_interior(ProjectStorage(project_id).versions_dir / str(number)):
        raise InvalidInputError(f"version {number} has no interior")
    n = await pipeline.clear_interior_to(session, project_id, number)
    await session.commit()
    await session.refresh(project)
    logger.info(
        "versions.interior_cleared", extra={"project_id": project_id, "from": number, "to": n}
    )
    return _project_out(project)


@router.get("/{project_id}/files")
async def scene_files(
    session: DbSession, project_id: str, version: int | None = None
) -> SceneFilesOut:
    project = await crud.get_project(session, project_id)
    st = ProjectStorage(project_id)
    if version is not None:
        await crud.get_version(session, project_id, version)
    files = st.scene_files(version)
    return SceneFilesOut(
        version=version or project.current_version,
        files=[SceneFileOut(path=k, content=v) for k, v in files.items()],
    )


@router.get("/{project_id}/export", response_class=FileResponse, include_in_schema=False)
async def export_zip(
    session: DbSession, project_id: str, version: int | None = None
) -> FileResponse:
    """Zip of a self-contained scene (page, modules, the viewer's renderer, three.js, the models and
    textures this house uses) that runs from any static server. Waits for a load of the scene."""
    project = await crud.get_project(session, project_id)
    st = ProjectStorage(project_id)
    base = st.scene_dir if version is None else st.versions_dir / str(version)
    if not base.exists():
        raise NotFoundError("version not found")
    kit = viewer_kit()
    assets = await scene_assets(st, version, kit)
    path = await anyio.to_thread.run_sync(write_scene_zip, st, version, kit, assets)
    return FileResponse(
        path,
        media_type="application/zip",
        filename=f"{project.name.replace(' ', '_')}-v{version or project.current_version}.zip",
        background=BackgroundTask(path.unlink, missing_ok=True),
    )


@router.get("/{project_id}/archive", response_class=FileResponse, include_in_schema=False)
async def archive_zip(session: DbSession, project_id: str) -> FileResponse:
    """The whole project as one file `POST /projects/import` reads, here or on another server (#34)."""
    project = await crud.get_project(session, project_id)
    manifest = archive.manifest_of(
        project,
        await crud.list_jobs(session, project_id),
        await crud.list_chat(session, project_id),
        datetime.now(UTC),
    )
    path = await anyio.to_thread.run_sync(
        archive.write_archive, ProjectStorage(project_id), manifest
    )
    return FileResponse(
        path,
        media_type="application/zip",
        filename=f"{project.name.replace(' ', '_')}.housegen.zip",
        background=BackgroundTask(path.unlink, missing_ok=True),
    )
