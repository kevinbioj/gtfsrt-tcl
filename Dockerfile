FROM rust:1.100-alpine AS builder
WORKDIR /app

RUN apk add --no-cache build-base cmake

COPY Cargo.toml Cargo.lock ./

# Build the dependencies alone, to cache them
RUN mkdir src && echo "fn main() {}" > src/main.rs && cargo build --release --locked

COPY ./src/ ./src/
RUN touch src/main.rs && cargo build --release --locked

# ---

FROM alpine:3 AS runtime
WORKDIR /app

RUN apk add --no-cache ca-certificates

COPY --from=builder /app/target/release/gtfsrt-tcl ./

EXPOSE 3000
ENTRYPOINT ["/app/gtfsrt-tcl"]
