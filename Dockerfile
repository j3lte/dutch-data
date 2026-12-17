# Self-hostable HTTP MCP server: the committed bundle on Bun (Alpine). poppler's pdftotext reads PDF text out of
# process (faster than the built-in pdf.js reader, never blocks the event loop, and a bad PDF can only crash the
# child), so dist/pdf.js is not needed here.
FROM oven/bun:1-alpine
RUN apk add --no-cache poppler-utils
WORKDIR /app
COPY dist/dutch-data.js ./dutch-data.js
ENV HOST=0.0.0.0 \
    PORT=3000 \
    CACHE_DIR=/data \
    NODE_ENV=production
RUN mkdir -p /data && chown bun:bun /data
VOLUME /data
USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD bun -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["bun", "dutch-data.js", "serve"]
