# Dockerfile propio, sin root y CON HEALTHCHECK: Launchpad respeta el del repo.
FROM busybox:1.37
COPY www /www
USER 65534:65534
HEALTHCHECK --interval=30s CMD wget -q -O /dev/null "http://127.0.0.1:$PORT/" || exit 1
CMD ["sh", "-c", "exec httpd -f -p \"$PORT\" -h /www"]
