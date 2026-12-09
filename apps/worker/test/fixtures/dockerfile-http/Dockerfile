# Dockerfile propio, sin root y SIN HEALTHCHECK: Launchpad usa la sonda HTTP de disponibilidad.
FROM busybox:1.37
COPY www /www
USER 65534:65534
CMD ["sh", "-c", "exec httpd -f -p \"$PORT\" -h /www"]
