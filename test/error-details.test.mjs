import assert from "node:assert/strict";
import { test } from "node:test";
import grpc from "@grpc/grpc-js";
import { create, toBinary } from "@bufbuild/protobuf";
import { testClient } from "./client.mjs";
import { StatusSchema } from "../dist/generated/status_pb.js";
import { SandboxErrorDetailSchema } from "../dist/generated/sandbox_pb.js";
import { server } from "./grpc-fixture.mjs";

const product = {
  typeUrl: "type.googleapis.com/cluster.infra.v1.SandboxErrorDetail",
  value: toBinary(
    SandboxErrorDetailSchema,
    create(SandboxErrorDetailSchema, { code: "template_changed" }),
  ),
};
const unrelated = {
  typeUrl: "type.googleapis.com/other.Detail",
  value: product.value,
};

for (const [name, code, details, expected] of [
  [
    "finds the product detail after unrelated details",
    9,
    [unrelated, product],
    "template_changed",
  ],
  [
    "rejects an inconsistent envelope code",
    5,
    [product],
    "grpc_failed_precondition",
  ],
  [
    "ignores another detail type with the same wire shape",
    9,
    [unrelated],
    "grpc_failed_precondition",
  ],
  [
    "ignores malformed product bytes",
    9,
    [{ ...product, value: new Uint8Array([255]) }],
    "grpc_failed_precondition",
  ],
]) {
  test(`status envelope ${name}`, async (t) => {
    const fixture = await server(t, {
      getSandbox: (_call, done) => {
        const metadata = new grpc.Metadata();
        metadata.set(
          "grpc-status-details-bin",
          Buffer.from(
            toBinary(
              StatusSchema,
              create(StatusSchema, {
                code,
                message: "private server diagnostics",
                details,
              }),
            ),
          ),
        );
        done({
          code: grpc.status.FAILED_PRECONDITION,
          details: "private server diagnostics",
          metadata,
        });
      },
    });
    const client = testClient({
      endpoint: fixture.endpoint,
      organizationId: "org_test",
      token: "caller-token",
    });
    t.after(() => client.close());
    await assert.rejects(client.connect("sbx_test"), (error) => {
      assert.equal(error.code, expected);
      assert.equal(error.grpcCode, grpc.status.FAILED_PRECONDITION);
      assert.equal(error.outcome, "rejected");
      assert.ok(!error.message.includes("private"));
      return true;
    });
    assert.equal(fixture.requests.length, 1);
  });
}
