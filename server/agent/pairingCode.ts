import crypto from 'crypto';
const TTL=600_000, MAX_ATTEMPTS=5;
let cur:{hash:Buffer,expires:number,attempts:number}|null=null;
const hash=(c:string)=>crypto.createHash('sha256').update('divepilot-pair:'+c).digest();
export function createPairingCode(now=Date.now()):{code:string,expiresInSeconds:number}{
 const code=String(crypto.randomInt(0,1_000_000)).padStart(6,'0');
 cur={hash:hash(code),expires:now+TTL,attempts:0};
 return {code,expiresInSeconds:TTL/1000};
}
export function redeemPairingCode(code:string,now=Date.now()):boolean{
 if(!cur||now>cur.expires){cur=null;return false;}
 if(!/^\d{6}$/.test(code))return false;
 cur.attempts++;
 const ok=crypto.timingSafeEqual(hash(code),cur.hash);
 if(ok||cur.attempts>=MAX_ATTEMPTS)cur=null;
 return ok;
}
export function _resetPairingCodeForTest(){cur=null;}
