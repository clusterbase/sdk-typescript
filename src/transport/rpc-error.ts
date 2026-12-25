import { status, type ServiceError } from "@grpc/grpc-js";
import { fromBinary } from "@bufbuild/protobuf";
import { SandboxErrorDetailSchema } from "../generated/sandbox_pb.js";
import { StatusSchema } from "../generated/status_pb.js";
import {
  DesktopLeaseConflictError,
  SandboxError,
  type Outcome,
} from "../sandbox/errors.js";

export function rpcError(
  error: unknown,
  context: { sandboxId?: string; outcome: Outcome },
  accepted = false,
) {
  const rpc = error as ServiceError;
  if (typeof rpc?.code !== "number")
    return new SandboxError("invalid_response", context);
  const rejected =
    !accepted &&
    [
      status.INVALID_ARGUMENT,
      status.NOT_FOUND,
      status.ALREADY_EXISTS,
      status.PERMISSION_DENIED,
      status.UNAUTHENTICATED,
      status.FAILED_PRECONDITION,
      status.OUT_OF_RANGE,
      status.UNIMPLEMENTED,
    ].includes(rpc.code);
  const code = productCode(rpc);
  const ErrorType =
    code === "control_lease_conflict" && rpc.code === status.FAILED_PRECONDITION
      ? DesktopLeaseConflictError
      : SandboxError;
  return new ErrorType(code, {
    ...context,
    grpcCode: rpc.code,
    outcome: rejected ? "rejected" : context.outcome,
  });
}

function productCode(error: ServiceError): string {
  const detail = error.metadata?.get("grpc-status-details-bin")[0];
  if (Buffer.isBuffer(detail) && detail.length <= 4096) {
    try {
      const envelope = fromBinary(StatusSchema, detail);
      const product = envelope.details.find(
        (entry) =>
          entry.typeUrl ===
          "type.googleapis.com/cluster.infra.v1.SandboxErrorDetail",
      );
      if (envelope.code === error.code && product) {
        const code = fromBinary(SandboxErrorDetailSchema, product.value).code;
        if (/^[a-z][a-z0-9_]{0,79}$/.test(code)) return code;
      }
    } catch {
      /* Invalid details cannot expose native diagnostics. */
    }
  }
  if (error.code === status.DEADLINE_EXCEEDED) return "timeout";
  if (error.code === status.CANCELLED) return "cancelled";
  return `grpc_${status[error.code]?.toLowerCase() ?? "unknown"}`;
}
