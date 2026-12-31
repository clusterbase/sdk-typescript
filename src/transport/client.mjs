import { withKeepalive } from "./keepalive.cjs";

// Applies the same channel policy to generic and generated grpc-js clients.
/**
 * @template T
 * @param {new (address: string, credentials: import("@grpc/grpc-js").ChannelCredentials, options: import("@grpc/grpc-js").ClientOptions) => T} Client
 * @param {string} address
 * @param {import("@grpc/grpc-js").ChannelCredentials} credentials
 */
export function createClient(Client, address, credentials) {
  return new Client(
    address,
    credentials,
    withKeepalive({
      "grpc.enable_retries": 0,
      "grpc.service_config_disable_resolution": 1,
      "grpc.enable_http_proxy": 0,
      "grpc.max_receive_message_length": 4 * 1024 * 1024,
      "grpc.max_send_message_length": 4 * 1024 * 1024,
    }),
  );
}
