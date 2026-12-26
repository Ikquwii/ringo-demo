// Match punctuation and spacing differences, while keeping different alphabets distinct.
export function registryKey(value) {
  return value
    .normalize("NFKC")
    .toUpperCase()
    .replace(/Ё/g, "Е")
    .replace(/[^\p{L}\p{N}]+/gu, "")
}

// A stable partition number keeps each lookup small on mobile.
export function shard(full) {
  let slot = 0
  for (const char of registryKey(full)) slot = (slot * 31 + char.codePointAt(0)) % 128
  return slot.toString(16).padStart(2, "0")
}
