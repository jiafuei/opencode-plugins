import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import {
  ControlActionSchema,
  IDSchema,
  RunDetailViewSchema,
} from "./workflow_shared.ts";

export const RpcOutcomeSchema = Schema.Struct({
  status: Schema.Literals(["accepted", "ignored", "rejected"]),
  error: Schema.optional(Schema.String),
});
export type RpcOutcome = typeof RpcOutcomeSchema.Type;

export const WorkflowsRpc = Rpc.define({
  id: "workflows",
  methods: {
    snapshot: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(
        Schema.Struct({
          runs: Schema.Array(RunDetailViewSchema),
        }),
      ),
    },
    getRun: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          runID: IDSchema,
        }),
      ),
      output: Schema.toStandardSchemaV1(
        Schema.Struct({
          run: Schema.NullOr(RunDetailViewSchema),
        }),
      ),
    },
    control: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          runID: IDSchema,
          action: ControlActionSchema,
          workerID: Schema.optional(IDSchema),
          message: Schema.optional(Schema.String),
        }),
      ),
      output: Schema.toStandardSchemaV1(RpcOutcomeSchema),
    },
    discard: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          runID: IDSchema,
        }),
      ),
      output: Schema.toStandardSchemaV1(RpcOutcomeSchema),
    },
  },
  events: {
    updated: {
      schema: Schema.toStandardSchemaV1(
        Schema.Struct({
          run: RunDetailViewSchema,
        }),
      ),
    },
    removed: {
      schema: Schema.toStandardSchemaV1(
        Schema.Struct({
          runID: Schema.String,
        }),
      ),
    },
  },
});
