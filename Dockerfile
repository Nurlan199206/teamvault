# ---- frontend ----
FROM node:22-alpine AS web
ARG NPM_REGISTRY=https://registry.npmjs.org/
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json* ./
RUN npm config set registry "$NPM_REGISTRY" && npm install --no-audit --no-fund
COPY frontend/ ./
# vite writes to ../web/dist
RUN mkdir -p /src/web && npm run build

# ---- backend ----
FROM golang:1.24-alpine AS build
ARG GOPROXY=https://proxy.golang.org,direct
ARG GOSUMDB=sum.golang.org
ENV GOPROXY=$GOPROXY GOSUMDB=$GOSUMDB CGO_ENABLED=0 GOOS=linux GOARCH=amd64
WORKDIR /src
COPY go.mod go.sum* ./
RUN go mod download || true
COPY . .
COPY --from=web /src/web/dist ./web/dist
RUN go mod tidy && go build -trimpath -ldflags="-s -w" -o /out/teamvault ./cmd/teamvault

# ---- runtime ----
# Static binary on scratch: no OS packages in the final image.
FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/teamvault /teamvault
ENV LISTEN_ADDR=:8080
EXPOSE 8080
# 65532 = "nonroot" in distroless
USER 65532:65532
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["/teamvault", "healthcheck"]
ENTRYPOINT ["/teamvault"]
