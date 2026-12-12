// Converts the composer's resolved "#" mentions into the engine's `file_context`.
//
// The engine takes no inline context blocks. Context travels as `file_context`, whose
// `attachments` are base64 files (at most 5, 2 MB each, 8 MB in total). A coding chat can
// mention many files, folders, symbols and a git diff, so every block is packed into ONE
// text attachment. The engine hands it to the model but keeps the typed message as the
// transcript, so the transcript still shows what the user wrote.

/** Name of the single attachment that carries the editor context. */
export const CONTEXT_ATTACHMENT_NAME = "vscode-context.md";

/** Per-attachment ceiling enforced by the engine, minus headroom for the notice. */
const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024 - 1024;

const TRUNCATION_NOTICE = "\n\n[Context truncated: it exceeded the 2 MB attachment limit.]\n";

/** One attachment in the engine's `file_context.attachments`. */
export interface FileContextAttachment {
  readonly name: string;
  readonly media_type: string;
  /** Base64 of the file bytes. */
  readonly data: string;
}

/** The `file_context` field of a `chat.send` frame. */
export interface FileContext {
  readonly attachments: FileContextAttachment[];
}

/**
 * Pack resolved mention blocks into a `file_context`, or `undefined` when there is
 * nothing to send. Oversized context is cut at a UTF-8 safe boundary and says so.
 */
export function buildFileContext(blocks: readonly string[] | undefined): FileContext | undefined {
  const parts = (blocks ?? []).filter((block) => block.trim().length > 0);
  if (parts.length === 0) {
    return undefined;
  }
  let bytes = Buffer.from(parts.join("\n\n---\n\n"), "utf8");
  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    let end = MAX_ATTACHMENT_BYTES;
    // Step back off a UTF-8 continuation byte so a character is never split.
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
      end -= 1;
    }
    bytes = Buffer.concat([bytes.subarray(0, end), Buffer.from(TRUNCATION_NOTICE, "utf8")]);
  }
  return {
    attachments: [
      {
        name: CONTEXT_ATTACHMENT_NAME,
        media_type: "text/markdown",
        data: bytes.toString("base64"),
      },
    ],
  };
}
