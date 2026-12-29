FROM ubuntu:24.04

ARG DEBIAN_FRONTEND=noninteractive
ARG AUDIVERIS_DEB_URL=https://github.com/Audiveris/audiveris/releases/download/5.11.0/Audiveris-5.11.0-ubuntu24.04-x86_64.deb

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    poppler-utils \
    python3 \
    python3-pip \
    fonts-dejavu-core \
    libasound2t64 \
    libbsd0 \
    libfontconfig1 \
    libfreetype6 \
    libmd0 \
    libx11-6 \
    libxau6 \
    libxcb1 \
    libxdmcp6 \
    libxext6 \
    libxi6 \
    libxrender1 \
    libxtst6 \
    zlib1g \
    && rm -rf /var/lib/apt/lists/*

# Download and extract Audiveris official Ubuntu 24.04 x86_64 deb package.
# Using `dpkg-deb -x` avoids the desktop-only `postinst` (xdg-desktop-menu / xdg-mime)
# which fails with apt exit code 100 in headless minimal containers.
RUN curl -fSL --retry 3 --retry-delay 5 "${AUDIVERIS_DEB_URL}" -o /tmp/audiveris.deb \
    && dpkg-deb -x /tmp/audiveris.deb / \
    && rm -f /tmp/audiveris.deb \
    && test -x /opt/audiveris/bin/Audiveris \
    && ln -sf /opt/audiveris/bin/Audiveris /usr/local/bin/audiveris

WORKDIR /app

COPY requirements.txt .
RUN pip3 install --no-cache-dir --break-system-packages -r requirements.txt

COPY server.py ./server.py

ENV PYTHONUNBUFFERED=1
ENV AUDIVERIS_DATA_DIR=/models/audiveris

EXPOSE 8091

CMD ["python3", "-m", "uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8091"]
