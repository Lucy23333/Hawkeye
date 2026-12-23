FROM alpine:3.22
COPY --chmod=0555 hawkeye /usr/local/bin/hawkeye
WORKDIR /state
USER 65534:65534
ENTRYPOINT ["/usr/local/bin/hawkeye"]
