/** Serving a request with images from a model that cannot read them. Bodies here are OpenAI chat shaped. */

export const IMAGE_NOTE_FOR_MODEL =
  '[The user attached an image that you cannot see. Do not invent its contents. If your answer depends on it, say that you are assuming.]';

type Body = Record<string, unknown>;

const isObject = (value: unknown): value is Body => typeof value === 'object' && value !== null && !Array.isArray(value);
const isImage = (part: unknown) => isObject(part) && (part.type === 'image_url' || part.type === 'input_image');
const hasImage = (message: unknown) => isObject(message) && Array.isArray(message.content) && message.content.some(isImage);
const messagesOf = (body: Body): unknown[] => (Array.isArray(body.messages) ? body.messages : []);

/** The body with every image replaced by the note; the same object when there is no image. */
export function stripImages<T extends Body>(body: T): T {
  if (!messagesOf(body).some(hasImage)) return body;
  const messages = messagesOf(body).map((message) => {
    if (!hasImage(message)) return message;
    const parts = (message as Body).content as unknown[];
    const first = parts.findIndex(isImage);
    const content = parts.flatMap((part, index) =>
      !isImage(part) ? [part] : index === first ? [{ type: 'text', text: IMAGE_NOTE_FOR_MODEL }] : [],
    );
    // Many text-only providers accept only a string.
    const textOnly = content.every((part) => isObject(part) && part.type === 'text' && typeof part.text === 'string');
    return {
      ...(message as Body),
      content: textOnly ? content.map((part) => (part as Body).text).join('\n') : content,
    };
  });
  return { ...body, messages };
}

/** True when the image was just sent, not merely left in the history by an earlier turn or agent step. */
export function lastMessageHasImage(body: Body): boolean {
  const last = messagesOf(body)
    .filter((message) => isObject(message) && message.role !== 'system' && message.role !== 'developer')
    .at(-1);
  return isObject(last) && last.role === 'user' && hasImage(last);
}

/** Count every image part across all messages, using the same image shape as stripImages. */
export function countImages(body: Body): number {
  let count = 0;
  for (const message of messagesOf(body)) {
    if (!isObject(message) || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (isImage(part)) count += 1;
    }
  }
  return count;
}
