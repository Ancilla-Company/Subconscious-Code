// `#` mentions reach the engine as a single `file_context` attachment.

import * as assert from "assert";

import { CONTEXT_ATTACHMENT_NAME, buildFileContext } from "./fileContext";

const decode = (data: string): string => Buffer.from(data, "base64").toString("utf8");

describe("buildFileContext", () => {
  it("returns undefined when there is nothing to attach", () => {
    assert.strictEqual(buildFileContext(undefined), undefined);
    assert.strictEqual(buildFileContext([]), undefined);
    assert.strictEqual(buildFileContext(["", "   "]), undefined);
  });

  it("packs every block into one attachment the engine accepts", () => {
    const context = buildFileContext(["[Context — a.ts]\nconst a = 1;", "[Context — b.ts]\nconst b = 2;"]);
    assert.ok(context);
    assert.strictEqual(context.attachments.length, 1, "the engine allows at most 5 attachments");
    const [attachment] = context.attachments;
    assert.strictEqual(attachment.name, CONTEXT_ATTACHMENT_NAME);
    assert.ok(!/[\\/\0]/.test(attachment.name), "attachment names must be plain file names");
    assert.strictEqual(attachment.media_type, "text/markdown");
    const text = decode(attachment.data);
    assert.ok(text.includes("const a = 1;") && text.includes("const b = 2;"));
  });

  it("keeps non-ASCII text intact", () => {
    const context = buildFileContext(["[Context — ünï.ts]\n// 日本語"]);
    assert.ok(context);
    assert.ok(decode(context.attachments[0].data).includes("日本語"));
  });

  it("truncates oversized context under the engine's 2 MB limit without splitting a character", () => {
    const huge = "日".repeat(1_000_000); // 3 MB in UTF-8
    const context = buildFileContext([huge]);
    assert.ok(context);
    const bytes = Buffer.from(context.attachments[0].data, "base64");
    assert.ok(bytes.length <= 2 * 1024 * 1024, "must fit the engine's attachment limit");
    const text = bytes.toString("utf8");
    assert.ok(!text.includes("\uFFFD"), "no character may be cut in half");
    assert.ok(text.includes("Context truncated"), "the model is told the context was cut");
  });
});
