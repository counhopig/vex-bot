export function cleanTitle(raw: string): string {
  const firstLine = raw.split(/\r?\n/).find((line) => line.trim()) ?? "";
  return firstLine
    .replace(/^(?:标题|title)[:：]\s*/i, "")
    .replace(/\s+/gu, " ")
    .replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "")
    .slice(0, 20);
}
