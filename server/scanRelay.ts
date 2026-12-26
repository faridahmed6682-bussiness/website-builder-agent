/* Phone-scan relay: desktop extension creates a one-time session,
 * phone opens QR link and uploads one document photo, extension
 * polls, OCRs locally, then DELETEs. Image lives only in memory,
 * max 10 minutes, one upload, never written to disk/logs. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import QRCode from 'qrcode';

export const SCAN_TTL_MS = 10 * 60 * 1000;
export const SCAN_MAX_IMAGE_CHARS = 1_800_000; // ~1.35MB binary

type Session = {
  owner: string; secretHash: Buffer; expires: number;
  image: string | null; mime: string;
};
const sessions = new Map<string, Session>();

function hash(s: string): Buffer { return createHash('sha256').update(s).digest(); }
function sweep(now = Date.now()): void {
  for (const [id, s] of sessions) if (s.expires <= now) sessions.delete(id);
}
export function _scanSessionCount(): number { sweep(); return sessions.size; }

const PAGE = `<!doctype html><html lang="bn"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>কাগজ স্ক্যান</title>
<body style="font-family:system-ui;background:#111;color:#fff;padding:20px;text-align:center">
<h2>📄 কাগজের ছবি তুলুন</h2>
<p>ছবি শুধু আপনার desktop extension-এ যাবে, কাজ শেষে মুছে যাবে।</p>
<input id="f" type="file" accept="image/*" capture="environment" style="font-size:18px">
<p id="s"></p>
<script>
const id=location.pathname.split('/').pop();
const secret=new URLSearchParams(location.hash.slice(1)).get('k')||'';
document.getElementById('f').onchange=async e=>{
 const file=e.target.files[0]; if(!file)return;
 const s=document.getElementById('s'); s.textContent='পাঠানো হচ্ছে…';
 const bmp=await createImageBitmap(file);
 const scale=Math.min(1,1600/Math.max(bmp.width,bmp.height));
 const c=document.createElement('canvas');
 c.width=Math.round(bmp.width*scale); c.height=Math.round(bmp.height*scale);
 c.getContext('2d').drawImage(bmp,0,0,c.width,c.height);
 const data=c.toDataURL('image/jpeg',0.82);
 const r=await fetch('/api/scan/sessions/'+id+'/upload',{method:'POST',
  headers:{'Content-Type':'application/json','x-scan-secret':secret},
  body:JSON.stringify({image:data})});
 s.textContent=r.ok?'✓ পাঠানো হয়েছে। Desktop-এ দেখুন।':'⚠ হয়নি — QR আবার scan করুন।';
};
</script></html>`;

export function mountScanRelay(
  app: Express,
  opts: { ownerOf: (req: Request) => string | null; publicOrigin: (req: Request) => string },
): void {
  const authed = (req: Request, res: Response): string | null => {
    const owner = opts.ownerOf(req);
    if (!owner) { res.status(401).json({ success: false, error: 'pairing-required' }); return null; }
    return owner;
  };

  app.post('/api/scan/sessions', async (req, res) => {
    const owner = authed(req, res); if (!owner) return;
    sweep();
    if ([...sessions.values()].filter((s) => s.owner === owner).length >= 3) {
      res.status(429).json({ success: false, error: 'too-many-sessions' }); return;
    }
    const id = randomBytes(12).toString('hex');
    const secret = randomBytes(24).toString('base64url');
    const expires = Date.now() + SCAN_TTL_MS;
    sessions.set(id, { owner, secretHash: hash(secret), expires, image: null, mime: '' });
    const url = `${opts.publicOrigin(req)}/scan/${id}#k=${secret}`;
    const qr = await QRCode.toDataURL(url, { width: 280, margin: 1 }).catch(() => '');
    res.json({ success: true, id, url, qr, expires });
  });

  app.get('/scan/:id', (req, res) => {
    sweep();
    if (!sessions.has(req.params.id)) { res.status(410).send('মেয়াদ শেষ — desktop থেকে নতুন QR নিন।'); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(PAGE);
  });

  app.post('/api/scan/sessions/:id/upload', (req, res) => {
    sweep();
    const s = sessions.get(req.params.id);
    const secret = String(req.headers['x-scan-secret'] ?? '');
    if (!s || !secret || !timingSafeEqual(hash(secret), s.secretHash)) {
      res.status(403).json({ success: false, error: 'bad-session' }); return;
    }
    if (s.image) { res.status(409).json({ success: false, error: 'already-uploaded' }); return; }
    const image = String((req.body as { image?: unknown })?.image ?? '');
    const m = image.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (!m || image.length > SCAN_MAX_IMAGE_CHARS) {
      res.status(413).json({ success: false, error: 'image-too-large-or-bad' }); return;
    }
    s.image = image; s.mime = m[1];
    res.json({ success: true });
  });

  app.get('/api/scan/sessions/:id', (req, res) => {
    const owner = authed(req, res); if (!owner) return;
    sweep();
    const s = sessions.get(req.params.id);
    if (!s || s.owner !== owner) { res.status(404).json({ success: false, error: 'not-found' }); return; }
    res.setHeader('Cache-Control', 'no-store');
    const image = s.image;
    if (image) sessions.delete(req.params.id); // consume-once
    res.json({ success: true, ready: Boolean(image), image, expires: s.expires });
  });

  app.delete('/api/scan/sessions/:id', (req, res) => {
    const owner = authed(req, res); if (!owner) return;
    const s = sessions.get(req.params.id);
    if (s && s.owner === owner) sessions.delete(req.params.id);
    res.json({ success: true, deleted: true });
  });
}
