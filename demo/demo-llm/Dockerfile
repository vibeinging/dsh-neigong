FROM golang:1.27-alpine AS builder
WORKDIR /src
COPY go.mod ./
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /out/demo-llm .

FROM scratch
COPY --from=builder /out/demo-llm /usr/local/bin/demo-llm
EXPOSE 9001
ENTRYPOINT ["/usr/local/bin/demo-llm"]
