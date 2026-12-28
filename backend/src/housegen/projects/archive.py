"""A whole project in one file, and back (#34): its plans, photos, brief, versions with their reviews and
pictures, conversation and runs. Not the scene export (export.py), which only shows one version.

An archive comes from anywhere: what it says is validated, its files are only written where a project
keeps some, and no run it holds ever starts again.
"""

from __future__ import annotations

import json
import re
import shutil
import tempfile
import zipfile
from datetime import datetime
from pathlib import Path, PurePosixPath
from typing import Annotated, Any, BinaryIO

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from housegen.agent.run_settings import RunSettings
from housegen.core.config import get_settings
from housegen.core.exceptions import InvalidInputError
from housegen.projects.models import ChatMessage, Job, Photo, PlanDocument, Project, SceneVersion
from housegen.projects.storage import ProjectStorage
from housegen.render.kits import SEED_FILE, house_seed

FORMAT = 1
MANIFEST = "manifest.json"
FOLDERS = frozenset({"plans", "photos", "scene", "versions", "context"})
FINISHED = frozenset({"done", "failed", "cancelled"})
_HERE = "/scenes/@project/"  # the project's own addresses, without its id
_PACKED = {".jpg", ".jpeg", ".png", ".webp", ".pdf", ".glb", ".glbx"}
_MANIFEST_MAX = 64 * 1024 * 1024


def _json_text(value: str) -> str:
    json.loads(value)
    return value


def _bare_name(value: str) -> str:
    if not value or value.startswith(".") or re.search(r"[/\\\0]", value):
        raise ValueError("not a file name")
    return value


JsonText = Annotated[str, AfterValidator(_json_text)]
FileName = Annotated[str, Field(max_length=300), AfterValidator(_bare_name)]


class _Row(BaseModel):
    model_config = ConfigDict(from_attributes=True)


class PlanRow(_Row):
    number: int = Field(ge=1)
    label: str = Field(max_length=200)
    original_name: str = Field(max_length=300)
    pages: int = Field(ge=0)
    pages_total: int | None = None
    created_at: datetime


class PhotoRow(_Row):
    side: str = Field(pattern="^(north|south|east|west|other)$")
    filename: FileName
    original_name: str = Field(max_length=300)


class VersionRow(_Row):
    number: int = Field(ge=1)
    kind: str = Field(max_length=20)
    label: str = Field(max_length=200)
    summary: str
    critic_score: int | None = None
    critique_json: JsonText | None = None
    suggestions_json: JsonText | None = None
    questions_json: JsonText | None = None
    created_at: datetime


class JobRow(_Row):
    kind: str = Field(max_length=20)
    status: str = Field(max_length=20)
    request_text: str
    attachments_json: JsonText | None = None
    error: str | None = None
    result_version: int | None = None
    metrics_json: JsonText | None = None
    settings_json: JsonText | None = None
    options_json: JsonText | None = None
    created_at: datetime
    finished_at: datetime | None = None


class ChatRow(_Row):
    role: str = Field(pattern="^(user|assistant)$")
    content: str
    version_number: int | None = None
    attachments_json: JsonText | None = None
    point_json: JsonText | None = None
    pictures_json: JsonText | None = None
    created_at: datetime
    job: int | None = None  # its place in `jobs`


class ProjectRow(_Row):
    name: str = Field(min_length=1, max_length=200)
    brief: str | None = None
    intake_json: JsonText | None = None
    settings_json: JsonText | None = None
    report_json: JsonText | None = None
    plan_filename: str | None = Field(default=None, max_length=300)
    plan_pages: int = 0
    current_version: int = Field(ge=0)


class Manifest(BaseModel):
    format: int
    app_version: str = ""
    exported_at: datetime
    # what the house's furniture and decor are drawn from (#117): without it another id furnishes
    # the same scene with other pieces
    seed: str = Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")
    project: ProjectRow
    plans: list[PlanRow] = []
    photos: list[PhotoRow] = []
    versions: list[VersionRow] = []
    jobs: list[JobRow] = []
    chat: list[ChatRow] = []


