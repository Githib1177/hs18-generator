// Re-run the existing same-card update at the saved arrival time.
export const releaseQueue='hs18:wallet:release:v1';
const fields=['id','resId','voucher','apt','arrival','departure'];
export const releaseMember=reference=>JSON.stringify(Object.fromEntries(fields.map(key=>[key,String(reference[key]??'')])));
export function queueWalletRelease(store,reference,releaseAt){
 return store(['ZADD',releaseQueue,releaseAt,releaseMember(reference)]);
}
export function scheduledWalletRelease(store,reference){
 return store(['ZSCORE',releaseQueue,releaseMember(reference)]);
}
export function moveScheduledWalletRelease(store,reference,releaseAt){
 return store(['ZADD',releaseQueue,'XX',releaseAt,releaseMember(reference)]);
}
const rescheduleDue="local score=redis.call('ZSCORE',KEYS[1],ARGV[1]); if score and tonumber(score)<=tonumber(ARGV[2]) then return redis.call('ZADD',KEYS[1],ARGV[3],ARGV[1]) end return 0";
const finishDue="local score=redis.call('ZSCORE',KEYS[1],ARGV[1]); if score and tonumber(score)<=tonumber(ARGV[2]) then return redis.call('ZREM',KEYS[1],ARGV[1]) end return 0";
export async function releaseDueWallets({store,now,refresh}){
 const due=await store(['ZRANGEBYSCORE',releaseQueue,'-inf',now,'LIMIT',0,8]);
 const results=await Promise.all(due.map(async member=>{
  try{
   const reference=JSON.parse(member);
   // Terminal dates leave the queue, including jobs missed during a prolonged outage.
   const ended=Date.parse(reference.departure)+86400000<=now;
   const result=ended?null:await refresh(reference);
   if(!ended&&(!result?.googleReadbackVerified||result.state==='pending'||['link_pending','delivery_pending'].includes(result.noticeStatus))){
    // Rotate unfinished jobs so a reservation missing data cannot hide a due arrival.
    await store(['EVAL',rescheduleDue,1,releaseQueue,member,now,Math.max(now+60000,Date.parse(result?.releaseAt)||0)]);
    return 'retry';
   }
   await store(['EVAL',finishDue,1,releaseQueue,member,now]);
   return ended?'expired':result.state;
  }catch{return 'retry';}
 }));
 return {due:due.length,released:results.filter(s=>s==='ready').length,
  pending:results.filter(s=>s==='pending').length,retry:results.filter(s=>s==='retry').length};
}
