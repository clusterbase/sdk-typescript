import { SandboxServiceClient } from "../dist/sandbox/client.js";
import { SandboxTransport } from "../dist/transport/sandbox-rpc.js";

export function testClient({ endpoint, ...options }) {
  return new SandboxServiceClient(new SandboxTransport(options, endpoint));
}
