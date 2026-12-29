/** [pi-model-router patch-62] 用户可见时间按本机时区显示（YYYY-MM-DD HH:mm）；无效值显示「未知」。 */
export function formatDiagnosticTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "未知";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 把非法字符转义到单行：反斜杠翻倍，控制字符写成 \uXXXX，避免换行/逃逸破坏输出。 */
export function displayPath(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(
      /[\u0000-\u001f\u007f]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
}
