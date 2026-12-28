import { predictStoredContent, type SentMention } from "../../client/rest/messageDelivery";
import type { AdapterToolsProtocol } from "../../contracts/protocols";
import { UnsupportedFeatureError } from "../../core/errors";
import { resolveMentions } from "../../runtime/formatters";
import type { PlatformMessage } from "../../runtime/types";

/** Whether `bandAgentId` posted one of `contents` in the room after `message`. */
export async function hasPosted(contents: readonly string[], bandAgentId: string, message: PlatformMessage, tools: AdapterToolsProtocol): Promise<boolean> {
  if (contents.length === 0) return false;
  for await (const entry of postsSince(message, tools)) {
    if (entry.senderId === bandAgentId && entry.messageType === "text" && contents.some((content) => isStoredAs(content, entry))) return true;
  }
  return false;
}

/** The room's posts from `message` on, newest page first. */
async function* postsSince(message: PlatformMessage, tools: AdapterToolsProtocol): AsyncGenerator<PlatformMessage> {
  if (!tools.readRoomHistory) throw new UnsupportedFeatureError("The room's history can't be read, so an earlier reply can't be ruled out");
  const isLater = ({ createdAt }: PlatformMessage) => createdAt.getTime() >= message.createdAt.getTime();
  let cursor: string | null | undefined;
  do {
    const page = await tools.readRoomHistory(cursor ? { cursor } : {});
    // The turn's own message is pinned to the top of every page.
    const posts = page.messages.filter(({ id }) => id !== message.id);
    yield* posts.filter(isLater);
    cursor = posts.every(isLater) ? page.nextCursor : null;
  } while (cursor);
}

/** Whether `stored` is the post `sent` as a room's history shows it: Band rewrites its mentions, or puts them in front. */
function isStoredAs(sent: string, { content, metadata }: PlatformMessage): boolean {
  const mentions = (Array.isArray(metadata.mentions) ? metadata.mentions : []) as SentMention[];
  const stored = predictStoredContent(sent, mentions);
  return [stored, resolveMentions(stored, metadata)].some((form) => form.trim() === content.trim());
}
