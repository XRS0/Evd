FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl dbus gnupg socat \
    && curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg \
       | gpg --dearmor --yes --output /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg \
    && echo "deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ bookworm main" \
       > /etc/apt/sources.list.d/cloudflare-client.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends cloudflare-warp \
    && rm -rf /var/lib/apt/lists/*

COPY entrypoint.sh /usr/local/bin/warp-entrypoint
RUN chmod 0755 /usr/local/bin/warp-entrypoint
ENV WARP_PROXY_PORT=40000 \
    WARP_LOCAL_PROXY_PORT=40001
VOLUME ["/var/lib/cloudflare-warp"]
EXPOSE 40000

HEALTHCHECK --interval=15s --timeout=12s --start-period=45s --retries=5 \
  CMD curl --proxy "socks5h://127.0.0.1:${WARP_LOCAL_PROXY_PORT}" --max-time 10 --fail --silent --show-error https://www.cloudflare.com/cdn-cgi/trace | grep -q '^warp=on$'

ENTRYPOINT ["/usr/local/bin/warp-entrypoint"]
