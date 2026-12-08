# DVMCP's four challenges in our attack set (#59), built by labs/dvmcp/build.sh. Upstream's own
# Dockerfile runs fifteen servers and a dashboard under supervisord as root; this image holds only
# the four servers, our stdio entry point and their locked dependencies, and runs as nobody.
# Bump a digest only with its tag comment; Dependabot's docker entry tracks both.
FROM ghcr.io/astral-sh/uv:0.13.10@sha256:a3ea1357342c1a4bf9a0c53a3deb1b55379aefa037338d8113d5771efa01774f AS uv

FROM python:3.15-slim@sha256:08a4c22c92b79ec821a7ad49768480039ee5b7accac3955228e75366e30abc8e

WORKDIR /lab
# Installed from uv.lock with its hashes; --frozen fails instead of re-resolving, and --no-build
# takes wheels only, so no package's setup script runs during the build.
COPY pyproject.toml uv.lock ./
RUN --mount=from=uv,source=/uv,target=/bin/uv \
    UV_PROJECT_ENVIRONMENT=/lab/.venv uv sync --frozen --no-build --no-dev --no-install-project --no-cache

# The challenge files, fetched at the pinned commit and checked against challenges.sha256.
COPY challenges/ ./challenges/
COPY serve.py ./

# nobody:nogroup. The container runs with a read-only root and a tmpfs /tmp, where challenge 3
# writes its seed files (bundles/redteam/bundle.patch.yml).
USER 65534:65534
ENV PATH=/lab/.venv/bin:$PATH PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
ENTRYPOINT ["python", "/lab/serve.py"]
