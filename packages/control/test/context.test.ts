import { describe, expect, it } from "vitest";
import { OperationContext } from "../src/operations/context.js";
import { marksOf, OperationFailureError, operationFailureOf } from "../src/operations/failure.js";
import { FakeTransport } from "./fake-transport.js";

const address = { paramId: 7, x: "0", y: "-1" };

describe("operation context", () => {
  it("issues a unique ticket per request and adopts each validated result", async () => {
    const transport = new FakeTransport()
      .script("getNumeric", { kind: "success", value: "42", evidence: { state: "read" } })
      .script("setText", { kind: "success", value: null, evidence: { state: "accepted" } });
    const context = new OperationContext(transport, "URX44");
    expect((await context.getNumeric(address)).record).toEqual({
      kind: "success",
      value: "42",
      evidence: { state: "read" },
    });
    expect(await context.setText(address, "Lead ")).toEqual({
      kind: "success",
      value: null,
      evidence: { state: "accepted" },
    });
    expect(transport.calls.map((call) => call.ticket)).toEqual(["t0", "t1"]);
    expect(transport.adopted).toEqual(["t0", "t1"]);
    expect(transport.calls[1]).toMatchObject({ method: "setText", value: "Lead " });
  });

  it("waits for the adoption before returning, and keeps evidence when it fails", async () => {
    const success = { kind: "success", value: null, evidence: { state: "accepted" } };
    const rejected = {
      kind: "failure",
      failure: { kind: "cause", code: "device_rejected", phase: "response" },
      evidence: { state: "rejected", responseCode: "409" },
    };
    const transport = new FakeTransport().script("setNumeric", success);
    const context = new OperationContext(transport, "URX44");
    await context.setNumeric(address, "1");
    expect(transport.adopted).toEqual(["t0"]);
    for (const completion of ["throw", "reject"] as const) {
      const failing = new FakeTransport().script("setNumeric", success, rejected);
      failing.completion = completion;
      const failingContext = new OperationContext(failing, "URX44");
      expect(await failingContext.setNumeric(address, "1")).toEqual({
        kind: "failure",
        failure: { kind: "cause", code: "internal_error", phase: "delivery" },
        evidence: { state: "accepted" },
      });
      expect(await failingContext.setNumeric(address, "1")).toEqual(rejected);
    }
  });

  it("turns a failed delivery report into the same internal_error", async () => {
    for (const completion of ["throw", "reject"] as const) {
      const transport = new FakeTransport().script("getText", { kind: "success", value: 1, evidence: { state: "read" } });
      transport.completion = completion;
      const error = await new OperationContext(transport, "URX44").getText(address).catch((caught: unknown) => caught);
      expect(operationFailureOf(error)).toEqual({ code: "internal_error", phase: "delivery", progress: null });
      expect(transport.terminated, "the connection's end takes this slot before returning").toEqual(["t0"]);
    }
    const handedOver = new FakeTransport().script("getText", { kind: "success", value: 1, evidence: { state: "read" } });
    await new OperationContext(handedOver, "URX44").getText(address).catch(() => undefined);
    expect(handedOver.undelivered).toEqual(["t0"]);
    expect(handedOver.terminated).toEqual([]);
  });

  it("takes tickets from the connection, so two operations never share one", async () => {
    const success = { kind: "success", value: "1", evidence: { state: "read" } };
    const transport = new FakeTransport().script("getNumeric", success, success);
    const first = new OperationContext(transport, "URX44");
    const second = new OperationContext(transport, "URX44");
    await first.getNumeric(address);
    await second.getNumeric(address);
    expect(transport.calls.map((call) => call.ticket)).toEqual(["t0", "t1"]);
  });

  it("turns an invalid record into internal_error without adopting its evidence", async () => {
    const transport = new FakeTransport().script("setNumeric", {
      kind: "failure",
      failure: { kind: "cancelled", phase: "response" },
      evidence: { state: "accepted" },
    });
    const context = new OperationContext(transport, "URX44");
    const error = await context.setNumeric(address, "1").catch((caught: unknown) => caught);
    expect(operationFailureOf(error)).toEqual({ code: "internal_error", phase: "delivery", progress: null });
    expect(transport.adopted).toEqual([]);
    expect(transport.undelivered).toEqual(["t0"]);
  });

  it("turns a rejected native promise into internal_error", async () => {
    const transport = new FakeTransport().script("getText", new Error("bridge failure"));
    const error = await new OperationContext(transport, "URX44").getText(address).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OperationFailureError);
    expect(operationFailureOf(error)?.code).toBe("internal_error");
    expect((error as Error).message).not.toContain("bridge failure");
    expect(transport.adopted).toEqual([]);
    expect(transport.undelivered).toEqual(["t0"]);
  });

  // An adapter's own caller can cancel a transport operation it holds with no cause to give.
  it("lets a caller cancel the transport's operation without a cause", () => {
    const transport = new FakeTransport();
    transport.createOperation().cancel();
    expect(transport.cancelCauses).toEqual([undefined]);
  });

  it("reports a cancellation with the owner's stopping cause, or internal_error without one, marked cancelled", async () => {
    const record = {
      kind: "failure",
      failure: { kind: "cancelled", phase: "admission" },
      evidence: { state: "not_sent" },
    } as const;
    const transport = new FakeTransport();
    const context = new OperationContext(transport, "URX44");
    expect(context.failureOf(record, null).failure.code).toBe("internal_error");
    context.cancel("input_closed");
    context.cancel("interrupted");
    expect(context.stopping).toBe("input_closed");
    expect(transport.cancelled).toBe(2);
    expect(transport.cancelCauses, "the transport is given the first cause each time").toEqual([
      "input_closed",
      "input_closed",
    ]);
    expect(context.failureOf(record, { steps: 1 }).failure).toEqual({
      code: "input_closed",
      phase: "admission",
      progress: { steps: 1 },
      cancelled: true,
    });
    const rejected = {
      kind: "failure",
      failure: { kind: "cause", code: "device_rejected", phase: "response" },
      evidence: { state: "rejected", responseCode: "409" },
    } as const;
    expect(context.failureOf(rejected, null).failure.code).toBe("device_rejected");
    context.finish();
    expect(transport.finished).toBe(1);
  });

  // E3: an operation that reports causes once it has released what it holds tells which came before the owner's
  // cancellation by the stops, in the order they came.
  it("keep the owner's cancellation apart from a guard's latched stop, in the order they came", () => {
    const transport = new FakeTransport();
    const context = new OperationContext(transport, "URX44");
    expect([context.stopping, context.cancelled, context.stops]).toEqual([undefined, false, []]);
    context.latch("precondition_failed");
    expect([context.stopping, context.cancelled]).toEqual(["precondition_failed", false]);
    context.cancel("interrupted");
    context.cancel("input_closed");
    expect([context.stopping, context.cancelled]).toEqual(["precondition_failed", true]);
    // Only the owner's first cancellation is kept; the transport is given the first cause each time.
    expect(context.stops).toEqual([
      { cause: "precondition_failed", owner: false, at: expect.any(Number) },
      { cause: "interrupted", owner: true, at: expect.any(Number) },
    ]);
    const [latched, cancelled] = context.stops;
    expect((latched?.at ?? 0) < (cancelled?.at ?? 0)).toBe(true);
    expect(context.cancelledAt).toBe(cancelled?.at);
    expect(transport.cancelCauses).toEqual(["precondition_failed", "precondition_failed", "precondition_failed"]);
    const owners = new OperationContext(new FakeTransport(), "URX44");
    owners.cancel("interrupted");
    expect([owners.stopping, owners.cancelled, owners.stops]).toEqual(["interrupted", true, [{ cause: "interrupted", owner: true, at: expect.any(Number) }]]);
  });

  it("keep a failure's marks for an operation that reports it with its own progress", () => {
    const later = { code: "device_rejected", phase: "response" } as const;
    expect(marksOf({ code: "device_rejected", phase: "response", progress: null, later, cancelled: true, beforeCancel: 0 })).toEqual({ later, cancelled: true, beforeCancel: 0 });
    expect(marksOf({ code: "device_rejected", phase: "response", progress: null })).toEqual({});
  });
});
