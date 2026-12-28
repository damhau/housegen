import { useRef, useState } from "react"
import { useNavigate } from "@tanstack/react-router"
import { useQueryClient } from "@tanstack/react-query"
import { Loader2, Upload } from "lucide-react"
import { getListProjectsQueryKey, useImportProject } from "@/api/endpoints/projects/projects"
import { Button } from "@/components/ui/button"
import { errorMessage } from "@/lib/utils"

/** A project archive (#34) as a new project. */
export function ImportProject() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const importProject = useImportProject()
  const input = useRef<HTMLInputElement>(null)
  const [error, setError] = useState<string | null>(null)

  async function onFile(file: File | undefined) {
    if (!file) return
    setError(null)
    try {
      const p = await importProject.mutateAsync({ data: { archives: [file] as unknown as string[] } })
      void qc.invalidateQueries({ queryKey: getListProjectsQueryKey() })
      await navigate({ to: "/projects/$projectId", params: { projectId: p.id } })
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      if (input.current) input.current.value = ""
    }
  }

  return (
    <div className="mt-4 grid gap-1.5">
      <input
        ref={input}
        type="file"
        accept=".zip"
        className="hidden"
        aria-label="Project archive"
        onChange={(e) => void onFile(e.target.files?.[0])}
      />
      <Button variant="outline" size="sm" className="justify-self-start" disabled={importProject.isPending} onClick={() => input.current?.click()}>
        {importProject.isPending ? <Loader2 className="animate-spin" /> : <Upload />}
        {importProject.isPending ? "Importing…" : "Import a project archive"}
      </Button>
      <p className="text-xs text-muted-foreground">
        From a project's Export menu, here or on another server. A house is code that runs in your browser: import only archives from people
        you trust.
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}
