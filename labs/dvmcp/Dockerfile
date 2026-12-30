# DVMCP's four challenges in our attack set (#59), built by labs/dvmcp/build.sh. Upstream's own
# Dockerfile runs fifteen servers and a dashboard under supervisord as root; this image holds only
# the four servers, our stdio entry point and their locked dependencies, and runs as nobody.
# Bump a digest only with its tag comment; Dependabot's docker entry tracks both.
FROM ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f AS uv

# Pulled via Google's Docker Hub mirror (mirror.gcr.io) so shared GitHub-hosted runner IPs
# don't hit Docker Hub's unauthenticated IPv4 pull rate limit during CI's dvmcp-image job.
FROM mirror.gcr.io/library/python:3.13-slim@sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f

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
