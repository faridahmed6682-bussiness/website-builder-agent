import crypto from 'crypto';
const TTL=600_000, MAX_ATTEMPTS=5;
export type PairingCodeScope='owner'|'extension';
let cur:{hash:Buffer,expires:number,attempts:number,scope:PairingCodeScope}|null=null;
const hash=(c:string)=>crypto.createHash('sha256').update('divepilot-pair:'+c).digest();
export function createPairingCode(now=Date.now(),scope:PairingCodeScope='owner'):{code:string,expiresInSeconds:number,scope:PairingCodeScope}{
 const code=String(crypto.randomInt(0,1_000_000)).padStart(6,'0');
 cur={hash:hash(code),expires:now+TTL,attempts:0,scope};
 return {code,expiresInSeconds:TTL/1000,scope};
}
/* Scope is bound server-side at mint time: an extension-scoped code
 * can never adopt owner, whatever Origin the redeem request claims
 * (Origin is attacker-controlled outside a browser). */
export function redeemPairingCodeScoped(code:string,now=Date.now()):PairingCodeScope|null{
 if(!cur||now>cur.expires){cur=null;return null;}
 if(!/^\d{6}$/.test(code))return null;
 cur.attempts++;
 const ok=crypto.timingSafeEqual(hash(code),cur.hash);
 const scope=ok?cur.scope:null;
 if(ok||cur.attempts>=MAX_ATTEMPTS)cur=null;
 return scope;
}
export function redeemPairingCode(code:string,now=Date.now()):boolean{
 return redeemPairingCodeScoped(code,now)!==null;
}
export function _resetPairingCodeForTest(){cur=null;}
