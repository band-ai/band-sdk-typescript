/**
 * `value` without the slashes that end it. A loop, not `/\/+$/`: that pattern
 * rescans a long run of slashes from each one when the run does not end the string.
 */
export function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
}