def manifest_of(
    project: Project, jobs: list[Job], chat: list[ChatMessage], now: datetime
) -> Manifest:
    ordered = sorted(jobs, key=lambda j: j.created_at)
    place = {j.id: i for i, j in enumerate(ordered)}
    row = ProjectRow.model_validate(project)
    if row.intake_json:
        intake = json.loads(row.intake_json)
        intake["job_id"] = str(place.get(intake.get("job_id"), ""))
        row.intake_json = json.dumps(intake, ensure_ascii=False)
    messages = [ChatRow.model_validate(m) for m in chat]
    for m, r in zip(chat, messages, strict=True):
        r.job = place.get(m.job_id) if m.job_id else None
    return Manifest(
        format=FORMAT,
        app_version=get_settings().APP_VERSION,
        exported_at=now,
        seed=house_seed(project.id),
        project=row,
        plans=[PlanRow.model_validate(p) for p in project.plans],
        photos=[PhotoRow.model_validate(p) for p in project.photos],
        versions=[VersionRow.model_validate(v) for v in project.versions],
        jobs=[JobRow.model_validate(j) for j in ordered],
        chat=messages,
    )


def _project_files(st: ProjectStorage, current_version: int) -> list[Path]:
    """What a project keeps on disk, less what its runs leave behind. The working copy of a project
    with versions is its current version again: a running job is changing the one on disk."""
    out = []
    for p in sorted(st.root.rglob("*")):
        parts = p.relative_to(st.root).parts
        if parts[0] not in FOLDERS or any(x.startswith(".") for x in parts) or not p.is_file():
            continue
        if parts[0] == "scene" and (current_version or parts[1].startswith("renders")):
            continue
        if p.suffix != ".tmp":
            out.append(p)
    return out


def write_archive(st: ProjectStorage, manifest: Manifest) -> Path:
    """The archive, as a temporary file the caller deletes."""
    text = manifest.model_dump_json(indent=1).replace(f"/scenes/{st.project_id}/", _HERE)
    with tempfile.NamedTemporaryFile(prefix="housegen-archive-", suffix=".zip", delete=False) as f:
        out = Path(f.name)
    try:
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr(MANIFEST, text)
            for p in _project_files(st, manifest.project.current_version):
                how = zipfile.ZIP_STORED if p.suffix.lower() in _PACKED else zipfile.ZIP_DEFLATED
                z.write(p, f"files/{p.relative_to(st.root).as_posix()}", how)
    except BaseException:
        out.unlink(missing_ok=True)
        raise
    return out


def _read_manifest(z: zipfile.ZipFile) -> str:
    try:
        info = z.getinfo(MANIFEST)
    except KeyError:
        raise InvalidInputError(
            "this is not a project archive: it has no manifest.json (a scene export cannot be imported)"
        ) from None
    if info.file_size > _MANIFEST_MAX:
        raise InvalidInputError("the archive's manifest is too large")
    with z.open(info) as f:
        raw = f.read(_MANIFEST_MAX + 1)
    try:
        found = json.loads(raw)
        version = found["format"]
    except (ValueError, KeyError, TypeError):
        raise InvalidInputError("the archive's manifest cannot be read") from None
    if not isinstance(version, int) or not 1 <= version <= FORMAT:
        raise InvalidInputError(
            f"this archive has format {version}, this version of housegen reads up to {FORMAT}"
        )
    return raw.decode("utf-8")


def _target(name: str) -> PurePosixPath:
    """Where an entry goes in the project's folder; refuses one that would leave it."""
    path = PurePosixPath(name)
    parts = path.parts
    if (
        "\\" in name
        or "\0" in name
        or path.is_absolute()
        or len(parts) < 3
        or parts[0] != "files"
        or parts[1] not in FOLDERS
        or any(p.startswith(".") for p in parts)
    ):
        raise InvalidInputError(f"the archive holds a file a project does not have: {name[:120]!r}")
    return PurePosixPath(*parts[1:])


def _unpack(z: zipfile.ZipFile, dst: Path, limit: int) -> None:
    left = limit
    for info in z.infolist():
        if info.filename == MANIFEST or info.is_dir():
            continue
        to = dst / _target(info.filename)
        to.parent.mkdir(parents=True, exist_ok=True)
        with z.open(info) as src, to.open("wb") as out:
            while chunk := src.read(1 << 20):
                left -= len(chunk)
                if left < 0:
                    raise InvalidInputError(
                        f"the archive unpacks to more than {limit // 1024 // 1024} MB"
                    )
                out.write(chunk)


