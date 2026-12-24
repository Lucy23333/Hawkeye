FROM alpine:3.22
COPY hawkeye /usr/local/bin/hawkeye
WORKDIR /state
USER 65534:65534
ENTRYPOINT ["/usr/local/bin/hawkeye"]
