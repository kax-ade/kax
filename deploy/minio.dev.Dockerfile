# Dev-only MinIO image built from a locally cached base.
#
# This machine's Docker daemon cannot reach registry-1.docker.io (pulls time out),
# so `minio/minio` cannot be pulled. Builds *can* reach the network via the proxy
# in ~/.docker/config.json, so we fetch the MinIO binary instead of pulling an image.
# The prod compose keeps using the upstream minio/minio image.
FROM node:22-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL -o /usr/local/bin/minio \
      https://dl.min.io/server/minio/release/linux-amd64/minio \
 && chmod +x /usr/local/bin/minio

# MinIO's filesystem backend exposes each top-level directory as a bucket, so
# creating the directory is enough to provision it - no `mc` needed, which is what
# the upstream minio-bucket-init service was for.
ENTRYPOINT ["sh", "-c", "mkdir -p /data/\"$S3_BUCKET\" && exec minio server /data --console-address :9001"]
