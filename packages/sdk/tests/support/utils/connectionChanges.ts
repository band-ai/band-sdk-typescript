import type { BandLink, LinkConnectionChange } from "../../../src/platform/BandLink";
import { RecordLog } from "./recordLog";

/** Records every connection change `link` reports, in order. */
export function recordConnectionChanges(link: BandLink): RecordLog<LinkConnectionChange> {
  const changes = new RecordLog<LinkConnectionChange>();
  link.onConnectionChange((change) => changes.record(change));
  return changes;
}
