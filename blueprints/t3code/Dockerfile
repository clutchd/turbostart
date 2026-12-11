# Optional pre-baked exe.dev custom image for sub-5-second VM provisioning.
# Build & push once to GHCR (or Docker Hub):
#   docker build -t ghcr.io/clutchd/t3-vm:latest -f blueprint/Dockerfile blueprint/
#   docker push ghcr.io/clutchd/t3-vm:latest
# Then set EXE_IMAGE=ghcr.io/clutchd/t3-vm:latest in .env.
FROM ghcr.io/boldsoftware/exeuntu:latest

USER exedev
ENV PATH="/home/exedev/.local/bin:/home/exedev/.bun/bin:${PATH}"

# Pre-install official T3 Code binary so new VMs skip downloading it at boot
RUN curl -fsSL https://t3.codes/install.sh | sh

# Pre-configure T3 Code service port for exe.dev HTTPS proxy
RUN mkdir -p /home/exedev/.t3 /home/exedev/workspace && \
    printf 'T3CODE_HOST=0.0.0.0\nT3CODE_PORT=3773\n' > /home/exedev/.t3/service.env

EXPOSE 3773
