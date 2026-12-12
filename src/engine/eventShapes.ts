// Shapes of engine event payloads that differ from the REST shapes the webview renders.
// Nothing here imports `vscode`.

/**
 * Normalise a `message.created` event payload to the REST message shape the webview
 * renders. Accepts the engine's camelCase event (`messageId`, `threadId`) and the
 * older snake_case row; returns `undefined` when it names no thread.
 */
export function normalizeMessageEvent(
  data: Record<string, unknown> | undefined,
): { uuid: string; thread_uuid: string; role: string; content: string } | undefined {
  if (data === undefined || data === null) {
    return undefined;
  }
  const threadUuid = data.threadId ?? data.thread_uuid;
  if (typeof threadUuid !== "string") {
    return undefined;
  }
  const uuid = data.messageId ?? data.uuid;
  return {
    uuid: typeof uuid === "string" ? uuid : "",
    thread_uuid: threadUuid,
    role: typeof data.role === "string" ? data.role : "assistant",
    content: typeof data.content === "string" ? data.content : "",
  };
}
