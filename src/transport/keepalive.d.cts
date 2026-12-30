type Keepalive = {
  "grpc.keepalive_time_ms": 60000;
  "grpc.keepalive_timeout_ms": 10000;
  "grpc.keepalive_permit_without_calls": 1;
};

export function withKeepalive(): Keepalive;
export function withKeepalive<T extends object>(options: T): Omit<T, keyof Keepalive> & Keepalive;
