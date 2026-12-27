#!/usr/bin/env bash
# The render service on Google Cloud Run: the app image, one L4, one HTTPS URL, nothing running when idle.
#
# Modal's Starter and Team plans no longer give a container the GPU's graphics driver, so a browser there draws in
# software; Cloud Run mounts the whole NVIDIA driver at /usr/local/nvidia.
#
# Once (a project with billing on, after `gcloud auth login`):
#     deploy/cloudrun_render.sh setup
#     # the app's own RENDER_SERVICE_TOKEN: the service sends it back to load the scene pages (#105)
#     printf %s "$TOKEN" | gcloud secrets versions add render-token --project housegen-render --data-file=-
#
# Deploy a released image (again after a change to the renderer or to the token):
#     deploy/cloudrun_render.sh 0.77.1
#
# Check that the GPU draws: curl <url>/health → {"gl": "ANGLE (NVIDIA Corporation, NVIDIA L4…"}
#
# Then in the app's environment:
#     RENDER_SERVICE_URL=<url>
#     PHOTO_SERVICE_URL=https://<workspace>--housegen-photo-web.modal.run    # no longer derived from the URL above
#     RENDER_BASE_URL=<the app's public URL>
set -euo pipefail

PROJECT="${GCP_PROJECT:-housegen-render}"
REGION="${GCP_REGION:-europe-west1}"
SERVICE=housegen-render
ACCOUNT="render-run@$PROJECT.iam.gserviceaccount.com"
export CLOUDSDK_CORE_DISABLE_PROMPTS=1

if [ "${1:-}" = setup ]; then
  gcloud services enable run.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com --project "$PROJECT"
  gcloud artifacts repositories create ghcr --project "$PROJECT" --location "$REGION" \
    --repository-format docker --mode remote-repository --remote-docker-repo https://ghcr.io
  openssl rand -hex 24 | tr -d '\n' | gcloud secrets create render-token --project "$PROJECT" --data-file=-
  gcloud iam service-accounts create render-run --project "$PROJECT" --display-name "render service"
  gcloud secrets add-iam-policy-binding render-token --project "$PROJECT" \
    --member "serviceAccount:$ACCOUNT" --role roles/secretmanager.secretAccessor
  exit
fi

VERSION="${1:?usage: $0 setup | <image version, e.g. 0.77.1>}"

# glvnd finds NVIDIA's EGL only through a vendor file, which the mounted driver does not put on its search path
read -r -d '' START <<'SH' || true
echo '{"file_format_version":"1.0.0","ICD":{"library_path":"libEGL_nvidia.so.0"}}' > /tmp/nvidia-egl.json
exec /app/.venv/bin/uvicorn housegen.render.service:app --host 0.0.0.0 --port 8000
SH

# --allow-unauthenticated: the service checks its own bearer token
gcloud run deploy "$SERVICE" --project "$PROJECT" --region "$REGION" \
  --image "$REGION-docker.pkg.dev/$PROJECT/ghcr/damhau/housegen:$VERSION" \
  --gpu 1 --gpu-type nvidia-l4 --no-gpu-zonal-redundancy --cpu 4 --memory 16Gi --no-cpu-throttling \
  --min-instances 0 --max-instances 2 --concurrency 4 --timeout 600 --port 8000 --allow-unauthenticated \
  --service-account "$ACCOUNT" --set-secrets RENDER_SERVICE_TOKEN=render-token:latest \
  --set-env-vars "RENDER_ANGLE=gl-egl,RENDER_KEEP_PAGES=3,LD_LIBRARY_PATH=/usr/local/nvidia/lib64,__EGL_VENDOR_LIBRARY_FILENAMES=/tmp/nvidia-egl.json" \
  --command /bin/sh --args "^@^-c@$START"
