# Hosting the lobby

The lobby is part of the single `homelab/website` container built from the repo root
`Dockerfile`. Nginx serves the games on `:80` and proxies `https://co3d.eu/lobby/` to the
Node relay on `127.0.0.1:8080` inside the same container. The image keeps all rooms in RAM;
no volume, no database, no env secrets.

## Build and run

    docker build -t minigames-website .
    docker run -d --name website \
      -p 127.0.0.1:8080:80 \
      --restart unless-stopped \
      minigames-website

### Shipping and Updates

- run `./deploy.ps1` on the host

## Config

All values are read from the environment at start; the table lives in [README.md](README.md#config-env).
Worth tuning on a slow phone: `HASHCASH_BITS=18` (about 4× faster room creation, less spam protection).

## Operating notes

- **Health**: `GET /lobby/healthz` → `200 ok`; the image healthcheck hits that path through nginx.
- **Logs**: `docker logs -f website`. The server logs only startup and errors; message contents
  and room ids are never logged.
- **Limits**: a room is ~a few KiB; the whole container stays well under 128 MB.
  `deploy.ps1` caps it at `--memory 128m --pids-limit 64` equivalent via the manifest.
- **Firewall**: expose only the proxy port; keep `127.0.0.1:8080` (or `:80` locally) closed.

## Troubleshooting

| symptom | cause |
|---|---|
| join page loads, "Verbindung getrennt" | reverse proxy does not forward `Upgrade`/`Connection`, or buffers the response |
| socket closes after ~10 min of silence | proxy timeout shorter than `IDLE_TTL_MIN` (container nginx uses 1h) |
| "Hashcash ungültig" | client took longer than 5 min to solve the challenge; retry |
