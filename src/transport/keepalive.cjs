"use strict";

// Keep this dependency-free. The caller supplies grpc-js and owns RPC behavior.
exports.withKeepalive = function withKeepalive(options) {
  return {
    ...options,
    "grpc.keepalive_time_ms": 60_000,
    "grpc.keepalive_timeout_ms": 10_000,
    "grpc.keepalive_permit_without_calls": 1,
  };
};
