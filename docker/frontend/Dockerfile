FROM nginx:1.30-alpine

COPY docker/frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html app.js styles.css sw.js /usr/share/nginx/html/
COPY assets/ /usr/share/nginx/html/assets/
COPY src/core/ /usr/share/nginx/html/src/core/
COPY src/events/ /usr/share/nginx/html/src/events/
COPY src/features/ /usr/share/nginx/html/src/features/
COPY src/layout/ /usr/share/nginx/html/src/layout/
COPY src/shared/ /usr/share/nginx/html/src/shared/
COPY src/domain/config.js src/domain/retailPricing.js /usr/share/nginx/html/src/domain/

EXPOSE 80
HEALTHCHECK --interval=5s --timeout=4s --start-period=5s --retries=3 \
  CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1/healthz"]
