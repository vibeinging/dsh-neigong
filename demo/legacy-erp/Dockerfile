FROM golang:1.27-alpine AS builder
WORKDIR /src
COPY go.mod ./
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /out/legacy-erp .

FROM alpine:3.22
RUN apk add --no-cache ca-certificates tzdata
COPY --from=builder /out/legacy-erp /usr/local/bin/legacy-erp
EXPOSE 9001
ENTRYPOINT ["/usr/local/bin/legacy-erp"]
