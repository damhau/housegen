import { useEffect, useMemo, useRef, useState } from "react"
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router"
import { useQueryClient } from "@tanstack/react-query"
import { Check, Download, Link2, Loader2, Play, RefreshCw, Settings2, Sofa, Square, Trash2, Unlink, X } from "lucide-react"
import {
  getChatHistoryQueryKey,
  getGetProjectQueryKey,
  getListJobsQueryKey,
  getListProjectsQueryKey,
  useCancelJob,
  useChatHistory,
  useChatTurn,
  useDeleteProject,
  useGenerate,
  useInterior,
  useGetProject,
  useIntake,
  useListJobs,
  useRestoreVersion,
  useFixVersion,
  useRunEstimate,
  useShareProject,
  useRevokeShare,
} from "@/api/endpoints/projects/projects"
import type { IntakeAnswer, PointOut } from "@/api/model"
import { type Action, ActionBar } from "@/components/ActionBar"
import { BuildingPlaceholder } from "@/components/BuildingPlaceholder"
import { CodePanel } from "@/components/CodePanel"
import { ComparePanel } from "@/components/ComparePanel"
import { ConversationPanel } from "@/components/ConversationPanel"
import { FurnishDialog } from "@/components/FurnishDialog"
import { FURNISH_AGAIN_MESSAGE, StylePicker } from "@/components/StylePicker"
import type { HouseStyle } from "@/lib/styles"
import { ListingPanel } from "@/components/ListingPanel"
import { PlansPanel } from "@/components/PlansPanel"
import { fmtUsd } from "@/components/RunSummaryCard"
import { SceneViewer } from "@/components/SceneViewer"
import { SettingsSheet } from "@/components/SettingsSheet"
import { VersionList } from "@/components/VersionList"
import { useJobStream } from "@/hooks/useJobStream"
import { cn, errorMessage, parseIso } from "@/lib/utils"
import { StatusBadge } from "@/routes/index"

export const Route = createFileRoute("/projects/$projectId")({ component: ProjectPage })

type Tab = "conversation" | "compare" | "plans" | "versions" | "listing" | "code"

