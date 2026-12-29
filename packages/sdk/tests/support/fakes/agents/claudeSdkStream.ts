export function streamFrom<T>(items: T[]): AsyncGenerator<T, void> {
  return (async function* generator(): AsyncGenerator<T, void> {
    for (const item of items) {
      yield item;
    }
  })();
}

export const assistantText = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
export const success = (text: string) => ({ type: "result", subtype: "success", result: text });
export const closing = (text: string) => [assistantText(text), success(text)] as never[];
