# The shared demo Open Dental for TDC Office (issue #42). Published as ghcr.io/mullet156/opendental-demo.
# Build from the repository root:  docker build -f opendental-demo/Dockerfile -t opendental-demo .
#
# One invented practice that answers like Open Dental's API Service on port 30223. Nothing
# in it is real. Writes are kept in /config/demo-state.json (mount a folder there).
#
#   docker run -d --name opendental-demo --network host -v /srv/tdc/opendental-demo:/config ghcr.io/mullet156/opendental-demo
#
# Point the gateway at http://127.0.0.1:30223/api/v1 (any keys); its /health then says "opendental": "demo".
FROM node:22-alpine
LABEL org.opencontainers.image.source="https://github.com/MULLET156/opendental-claude" \
      org.opencontainers.image.description="Demo Open Dental for TDC Office: an invented practice, no real patients" \
      org.opencontainers.image.licenses="LicenseRef-Proprietary"
WORKDIR /app
COPY package.json LICENSE ./
COPY core/reports.js core/odclient.js ./core/
COPY opendental-demo ./opendental-demo
RUN rm -f opendental-demo/Dockerfile
# Listens on the server itself only (with --network host, as in the install). To reach it from
# another container on a bridge network, set HOST=0.0.0.0 deliberately.
ENV NODE_ENV=production HOST=127.0.0.1 PORT=30223 DEMO_DATA_DIR=/config
# TrueNAS's "apps" user (CONTRACT §10); it must own the data folder.
USER 568:568
EXPOSE 30223
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:30223/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "opendental-demo/server.js"]
