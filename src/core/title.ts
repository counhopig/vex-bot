export function cleanTitle(raw: string): string {
  const firstLine = raw.trim().split("\n")[0] ?? "";
  return firstLine
    .replace(/^(?:标题|title)[:：]\s*/i, "")
    .replace(/["'“”‘’「」《》]/g, "")
    .trim()
    .slice(0, 20);
}