/** "m:ss" since an ISO timestamp, ticking every second; null when no timestamp. */
function useElapsed(sinceIso: string | null) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!sinceIso) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [sinceIso])
  if (!sinceIso) return null
  const s = Math.max(0, Math.floor((now - parseIso(sinceIso).getTime()) / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`
}

/**
 * "Server is restarting, reconnecting…": true once the job stream has been broken, or the
 * page's queries have been failing, for more than a few seconds; false again on the next
 * successful event or response.
 */
function useReconnecting(disconnectedSince: number | null, failures: number) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (disconnectedSince === null && failures === 0) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [disconnectedSince, failures])
  if (failures >= 2) return true
  return disconnectedSince !== null && now - disconnectedSince > 5000
}

function ProjectPage() {
  const { projectId } = Route.useParams()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const project = useGetProject(projectId)
  const jobs = useListJobs(projectId)
  // a listing job only reads a saved version (#91): the page's scene logic never follows it
  const sceneJobs = useMemo(() => jobs.data?.filter((j) => j.kind !== "listing"), [jobs.data])
  const listingJobs = useMemo(() => jobs.data?.filter((j) => j.kind === "listing") ?? [], [jobs.data])
  const chat = useChatHistory(projectId)
  const generate = useGenerate()
  const intake = useIntake()
  const cancel = useCancelJob()
  const chatTurn = useChatTurn()
  const furnish = useInterior()
  const restore = useRestoreVersion()
  const fix = useFixVersion()
  const del = useDeleteProject()
  const share = useShareProject()
  const revoke = useRevokeShare()
  const [copied, setCopied] = useState(false)

  const [tab, setTab] = useState<Tab>("conversation")
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // the Furnish dialog: closed, or open with the request and style it starts from
  const [furnishOpen, setFurnishOpen] = useState<{ message: string; style: HouseStyle | null } | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  // what the owner pointed at in the viewer, sent with the next message (#35)
  const [point, setPoint] = useState<PointOut | null>(null)

  // the job to follow: the most recent one that is still running (or interrupted by a server
  // restart: it resumes with the same id), else the most recent one at all
  const activeJob = useMemo(
    () => sceneJobs?.find((j) => j.status === "running" || j.status === "queued" || j.status === "interrupted") ?? null,
    [sceneJobs],
  )
  const latestJob = sceneJobs?.[0] ?? null
  const followed = activeJob ?? latestJob
  // the conversation goes on while the builder works (#35): only a turn waiting for its answer
  // holds the composer
  const isRunning = (s: string) => s === "running" || s === "queued" || s === "interrupted"
  const chatRunning = sceneJobs?.some((j) => j.kind === "chat" && isRunning(j.status)) ?? false
  const building = sceneJobs?.some((j) => j.kind !== "chat" && isRunning(j.status)) ?? false

  // a conversation's turn reloads the viewer only when it saved a version (its `version` event
  // does that): an answer leaves the scene, and the owner's view of it, alone (#35)
  const followedKind = useRef<string | null>(null)
  followedKind.current = followed?.kind ?? null
  // the version the job saved is on screen and nothing was written since: its end changes nothing there
  const versionShown = useRef(false)
  const refreshAll = (reload = followedKind.current !== "chat") => {
    void qc.invalidateQueries({ queryKey: getGetProjectQueryKey(projectId) })
    void qc.invalidateQueries({ queryKey: getListJobsQueryKey(projectId) })
    void qc.invalidateQueries({ queryKey: getChatHistoryQueryKey(projectId) })
    void qc.invalidateQueries({ queryKey: getListProjectsQueryKey() })
    if (reload) setReloadKey((k) => k + 1)
  }
  const idle = activeJob === null
  const genEstimate = useRunEstimate(projectId, { kind: "generate" }, { query: { enabled: idle, staleTime: 60_000 } })
  const modEstimate = useRunEstimate(projectId, { kind: "modify" }, { query: { enabled: idle, staleTime: 60_000 } })
  const intEstimate = useRunEstimate(projectId, { kind: "interior" }, { query: { enabled: idle, staleTime: 60_000 } })
  const { events, live, progress, liveText, liveThought, disconnectedSince } = useJobStream(projectId, followed?.id, () =>
    refreshAll(followedKind.current !== "chat" && !versionShown.current),
  )
  const elapsed = useElapsed(activeJob?.created_at ?? null)
  const reconnecting = useReconnecting(disconnectedSince, project.failureCount + jobs.failureCount)

  // reload the viewer whenever a version lands mid-job
  const versionEvents = events.filter((e) => e.type === "version").length
  useEffect(() => {
    if (versionEvents > 0) {
      setReloadKey((k) => k + 1)
      void qc.invalidateQueries({ queryKey: getGetProjectQueryKey(projectId) })
    }
  }, [versionEvents, projectId, qc])

  // the viewer follows the build: reload after every error-free render (never on a broken scene)
  // (only renders taken after the builder's first write count: before that the working copy is
  // still the kit's template box, which must never be shown as "the house")
  // (nor those after a version: they are its pictures, and the version is already on screen)
  const { lastGoodRender, edited } = useMemo(() => {
    let seq = 0
    let edited = false
    for (const e of events) {
      const p = e.payload as { errors?: unknown[]; tool?: string } | null
      if (e.type === "builder_step" && (p?.tool === "write_file" || p?.tool === "edit_file" || p?.tool === "apply_patch")) edited = true
      if (e.type === "version") edited = false
      if (e.type === "render" && edited && Array.isArray(p?.errors) && p.errors.length === 0) seq = e.seq
    }
    return { lastGoodRender: seq, edited }
  }, [events])
  versionShown.current = versionEvents > 0 && !edited
  useEffect(() => {
    // a conversation's small change shows when its version lands (once, not after its check too)
    if (lastGoodRender > 0 && Boolean(activeJob) && activeJob?.kind !== "chat") setReloadKey((k) => k + 1)
  }, [lastGoodRender]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (activeJob) setTab("conversation")
  }, [activeJob?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  if (project.isPending) return <div className="p-6 text-sm text-muted-foreground">Loading…</div>
  if (project.error || !project.data)
    return <div className="p-6 text-sm text-destructive">{project.error ? errorMessage(project.error) : "not found"}</div>
  const p = project.data
  const busy = Boolean(activeJob) || generate.isPending || intake.isPending || chatTurn.isPending
  const hasPhotos = p.photos.length > 0
  // no photos: the plans are read first (intake job); the build starts from the answers
  const needsIntake = !hasPhotos && p.intake === null
  const awaitingAnswers = !hasPhotos && p.intake !== null && p.current_version === 0 && latestJob?.kind === "intake" && latestJob.status === "done"
  const version = selectedVersion === null ? p.versions.find((v) => v.number === p.current_version) : p.versions.find((v) => v.number === selectedVersion)
  const sceneUrl = selectedVersion === null || !version ? p.scene_url : version.scene_url
  // no version yet: the working copy is only the kit's template box, don't show it as "the house" —
  // until the running job has produced an error-free render of it (then the viewer follows the build)
  const hasScene = p.current_version > 0 || p.versions.length > 0 || (Boolean(activeJob) && lastGoodRender > 0)
  const failedMessage = !activeJob && latestJob?.status === "failed" ? (latestJob.error ?? "the run failed") : null
  // "~35 min · ~$12": rough, from this project's own runs (or a typical profile before the first)
  const estimateText = (e: { minutes: number; cost_usd?: number | null; basis: string } | undefined) =>
    e ? `~${e.minutes} min${e.cost_usd != null ? ` · ~${fmtUsd(e.cost_usd)}` : ""}` : null
  const genHint = needsIntake ? null : estimateText(genEstimate.data)
  const genTitle = genEstimate.data ? `${genEstimate.data.basis === "history" ? `from ${genEstimate.data.samples} previous run(s)` : "typical run"} · ${genEstimate.data.model}` : undefined

  async function onSend(text: string, photos: File[] = [], keep = true, applyReviewOf?: number) {
    // every message goes to the conversation's turn (#35): it answers, asks back, makes a small
    // change itself or hands a bigger one to the builder. OpenAPI describes file fields as
    // `string` (format: binary); the generated call builds a FormData, so File objects are what
    // actually goes over the wire
    await chatTurn.mutateAsync({
      projectId,
      data: {
        message: text,
        photos: photos as unknown as string[],
        keep,
        apply_review_of: applyReviewOf ?? null,
        point: point ? JSON.stringify(point) : null,
      },
    })
    setPoint(null)
    setSelectedVersion(null)
    void qc.invalidateQueries({ queryKey: getListJobsQueryKey(projectId) })
    void qc.invalidateQueries({ queryKey: getChatHistoryQueryKey(projectId) })
  }
  async function onCancelJob(jobId: string) {
    await cancel.mutateAsync({ projectId, jobId })
    void qc.invalidateQueries({ queryKey: getListJobsQueryKey(projectId) })
  }
  async function onStop() {
    if (!activeJob) return
    await cancel.mutateAsync({ projectId, jobId: activeJob.id })
    void qc.invalidateQueries({ queryKey: getListJobsQueryKey(projectId) })
  }
  // a job that does not start (an organisation's limit, 429; another job, 409) says why above the page
  async function attempt(action: () => Promise<void>) {
    setActionError(null)
    try {
      await action()
    } catch (e) {
      setActionError(errorMessage(e))
    }
  }
  async function onGenerate() {
    if (needsIntake) await intake.mutateAsync({ projectId })
    else await generate.mutateAsync({ projectId, data: null })
    setSelectedVersion(null)
    void qc.invalidateQueries({ queryKey: getListJobsQueryKey(projectId) })
  }
  async function onFurnish(message: string, style: HouseStyle) {
    await furnish.mutateAsync({ projectId, data: { message, style } })
    setSelectedVersion(null)
    void qc.invalidateQueries({ queryKey: getListJobsQueryKey(projectId) })
    void qc.invalidateQueries({ queryKey: getChatHistoryQueryKey(projectId) })
  }
  async function onAnswer(answers: IntakeAnswer[], notes: string) {
    await generate.mutateAsync({ projectId, data: { answers, notes } })
    setSelectedVersion(null)
    void qc.invalidateQueries({ queryKey: getGetProjectQueryKey(projectId) })
    void qc.invalidateQueries({ queryKey: getListJobsQueryKey(projectId) })
    void qc.invalidateQueries({ queryKey: getChatHistoryQueryKey(projectId) })
  }
  async function onFix(n: number) {
    await fix.mutateAsync({ projectId, number: n })
    setSelectedVersion(null)
    setTab("conversation")
    void qc.invalidateQueries({ queryKey: getListJobsQueryKey(projectId) })
    void qc.invalidateQueries({ queryKey: getChatHistoryQueryKey(projectId) })
  }
  async function onRestore(n: number) {
    await restore.mutateAsync({ projectId, number: n })
    setSelectedVersion(null)
    refreshAll()
  }
  // share (#24): create or reuse the read-only link, pinned to the version being viewed
  // (or none = the current one), copy it, or revoke it
  async function onShare() {
    const res = await share.mutateAsync({ projectId, data: { version: selectedVersion } })
    const url = `${window.location.origin}${res.url}`
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      window.prompt("Copy the read-only link", url)
    }
    void qc.invalidateQueries({ queryKey: getGetProjectQueryKey(projectId) })
  }
  async function onRevoke() {
    if (!confirm("Revoke the shared link? Anyone who has it loses access.")) return
    await revoke.mutateAsync({ projectId })
    void qc.invalidateQueries({ queryKey: getGetProjectQueryKey(projectId) })
  }
  async function onDelete() {
    if (!confirm(`Delete “${p.name}” and all its versions?`)) return
    await del.mutateAsync({ projectId })
    void qc.invalidateQueries({ queryKey: getListProjectsQueryKey() })
    await navigate({ to: "/" })
  }

  const tabs: { id: Tab; label: string }[] = [
    { id: "conversation", label: "Conversation" },
    { id: "compare", label: hasPhotos ? "Photo vs render" : "Plan vs render" },
    { id: "plans", label: `Plans (${p.plans.length})` },
    { id: "versions", label: `Versions (${p.versions.length})` },
    { id: "listing", label: "Listing" },
    { id: "code", label: "Code" },
  ]

  const presetLabel = p.effective_settings.preset === "quick" ? "Quick draft" : p.effective_settings.preset === "full" ? "Full quality" : "Custom"
  const shareLabel = copied ? "Link copied" : p.share ? "Shared" : "Share"
  const headerActions: Action[] = [
    ...(p.current_version === 0 && !busy && !awaitingAnswers
      ? [{ id: "generate", primary: true, variant: "default" as const, icon: <Play />, label: needsIntake ? "Read the plans" : "Generate", hint: genHint, title: genTitle, onSelect: () => void attempt(onGenerate) }]
      : []),
    ...(p.current_version > 0 && !busy
      ? [
          { id: "regenerate", icon: <Play />, label: "Regenerate", hint: genHint, title: `Rebuild from scratch${genTitle ? ` · ${genTitle}` : ""}`, onSelect: () => void attempt(onGenerate) },
          {
            id: "furnish",
            icon: <Sofa />,
            label: "Furnish",
            hint: estimateText(intEstimate.data),
            title: "Build the interior from the floor plans: rooms, partitions, doors, furniture and lights",
            disabled: furnish.isPending,
            onSelect: () => setFurnishOpen({ message: "", style: (version?.style ?? null) as HouseStyle | null }),
          },
        ]
      : []),
    {
      id: "settings",
      variant: "ghost",
      icon: <Settings2 />,
      label: presetLabel,
      menuLabel: `Run settings · ${presetLabel}`,
      title: `Run settings · ${p.effective_settings.model} · ${p.effective_settings.builder_effort} · ${p.effective_settings.critic_rounds} round(s) · ${p.effective_settings.max_steps} steps`,
      onSelect: () => setSettingsOpen(true),
    },
    ...(busy && activeJob
      ? [
          {
            id: "stop",
            primary: true,
            icon: cancel.isPending ? <Loader2 className="animate-spin" /> : <Square />,
            label: "Stop",
            title: "Stop the run now. The scene keeps what the builder wrote so far; restore a version to discard it.",
            disabled: cancel.isPending || activeJob.status === "interrupted",
            onSelect: () => void onStop(),
          },
        ]
      : []),
    ...(p.current_version > 0
      ? [
          {
            id: "export",
            icon: <Download />,
            label: "Export",
            links: [
              {
                label: "Scene (static site)",
                title: "This version as a page any web server can show",
                href: `/api/v1/projects/${projectId}/export${selectedVersion !== null ? `?version=${selectedVersion}` : ""}`,
              },
              {
                label: "Project archive",
                title: "Plans, photos, every version and the conversation, to import here or on another server",
                href: `/api/v1/projects/${projectId}/archive`,
              },
            ],
          },
          {
            id: "share",
            icon: copied ? <Check /> : <Link2 />,
            label: shareLabel,
            menuLabel: copied ? shareLabel : p.share ? "Copy the shared link" : "Share a read-only link",
            title: p.share
              ? `Shared read-only at ${p.share.url}${p.share.version != null ? ` (pinned to v${p.share.version})` : " (current version)"}: click to copy the link again${selectedVersion !== null ? ` and pin v${selectedVersion}` : ""}`
              : `Create a read-only link${selectedVersion !== null ? ` pinned to v${selectedVersion}` : " to the current scene"} and copy it`,
            disabled: share.isPending,
            keepMenuOpen: true,
            onSelect: () => void onShare(),
          },
        ]
      : []),
    ...(p.share
      ? [{ id: "revoke", variant: "ghost" as const, muted: true, icon: <Unlink />, label: "Revoke", menuLabel: "Revoke the shared link", title: "Revoke the shared link", disabled: revoke.isPending, onSelect: () => void onRevoke() }]
      : []),
    { id: "delete", variant: "ghost", iconOnly: true, muted: true, destructive: true, icon: <Trash2 />, label: "Delete project", disabled: busy, onSelect: () => void onDelete() },
  ]

  return (
    <div className="grid h-full grid-cols-[minmax(0,1fr)] grid-rows-[auto_1fr] gap-3 p-3">
      <div className="grid gap-2">
      {reconnecting && (
        <div role="status" className="flex items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
          <RefreshCw className="size-3.5 animate-spin" /> Server is restarting, reconnecting… {activeJob ? "The running job continues where it was." : ""}
        </div>
      )}
      {actionError && (
        <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
          <span className="min-w-0 flex-1">{actionError}</span>
          <button type="button" aria-label="Dismiss" className="rounded p-0.5 hover:bg-destructive/15" onClick={() => setActionError(null)}>
            <X className="size-3.5" />
          </button>
        </div>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          <Link to="/" className="shrink-0 text-sm text-muted-foreground hover:underline">
            Projects
          </Link>
          <span className="text-muted-foreground">/</span>
          <h1 className="min-w-0 truncate text-lg font-semibold tracking-tight" title={p.name}>
            {p.name}
          </h1>
          <StatusBadge status={p.status} />
          <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">
            {selectedVersion === null ? `current v${p.current_version}` : `viewing v${selectedVersion}`}
          </span>
        </div>
        <ActionBar
          className="ml-auto"
          actions={headerActions}
          status={
            busy && (
              <span className="flex items-center gap-1 whitespace-nowrap text-xs text-muted-foreground">
                <Loader2 className="size-3 animate-spin" /> agent running
                {elapsed && <span className="font-mono tabular-nums">· {elapsed}</span>}
              </span>
            )
          }
        />
      </div>
      </div>

      <div className="grid min-h-0 grid-cols-[minmax(0,1fr)] gap-3 lg:grid-cols-[1fr_420px] xl:grid-cols-[1fr_520px] 2xl:grid-cols-[1fr_560px]">
        <SceneViewer
          sceneUrl={hasScene ? sceneUrl : null}
          reloadKey={`${reloadKey}-${selectedVersion ?? "c"}`}
          className="min-h-[420px]"
          showFps
          planName={p.name}
          projectId={projectId}
          coverUrl={version ? (version.render_urls.southeast ?? Object.values(version.render_urls)[0] ?? null) : null}
          versionNumber={version?.number ?? null}
          interiorTools={
            version ? (
              <StylePicker
                projectId={projectId}
                version={version.number}
                busy={busy}
                onRestyled={() => {
                  setSelectedVersion(null)
                  refreshAll()
                }}
                onFurnishAgain={(style) => setFurnishOpen({ message: FURNISH_AGAIN_MESSAGE, style })}
              />
            ) : undefined
          }
          onPoint={
            p.current_version > 0
              ? (picked) => {
                  if (!picked) return
                  setPoint(picked)
                  setTab("conversation")
                }
              : undefined
          }
          placeholder={
            <BuildingPlaceholder
              running={Boolean(activeJob)}
              kind={activeJob?.kind ?? null}
              events={events}
              failedMessage={failedMessage}
              awaitingAnswers={awaitingAnswers}
              hasPhotos={hasPhotos}
              canGenerate={!busy}
              onGenerate={() => void attempt(onGenerate)}
            />
          }
        />
        <aside className="flex min-h-0 flex-col overflow-hidden rounded-xl border bg-card">
          <div className="flex shrink-0 flex-wrap gap-0.5 border-b p-1">
            {tabs.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={cn(
                  "whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-accent-foreground",
                  tab === t.id && "bg-accent text-accent-foreground",
                )}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {tab === "conversation" && (
              <ConversationPanel
                projectId={projectId}
                jobs={sceneJobs ?? []}
                messages={chat.data ?? []}
                versions={p.versions}
                currentVersion={p.current_version}
                hasPhotos={hasPhotos}
                intake={p.intake}
                liveJob={{ jobId: followed?.id ?? null, events, live, progress, liveText, liveThought, elapsed }}
                busy={chatRunning || chatTurn.isPending || generate.isPending || intake.isPending}
                working={building}
                disabled={p.current_version === 0}
                estimate={p.current_version > 0 && idle ? estimateText(modEstimate.data) : null}
                point={point}
                onClearPoint={() => setPoint(null)}
                onCancelJob={(id) => void onCancelJob(id)}
                onSend={onSend}
                onAnswer={onAnswer}
              />
            )}
            {tab === "compare" && <ComparePanel photos={p.photos} version={version} planPageUrls={p.plan_page_urls} intake={p.intake} />}
            {tab === "plans" && <PlansPanel project={p} busy={busy} />}
            {tab === "versions" && (
              <VersionList
                versions={p.versions}
                jobs={sceneJobs ?? []}
                current={p.current_version}
                selected={selectedVersion}
                onSelect={setSelectedVersion}
                onRestore={(n) => void onRestore(n)}
                onFix={(n) => void attempt(() => onFix(n))}
                busy={restore.isPending || fix.isPending || busy}
              />
            )}
            {tab === "listing" && p.current_version > 0 && (
              <ListingPanel projectId={projectId} jobs={listingJobs} version={selectedVersion ?? p.current_version} currentVersion={p.current_version} />
            )}
            {tab === "code" && <CodePanel projectId={projectId} version={selectedVersion} />}
          </div>
        </aside>
      </div>
      {settingsOpen && <SettingsSheet project={p} onClose={() => setSettingsOpen(false)} />}
      {furnishOpen && (
        <FurnishDialog
          estimate={estimateText(intEstimate.data)}
          initialMessage={furnishOpen.message}
          initialStyle={furnishOpen.style}
          onStart={onFurnish}
          onClose={() => setFurnishOpen(null)}
        />
      )}
    </div>
  )
}
