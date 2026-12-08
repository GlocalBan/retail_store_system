FROM alpine:3.25

RUN apk add --no-cache sqlite su-exec tzdata \
    && install -d -o 1000 -g 1000 /var/lib/retailflow/db /var/lib/retailflow/backups
ENV TZ=Asia/Ho_Chi_Minh
COPY --chmod=755 docker/db/entrypoint.sh /usr/local/bin/retailflow-db

HEALTHCHECK --interval=5s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/usr/local/bin/retailflow-db", "health"]
ENTRYPOINT ["/usr/local/bin/retailflow-db"]