def _check_files(m: Manifest, root: Path) -> None:
    numbers = [v.number for v in m.versions]
    if len(set(numbers)) != len(numbers) or len({p.number for p in m.plans}) != len(m.plans):
        raise InvalidInputError("the archive names a version or a plan set twice")
    if m.project.current_version and m.project.current_version not in numbers:
        raise InvalidInputError("the archive does not hold the project's current version")
    wanted = [f"plans/{p.number}/plan.pdf" for p in m.plans]
    wanted += [f"photos/{p.filename}" for p in m.photos]
    wanted += [f"versions/{n}/{f}" for n in numbers for f in ("index.html", "src/scene.js")]
    if missing := [w for w in wanted if not (root / w).is_file()]:
        raise InvalidInputError(f"the archive misses {missing[0]}")


def unpack_archive(source: BinaryIO, limit: int) -> tuple[Path, str]:
    """The archive's files in a new folder next to the projects, and its checked manifest. The caller
    moves or deletes the folder; nothing is left when the archive is refused."""
    projects = get_settings().projects_dir
    projects.mkdir(parents=True, exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix=".import-", dir=projects))
    try:
        with zipfile.ZipFile(source) as z:
            text = _read_manifest(z)
            manifest = Manifest.model_validate_json(text)
            _unpack(z, folder, limit)
        _check_files(manifest, folder)
        (folder / SEED_FILE).write_text(manifest.seed, encoding="utf-8")
        folder.chmod(0o755)
    except BaseException as e:
        shutil.rmtree(folder, ignore_errors=True)
        if isinstance(e, ValidationError):
            first = e.errors()[0]
            where = ".".join(str(x) for x in first["loc"])
            raise InvalidInputError(
                f"the archive's manifest is wrong: {where}: {first['msg']}"
            ) from e
        if isinstance(e, (zipfile.BadZipFile, NotImplementedError, EOFError, RuntimeError)):
            raise InvalidInputError("this file is not a zip archive that can be read") from e
        raise
    return folder, text


def _columns(row: _Row, *skip: str) -> dict[str, Any]:
    return row.model_dump(exclude=set(skip))


async def add_project(
    session: AsyncSession, folder: Path, text: str, organisation_id: str
) -> Project:
    """The project of an unpacked archive, with new ids, its files moved to its own folder. The caller
    commits, or deletes the folder it was moved to."""
    seen = Manifest.model_validate_json(text)
    if seen.project.settings_json:
        RunSettings.model_validate_json(seen.project.settings_json)
    ready = seen.project.current_version > 0
    project = Project(
        **_columns(seen.project),
        status="ready" if ready else "new",
        organisation_id=organisation_id,
    )
    session.add(project)
    await session.flush()
    m = Manifest.model_validate_json(text.replace(_HERE, f"/scenes/{project.id}/"))
    session.add_all(PlanDocument(project_id=project.id, **_columns(p)) for p in m.plans)
    session.add_all(Photo(project_id=project.id, **_columns(p)) for p in m.photos)
    session.add_all(SceneVersion(project_id=project.id, **_columns(v)) for v in m.versions)
    jobs = []
    for r in m.jobs:
        # an unfinished one would be resumed at the next start, on this server's account
        status = r.status if r.status in FINISHED else "cancelled"
        jobs.append(Job(project_id=project.id, status=status, **_columns(r, "status")))
    session.add_all(jobs)
    await session.flush()

    def job_id(place: int | None) -> str | None:
        return jobs[place].id if place is not None and 0 <= place < len(jobs) else None

    session.add_all(
        ChatMessage(project_id=project.id, job_id=job_id(c.job), **_columns(c, "job"))
        for c in m.chat
    )
    if m.project.intake_json:
        intake = json.loads(m.project.intake_json)
        place = str(intake.get("job_id") or "")
        intake["job_id"] = job_id(int(place) if place.isdigit() else None) or ""
        project.intake_json = json.dumps(intake, ensure_ascii=False)
    await session.flush()
    st = ProjectStorage(project.id)
    folder.rename(st.root)  # noqa: ASYNC240 — a rename in the same folder
    st.ensure()
    if ready:
        st.restore(project.current_version)
    else:
        st.init_scene_from_template()
    return project
