import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";

// Load the registered tools through Pi, but let each test finish the model's reply on demand.
async function harness() {
  const entry = fileURLToPath(new URL("../extensions/minion/index.ts", import.meta.url));
  const { extensions, errors } = await discoverAndLoadExtensions(
    [entry],
    import.meta.dirname,
    import.meta.dirname,
  );
  assert.deepEqual(errors, []);
  const model = { api: "test", provider: "test", id: "test" };
  let request = Promise.withResolvers();
  const ctx = {
    cwd: import.meta.dirname,
    model,
    modelRegistry: {
      streamSimple(_, context, { signal }) {
        const stream = createAssistantMessageEventStream();
        request.resolve({
          context,
          signal,
          finish(stopReason, text = "") {
            stream.end({
              role: "assistant",
              api: model.api,
              provider: model.provider,
              model: model.id,
              content: [{ type: "text", text }],
              stopReason,
              timestamp: Date.now(),
            });
          },
        });
        return stream;
      },
    },
  };
  return {
    call(name, args, signal) {
      return extensions[0].tools.get(name).definition.execute("call", args, signal, undefined, ctx);
    },
    async nextRequest() {
      const current = await request.promise;
      request = Promise.withResolvers();
      return current;
    },
  };
}

test("a status wait can be interrupted without cancelling the background run or other waiters", async () => {
  const { call, nextRequest } = await harness();
  const owner = new AbortController();
  const start = await call("minion_start", { prompt: "task", background: true }, owner.signal);
  const { id } = start.details;
  const request = await nextRequest();
  owner.abort();
  assert.match((await call("minion_status", { id })).content[0].text, /Minion status: running/);
  const waiter = new AbortController();
  const interrupted = call("minion_status", { id, wait: true }, waiter.signal);
  const surviving = call("minion_status", { id, wait: true });
  waiter.abort();
  await assert.rejects(interrupted, { name: "AbortError" });
  assert.equal(request.signal.aborted, false);

  request.finish("stop", "done");
  const result = await surviving;
  assert.match(result.content[0].text, /Result status: fulfilled/);
  assert.match(result.content[0].text, /done$/);
  assert.deepEqual(await call("minion_status", { id, wait: true }), result);
  assert.deepEqual(await call("minion_cancel", { id }), result);
});

test("cancel stops only this run, waits for it to settle, and preserves the conversation", async () => {
  const { call, nextRequest } = await harness();
  const {
    details: { id },
  } = await call("minion_start", { prompt: "remember cedar", background: true });
  const first = await nextRequest();
  await assert.rejects(call("minion_cancel", { id }, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(first.signal.aborted, false);
  const waiting = call("minion_status", { id, wait: true });
  const cancelling = call("minion_cancel", { id });
  assert.equal(first.signal.aborted, true);
  await assert.rejects(call("minion_prompt", { id, prompt: "too soon" }), /busy/);
  first.finish("aborted");
  const cancelled = await cancelling;
  assert.match(cancelled.content[0].text, /Result status: cancelled/);
  assert.deepEqual(await waiting, cancelled);

  const followUp = call("minion_prompt", { id, prompt: "continue" });
  const second = await nextRequest();
  assert.match(JSON.stringify(second.context.messages), /remember cedar/);
  assert.equal(second.signal.aborted, false);
  second.finish("stop", "continued");
  assert.match((await followUp).content[0].text, /Result status: fulfilled/);
});

for (const partial of ["unfinished sentence", ""]) {
  test(`token limit is reported as truncated, including with ${partial ? "partial" : "no"} text`, async () => {
    const { call, nextRequest } = await harness();
    const start = call("minion_start", { prompt: "task" });
    (await nextRequest()).finish("length", partial);
    const result = await start;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Result status: truncated/);
    assert.match(result.content[0].text, /token limit/);
    if (partial) {
      assert.ok(result.content[0].text.endsWith(partial));
    }
    assert.deepEqual(await call("minion_status", { id: result.details.id }), result);
  });
}
