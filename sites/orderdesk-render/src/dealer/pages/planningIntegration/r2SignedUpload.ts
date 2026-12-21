// Both desktop and mobile pass the legacy object name. Only the chassis goes
// to Orderdesk. The server owns the bucket, key prefix, signing and validation.
export const uploadToR2WithAwsV4 = async (path: string, file: File): Promise<string> => {
  const chassis = /^schedule\/([^/]+)\.png$/.exec(path)?.[1];
  if (!chassis) throw new Error("凭证路径无效");
  const response = await fetch("/api/dealer/upload?" + new URLSearchParams({ chassis }), {
    method: "POST",
    body: file,
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.url) {
    throw new Error(result?.error || `凭证上传失败 (${response.status})`);
  }
  return result.url;
};
