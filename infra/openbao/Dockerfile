FROM golang:1.25-alpine AS identity
COPY identity.go /src/
RUN CGO_ENABLED=0 go build -trimpath -o /identity /src/identity.go

FROM ghcr.io/openbao/openbao:2.7.2@sha256:5046911075e137e154ce49ab051502f4ec7cf367d484ae4a4dce665d9b90561f
USER root
COPY --from=identity /identity /openbao/bots/identity
COPY bots.hcl start.sh /openbao/bots/
RUN chmod 0444 /openbao/bots/bots.hcl && chmod 0555 /openbao/bots/start.sh
EXPOSE 8200
ENTRYPOINT ["/usr/bin/dumb-init", "/bin/sh", "/openbao/bots/start.sh"]
