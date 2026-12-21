import { createHash } from 'node:crypto';
import { AwsClient } from 'aws4fetch';
import { bodyLimit } from 'hono/body-limit';

const publicBase = 'https://pub-796d2057d4084204a0867f08cb661e30.r2.dev';
const sizeLimit = 20 * 1024 * 1024;
const normalize = value => String(value ?? '').trim().toUpperCase();
const approved = value => ['TRUE', '1', 'APPROVED', 'YES', '已批准'].includes(normalize(value));

// Mirror the signed-change checks used on the two voucher pages. A direct
// request cannot write unrelated R2 objects, even with a valid session.
export function matchesTicket(ticket, chassis) {
  return ticket && !ticket.deleted
    && normalize(ticket.chassis ?? ticket.Chassis ?? ticket.vinNumber) === chassis
    && /(?:^|[^a-z])signed(?:$|[^a-z])|签字后更改/i.test(ticket.type)
    && (['APPROVED', '已批准'].includes(normalize(ticket.status))
      || (approved(ticket.approvals?.techApproved) && approved(ticket.approvals?.productionApproved)));
}

// The old object names end in .png even for a phone photo or PDF. Select
// the Content-Type from the bytes so a caller cannot publish HTML or SVG.
function voucherType(data) {
  const head = data.toString('latin1', 0, 16);
  if (head.startsWith('%PDF-')) return 'application/pdf';
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (/^GIF8[79]a/.test(head)) return 'image/gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
  if (head.startsWith('BM')) return 'image/bmp';
  if (/^(II\x2a\0|MM\0\x2a)/.test(head)) return 'image/tiff';
  if (head.slice(4, 8) === 'ftyp') {
    const brand = head.slice(8, 12);
    if (/^avi[fs]$/.test(brand)) return 'image/avif';
    if (/^hei[cx]|^hev[cx]/.test(brand)) return 'image/heic';
    if (brand === 'mif1' || brand === 'msf1') return 'image/heif';
  }
}

// Register behind the dealer write-permission and same-origin guards.
export function registerDealerUpload(app, env, portal) {
  const tooLarge = c => c.json({ error: '凭证大小不能超过 20 MiB' }, 413);
  app.post('/api/dealer/upload', bodyLimit({ maxSize: sizeLimit, onError: tooLarge }), async c => {
    const chassis = normalize(c.req.query('chassis'));
    if (!/^[A-Z0-9][A-Z0-9_-]{0,63}$/.test(chassis)) return c.json({ error: '底盘号无效' }, 400);
    const { R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey, R2_ENDPOINT: endpoint } = env;
    if (!accessKeyId || !secretAccessKey || !endpoint) return c.json({ error: 'Orderdesk 尚未配置 R2 凭证上传' }, 503);
    const url = URL.parse(endpoint);
    const base = URL.parse(env.R2_PUBLIC_BASE || env.VITE_R2_PUBLIC_BASE || publicBase);
    if (!url?.hostname.endsWith('.r2.cloudflarestorage.com')
        || [url, base].some(u => u?.protocol !== 'https:' || u.username || u.password || u.search || u.hash)) {
      return c.json({ error: 'R2 地址配置无效' }, 503);
    }
    const data = Buffer.from(await c.req.arrayBuffer());
    if (data.length > sizeLimit) return tooLarge(c);
    const contentType = voucherType(data);
    if (!contentType) return c.json({ error: '请选择照片、位图或 PDF 文件' }, 415);

    try {
      const tickets = await portal.get('mes/requisitionTickets');
      if (!Object.values(tickets || {}).some(ticket => matchesTicket(ticket, chassis))) {
        return c.json({ error: '此底盘号没有已批准的签字后更改请求' }, 403);
      }
      const key = `schedule/${chassis}.png`;
      const bucketPath = url.pathname.replace(/\/+$/, '') || '/scheduling';
      url.pathname = `${bucketPath}/${key}`;
      const client = new AwsClient({ accessKeyId, secretAccessKey, region: env.R2_REGION || 'auto', service: 's3' });
      const signed = await client.sign(url.href, {
        method: 'PUT', body: data, redirect: 'error', signal: AbortSignal.timeout(60000), aws: { allHeaders: true },
        headers: { 'content-type': contentType, 'x-amz-content-sha256': createHash('sha256').update(data).digest('hex') },
      });
      const result = await fetch(signed);
      await result.body?.cancel();
      if (!result.ok) return c.json({ error: `R2 上传失败 (${result.status})` }, 502);
      const uploaded = base.href.replace(/\/+$/, '') + '/' + key;
      if (c.get('planning')?.mobileOnly) {
        await portal.patch('planningTargets/chinesespec/' + chassis, {
          chassis, isChangedConfig: true, replacementVoucherUrl: uploaded,
          replacementVoucherUploadedAt: new Date().toISOString(),
        });
      }
      return c.json({ url: uploaded });
    } catch {
      return c.json({ error: '核对请求或上传凭证时连接失败，请稍后重试' }, 502);
    }
  });
}
