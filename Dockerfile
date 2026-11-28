# syntax=docker/dockerfile:1

# ---------- Stage 1: build the React/Vite frontend ----------
FROM node:22-bookworm-slim AS frontend-build
WORKDIR /app/frontend

# Vite inlines VITE_* variables at build time, so they are build args,
# not runtime env vars. Pass them with --build-arg.
ARG VITE_GOOGLE_CLIENT_ID
ARG VITE_TINYMCE_API_KEY
# Browser-facing URL of the collab WebSocket server (port 1234 below).
# Leave empty to use same-origin /collab (only works behind a reverse proxy
# that routes /collab to port 1234).
ARG VITE_COLLAB_URL=ws://localhost:1234
ENV VITE_GOOGLE_CLIENT_ID=$VITE_GOOGLE_CLIENT_ID \
    VITE_TINYMCE_API_KEY=$VITE_TINYMCE_API_KEY \
    VITE_COLLAB_URL=$VITE_COLLAB_URL

COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci

COPY frontend/ ./
RUN npm run build

# ---------- Stage 2: install backend production dependencies ----------
FROM node:22-bookworm-slim AS backend-deps
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev

# ---------- Stage 3: runtime ----------
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=5001 \
    COLLAB_PORT=1234
WORKDIR /app

COPY --from=backend-deps --chown=node:node /app/backend/node_modules ./backend/node_modules
COPY --chown=node:node backend/ ./backend/
COPY --from=frontend-build --chown=node:node /app/frontend/dist ./frontend/dist

USER node
WORKDIR /app/backend

# 5001 = API + frontend (Server.js), 1234 = collaboration WebSocket (collab.js)
EXPOSE 5001 1234

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Run the collab server in the background and the main server in the
# foreground; if either exits, the container stops so Docker can restart it.
CMD ["bash", "-c", "node collab.js & node Server.js & wait -n; exit $?"]
