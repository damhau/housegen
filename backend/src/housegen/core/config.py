import secrets
from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

_BACKEND_ROOT = Path(__file__).resolve().parents[3]
_REPO_ROOT = _BACKEND_ROOT.parent
# what this process's own renderer presents when no RENDER_SERVICE_TOKEN is set (never leaves it)
_PROCESS_TOKEN = secrets.token_urlsafe(32)
# a headless browser presents its token as this cookie (#105): a cookie stays on the host it was set
# for, where a header would also go to every other host the page loads from
TOKEN_COOKIE = "housegen_token"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    ENV: Literal["dev", "prod"] = "dev"
    # What is running: the image tag the workflow built ("1.2.3" on a v* tag, "sha-abc1234"
    # from main) and the full commit, baked into the image as env vars; "dev" outside it.
    APP_VERSION: str = "dev"
    APP_COMMIT: str = ""
    LOG_LEVEL: str = "INFO"
    HOST: str = "127.0.0.1"
    PORT: int = 8000

    # storage
    DATA_DIR: Path = _BACKEND_ROOT / "data"
    DATABASE_URL: str = ""  # defaults to sqlite file under DATA_DIR
    KIT_DIR: Path = _REPO_ROOT / "kit"
    # built frontend (Vite dist/) served from "/" by this process; unset in dev (Vite dev server)
    STATIC_DIR: Path | None = None

    # LLM
    LLM_PROVIDER: Literal["anthropic", "openai"] = "anthropic"
    ANTHROPIC_API_KEY: str | None = None
    OPENAI_API_KEY: str | None = None
    OPENAI_BASE_URL: str | None = None  # any OpenAI-compatible endpoint
    # Model per role. Defaults depend on provider (see resolve_model).
    BUILDER_MODEL: str | None = None
    CRITIC_MODEL: str | None = None
    # Per-turn output cap. Reasoning tokens count against it on the OpenAI Responses API,
    # so keep it generous; streaming means there is no timeout reason to keep it small.
    LLM_MAX_TOKENS: int = 96000
    # Reasoning effort per role. The builder designs (xhigh, like the reference Astra run);
    # the critic compares pictures by eye (medium: at high it paced itself against the output
    # cap and tried to measure renders). OpenAI: none…xhigh; Anthropic: low…max.
    BUILDER_EFFORT: Literal["none", "minimal", "low", "medium", "high", "xhigh", "max"] = "xhigh"
    CRITIC_EFFORT: Literal["none", "minimal", "low", "medium", "high", "xhigh", "max"] = "medium"
    # the conversation's turn (#35): answers, asks back, makes a small change itself or hands a
    # big one to the builder; seconds per answer, a small change in well under a minute
    CHAT_EFFORT: Literal["none", "minimal", "low", "medium", "high", "xhigh", "max"] = "medium"
    # the most a modification thinks, whatever the project builds with
    EDIT_EFFORT: Literal["none", "minimal", "low", "medium", "high", "xhigh", "max"] = "medium"
    LLM_TIMEOUT_S: float = 600.0
    # USD per million tokens, by model: input (uncached), cached input (cache read), output;
    # optional cache_write. Seeded from public list prices (#13); override in .env with a JSON
    # object, e.g. MODEL_PRICES='{"gpt-6-astra": {"input": 2, "cached": 0.2, "output": 12}}'.
    # Models not listed cost 0 in the estimates (the summary then says "no price").
    MODEL_PRICES: dict[str, dict[str, float]] = Field(
        default_factory=lambda: {
            # Anthropic list prices (2026-11) per MTok. Conversations write the cache with the
            # 1-hour TTL (2x input); one-off calls with the 5-minute one (1.25x), rarer.
            "claude-fable-5-2": {"input": 8.0, "cached": 0.2, "output": 40.0, "cache_write": 16.0},
            "claude-opus-5-5": {"input": 4.0, "cached": 0.2, "output": 20.0, "cache_write": 8.0},
            "claude-opus-5": {"input": 5.0, "cached": 0.5, "output": 25.0, "cache_write": 10.0},
            "claude-sonnet-5-5": {"input": 2.0, "cached": 0.1, "output": 10.0, "cache_write": 4.0},
            # OpenAI list price (developers.openai.com/api/docs/models/gpt-6.3-astra, 2026-12-27),
            # the cache written for 30 minutes
            "gpt-6.3-astra": {"input": 8.0, "cached": 0.4, "output": 40.0, "cache_write": 10.0},
            # OpenAI list price (developers.openai.com/api/docs/pricing, 2026-09-07):
            # $10 / $1 cached / $50 per MTok
            "gpt-6-astra": {"input": 10.0, "cached": 1.0, "output": 50.0},
        }
    )

    # agent loop
    BUILDER_MAX_STEPS: int = 60
    # a chat turn's steps at most: a small change is a read, a patch, a render, a check (#35);
    # one that needs more is handed to the builder
    CHAT_MAX_STEPS: int = 14
    # Old render screenshots are dropped from the builder's history only once a turn's prompt
    # exceeds this many tokens (0 = never). Rewriting history costs a prompt-cache miss on the
    # whole prefix (a full-price turn, often two), which outweighs the images it saves by an
    # order of magnitude (#5, measured 2026-09-12). gpt-6-astra takes 922k input tokens, but a
    # prompt over 272k bills the whole request at twice the input price: 240k leaves a turn's
    # growth of headroom under that step (#116).
    BUILDER_PRUNE_ABOVE_TOKENS: int = 240000
    # Claude runs: Opus 5.5, Fable 5.2 and Sonnet 5.5 take 1M tokens and a build peaks around
    # 250k, while a prune there also drops the thinking of every later turn (it is bound to the
    # history it was written in). Fable 5.2, 2026-11-12: two prunes rewrote 218k tokens into the
    # cache, $3.50 of $16. A 200k-window Claude model (Haiku 4.5…) needs the 200k value here.
    BUILDER_PRUNE_ABOVE_TOKENS_ANTHROPIC: int = 600000
    # After a prune, the next waits until the prompt has grown this much past what the prune left.
    # Pruning after every render once the text alone was over the threshold cost 11 full-price
    # turns of 41, $20 of a $33 Furnish (#116).
    BUILDER_PRUNE_MARGIN_TOKENS: int = 30000
    # independent critic rounds after the builder is done (0 disables the critic)
    CRITIC_MAX_ITERATIONS: int = 2
    CRITIC_SCORE_THRESHOLD: int = 80
    # A first build always gets one fix pass on the critic's findings (when it listed any and
    # the run has 2+ rounds), whatever the score: the same critic scored the same version 82 and
    # 78 twenty minutes apart (2026-09-12), so the threshold alone is a coin toss near 80, while
    # the findings were identical and get fixed in that pass (81 → 96 on Montelly-Astra).
    CRITIC_FIRST_FIX: bool = True
    # In-loop render quality (render_views without a quality, the run settings' default). High
    # since the GPU render service (2026-09-12): the builder sees the picture the saved version
    # gets, at a few seconds per call; medium was the software-rendering compromise.
    RENDER_QUALITY: Literal["low", "medium", "high"] = "high"
    RENDER_IMAGE_WIDTH: int = 1024
    RENDER_JPEG_QUALITY: int = 82
    # Sheets per plan document that are rasterised and shown to the intake and the builder (the
    # rest of the PDF is kept but unseen; the API and the plans panel say so). A real plan set
    # can run to 20-30 sheets; every sheet costs about 1-2.5k tokens per builder call (cached
    # after the first turn) and its PNG bytes on every call: ~0.3 MB for a CAD export, ~3.5 MB
    # for a scan, against request limits of a few tens of MB.
    PLAN_MAX_PAGES: int = 40
    PLAN_DPI: int = 150  # scanned sheets at 1:100 need this for dimension strings to stay legible

    # renderer
    IMPORT_MAX_MB: int = 1000  # a project archive (#34); twice that once unpacked
    RENDER_BASE_URL: str = ""  # defaults to http://HOST:PORT
    # The renderer snapshot (kit/versions/<name>) the build path draws with: the builder's
    # renders, the critic's pairs and the version pictures. Empty = the one pinned in
    # kit/versions/index.json. The viewer picks its own (the newest snapshot by default).
    RENDER_KIT: str = ""
    BROWSER_CHANNEL: str | None = Field(
        default="chrome", description="'chrome', 'msedge' or None for bundled chromium"
    )
    RENDER_WIDTH: int = 1280
    RENDER_HEIGHT: int = 800
    RENDER_TIMEOUT_MS: int = 30000  # page load
    # the scene's first frame: buildScene plus the shadow map, drawn in software on the server.
    # A planted scene at quality=high takes well over 30 s; a version render that runs out of
    # this budget is the "scene did not become ready" failure
    RENDER_READY_TIMEOUT_MS: int = 180000
    # ANGLE backend for WebGL. swiftshader = software (any machine, slow); gl-egl = the NVIDIA
    # driver through EGL, vulkan = its Vulkan ICD (a GPU with NVIDIA_DRIVER_CAPABILITIES=all).
    # The renderer logs what it got at browser start (render.browser.started gl=…).
    RENDER_ANGLE: Literal["swiftshader", "gl-egl", "gl", "vulkan"] = "swiftshader"

    # Scene pages kept open after a render, for the next one of the same files (#72): loading a
    # furnished house is 15-40 s of a call, a view of an open one under a second. Each holds a
    # whole house in memory; a page nothing asked for in RENDER_KEEP_S is closed. 0 = never kept.
    RENDER_KEEP_PAGES: int = 1
    RENDER_KEEP_S: float = 300.0

    # remote render service (housegen.render.service on a GPU box, e.g. deploy/cloudrun_render.sh).
    # Empty = render in this process. The service loads the scene from RENDER_BASE_URL, which
    # must then be reachable from there (the public URL of this app).
    RENDER_SERVICE_URL: str = ""
    RENDER_SERVICE_TOKEN: str = ""  # bearer token, the same value on both sides
    RENDER_SERVICE_TIMEOUT_S: float = 400.0  # one render call: page load + views, plus a cold start
    # when the service cannot be reached (down, cold-start timeout): render locally instead of
    # failing the job. Off = the call raises RenderError.
    RENDER_SERVICE_FALLBACK: bool = True

    # listing photos (#91): deploy/modal_photo.py. Empty = next to the render service
    # (RENDER_SERVICE_URL with housegen-render → housegen-photo), with RENDER_SERVICE_TOKEN.
    PHOTO_SERVICE_URL: str = ""
    PHOTO_SERVICE_TOKEN: str = ""
    LISTING_WIDTH: int = 3840
    LISTING_HEIGHT: int = 2160
    LISTING_SAMPLES: int = 512
    # #92: every distinct viewpoint of a room is previewed fully dressed and lit, a vision call
    # (the critic's model and effort) picks one, and only that one is shot at full size.
    # Off = the best-scored viewpoint, no previews and no LLM.
    LISTING_PICK: bool = True
    LISTING_PREVIEW_WIDTH: int = 1280
    LISTING_PREVIEW_HEIGHT: int = 720
    LISTING_PREVIEW_SAMPLES: int = 64
    LISTING_PARALLEL: int = 16  # photos and previews in flight at once, one GPU container each
    LISTING_SHOT_TIMEOUT_S: float = 2400.0  # one photo, cold start and queueing included
    # #93: the building from outside, in its surroundings (the project's context), the sun at a real date and
    # hour; every scored viewpoint is previewed and the editor keeps 2 to LISTING_EXTERIOR_MAX of them.
    LISTING_EXTERIORS: bool = True
    LISTING_EXTERIOR_MAX: int = 4

    # sign-in (#80, #104). A provider exists when its client id is set; deploy/auth_apps.sh creates
    # the apps and the values. The app refuses to start without one unless AUTH_DISABLED: one
    # implicit user in the default organisation (local dev, the tests).
    AUTH_DISABLED: bool = False
    AUTH_GOOGLE_CLIENT_ID: str = ""
    AUTH_GOOGLE_CLIENT_SECRET: str = ""
    AUTH_MICROSOFT_CLIENT_ID: str = ""
    AUTH_MICROSOFT_CLIENT_SECRET: str = ""
    # signs the session cookie; empty = a random one per process (sessions end at every restart)
    AUTH_SESSION_SECRET: str = ""
    # the administrator (#108) when the provider verified it; its first sign-in owns the default
    # organisation
    AUTH_ADMIN_EMAIL: str = ""
    # where the providers send the browser back (https://host, no path); empty = this request's
    # origin, from X-Forwarded-Proto/-Host behind a proxy
    AUTH_PUBLIC_URL: str = ""
    AUTH_SESSION_DAYS: int = 14
    AUTH_INVITATION_DAYS: int = 14
    # Claude's checks on a deployed app (#105): `Authorization: Bearer <token>` reads /api/v1/** and
    # /scenes/** of every organisation, GET and HEAD only. Empty = no such token.
    AUTH_READONLY_TOKEN: str = ""
    # Claude's jobs on dev (#112): `Authorization: Bearer <token>` reads like a member of one
    # organisation (its id) and writes only through the allow-list of accounts/agent.py. On only
    # when both are set.
    AUTH_AGENT_TOKEN: str = ""
    AUTH_AGENT_ORGANISATION: str = ""

    # invitation emails (#107) through Resend, on only when both are set (else: the link to copy).
    # EMAIL_FROM is an address of a domain verified in Resend: `housegen <housegen@example.ch>`.
    RESEND_API_KEY: str = ""
    EMAIL_FROM: str = ""
    # "Send again" on one invitation at most this often
    EMAIL_RESEND_AFTER_S: int = 60

    # spending limits per organisation (#107), each overridable per organisation (or lifted). A
    # chat turn runs beside the build it talks about (#35) and a listing shoot beside the scene's
    # jobs, so 3 at once lets a chat answer while two builds run; the busiest day on dev was 29
    # jobs (21 of them chat turns)
    LIMIT_CONCURRENT_JOBS: int = 3
    LIMIT_JOBS_PER_DAY: int = 30
    LIMIT_LISTING_USD_PER_MONTH: float = 40.0
    # what a listing shoot holds of the month's budget until its cost is known: no estimate exists
    # for a set, and the dearest one on dev cost $7.64 (7 photos, 33 previews)
    LISTING_ESTIMATE_USD: float = 8.0
    # the same for one room or the views from outside shot alone (#142): a preview cost about $0.11
    # and a photo $0.21 on dev (2026-11-12), so a room of 6 viewpoints about $0.90, the exteriors
    # (6 previews, up to 4 photos) about $1.50
    LISTING_ROOM_ESTIMATE_USD: float = 2.0

    @property
    def database_url(self) -> str:
        return self.DATABASE_URL or f"sqlite+aiosqlite:///{self.DATA_DIR / 'housegen.db'}"

    @property
    def projects_dir(self) -> Path:
        return self.DATA_DIR / "projects"

    @property
    def render_base_url(self) -> str:
        return self.RENDER_BASE_URL or f"http://{self.HOST}:{self.PORT}"

    @property
    def photo_service_url(self) -> str:
        if self.PHOTO_SERVICE_URL:
            return self.PHOTO_SERVICE_URL.rstrip("/")
        if "housegen-render-web" in self.RENDER_SERVICE_URL:
            return self.RENDER_SERVICE_URL.replace(
                "housegen-render-web", "housegen-photo-web"
            ).rstrip("/")
        return ""

    @property
    def photo_service_token(self) -> str:
        return self.PHOTO_SERVICE_TOKEN or self.RENDER_SERVICE_TOKEN

    @property
    def service_token(self) -> str:
        """What loads the app's scene pages without a session (#105): RENDER_SERVICE_TOKEN, which
        the Modal services share, else a token of this process for its own renderer."""
        return self.RENDER_SERVICE_TOKEN or _PROCESS_TOKEN

    @property
    def agent_token(self) -> str:
        """The agent token (#112) when it is on: it and its organisation are both set."""
        token = self.AUTH_AGENT_TOKEN.strip()
        return token if token and self.AUTH_AGENT_ORGANISATION.strip() else ""

    @property
    def agent_organisation(self) -> str:
        return self.AUTH_AGENT_ORGANISATION.strip()

    @property
    def email_enabled(self) -> bool:
        """Invitations go out by email: a Resend key and a sender are both set."""
        return bool(self.RESEND_API_KEY.strip() and self.EMAIL_FROM.strip())

    @property
    def page_token(self) -> str:
        """The token a headless browser of this process presents to the scene pages it loads: the
        service token, or the read-only one for a script run against a deployed app."""
        return self.RENDER_SERVICE_TOKEN or self.AUTH_READONLY_TOKEN or _PROCESS_TOKEN

    def price_for(self, model: str) -> dict[str, float] | None:
        """The price row of a model, matched by exact name then by the longest prefix
        ("gpt-6-astra-2026…"; "claude-opus-5-5-…" is not "claude-opus-5")."""
        if model in self.MODEL_PRICES:
            return self.MODEL_PRICES[model]
        prefixes = [name for name in self.MODEL_PRICES if model.startswith(name)]
        return self.MODEL_PRICES[max(prefixes, key=len)] if prefixes else None

    def prune_above_for(self, provider: str) -> int:
        """The builder's prune threshold for a provider's runs (0 = never)."""
        if provider == "anthropic":
            return self.BUILDER_PRUNE_ABOVE_TOKENS_ANTHROPIC
        return self.BUILDER_PRUNE_ABOVE_TOKENS

    def resolve_model(self, role: Literal["builder", "critic"]) -> str:
        explicit = {"builder": self.BUILDER_MODEL, "critic": self.CRITIC_MODEL}[role]
        if explicit:
            return explicit
        return "claude-opus-5" if self.LLM_PROVIDER == "anthropic" else "gpt-6-astra"


@lru_cache
def get_settings() -> Settings:
    return Settings()
