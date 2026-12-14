// Code point arithmetic over UTF-16 strings. Text limits count code points, so a surrogate pair
// counts once and is never split.

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/** UTF-16 index just after the code point that starts at `index`. */
export function nextIndex(text: string, index: number): number {
  const pair =
    isHighSurrogate(text.charCodeAt(index)) &&
    isLowSurrogate(text.charCodeAt(index + 1));
  return pair ? index + 2 : index + 1;
}

/** UTF-16 index where the code point that ends just before `index` starts. */
export function previousIndex(text: string, index: number): number {
  const pair =
    index >= 2 &&
    isLowSurrogate(text.charCodeAt(index - 1)) &&
    isHighSurrogate(text.charCodeAt(index - 2));
  return pair ? index - 2 : index - 1;
}

/** The number of Unicode code points in `text`, the unit every text length limit counts in. */
export function codePointCount(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index = nextIndex(text, index)) {
    count++;
  }
  return count;
}
