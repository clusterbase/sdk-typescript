import { testClient } from "./client.mjs";
import grpc from "@grpc/grpc-js";
import { StatusSchema } from "../dist/generated/status_pb.js";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  SandboxService,
  SandboxStatus,
  SandboxErrorDetailSchema,
} from "../dist/generated/sandbox_pb.js";

export const record = (changes = {}) => ({
  id: "sbx_test",
  organizationId: "org_test",
  templateBuildId: "stb_test",
  status: SandboxStatus.CREATING,
  generation: 1n,
  createdAt: "2026-10-30T00:00:00Z",
  updatedAt: "2026-10-30T00:00:00Z",
  services: [],
  ...changes,
});
export function rejection(code, reason) {
  const metadata = new grpc.Metadata();
  metadata.set(
    "grpc-status-details-bin",
    Buffer.from(
      toBinary(
        StatusSchema,
        create(StatusSchema, {
          code,
          message: "private server diagnostics must not escape",
          details: [
            {
              typeUrl:
                "type.googleapis.com/cluster.infra.v1.SandboxErrorDetail",
              value: toBinary(
                SandboxErrorDetailSchema,
                create(SandboxErrorDetailSchema, { code: reason }),
              ),
            },
          ],
        }),
      ),
    ),
  );
  return {
    code,
    details: "private server diagnostics must not escape",
    metadata,
  };
}
export async function server(t, handlers = {}) {
  const requests = [];
  const definition = {};
  const implementation = {};
  for (const [key, method] of Object.entries(SandboxService.method)) {
    definition[key] = {
      path: `/${SandboxService.typeName}/${method.name}`,
      requestStream:
        method.methodKind === "bidi_streaming" ||
        method.methodKind === "client_streaming",
      responseStream:
        method.methodKind === "bidi_streaming" ||
        method.methodKind === "server_streaming",
      requestSerialize: (value) =>
        Buffer.from(toBinary(method.input, create(method.input, value))),
      requestDeserialize: (bytes) => fromBinary(method.input, bytes),
      responseSerialize: (value) =>
        Buffer.from(toBinary(method.output, create(method.output, value))),
      responseDeserialize: (bytes) => fromBinary(method.output, bytes),
    };
    implementation[key] = (call, callback) => {
      requests.push({
        method: key,
        body: call.request,
        metadata: call.metadata,
        deadline: call.getDeadline(),
      });
      if (handlers[key]) handlers[key](call, callback);
      else callback({ code: grpc.status.UNIMPLEMENTED });
    };
  }
  const service = new grpc.Server();
  service.addService(definition, implementation);
  const port = await new Promise((resolve, reject) =>
    service.bindAsync(
      "127.0.0.1:0",
      grpc.ServerCredentials.createInsecure(),
      (error, port) => (error ? reject(error) : resolve(port)),
    ),
  );
  t.after(() => service.forceShutdown());
  return { endpoint: `http://127.0.0.1:${port}`, requests };
}

export async function connected(t, handlers) {
  const fixture = await server(t, {
    getSandbox: (_, done) => done(null, { sandbox: record() }),
    ...handlers,
  });
  const client = testClient({
    endpoint: fixture.endpoint,
    organizationId: "org_test",
    token: "test-token",
  });
  t.after(() => client.close());
  return {
    client,
    sandbox: await client.connect("sbx_test"),
    requests: fixture.requests,
  };
}
