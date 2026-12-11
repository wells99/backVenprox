export const creditLimit=999999999;
// Older writers timestamped the entry and its outbox event in separate clock reads.
export function hasCreditClockDifference(type:string,payload:unknown,occurredAt:string):boolean {
  if(type!=='credit.recorded.v1'||!payload||typeof payload!=='object'||!('entry' in payload))return false;
  const entry=payload.entry;
  if(!entry||typeof entry!=='object'||!('occurred_at' in entry)||typeof entry.occurred_at!=='string')return false;
  const at=Date.parse(entry.occurred_at),envelopeAt=Date.parse(occurredAt);
  return Number.isFinite(at)&&Number.isFinite(envelopeAt)&&at<envelopeAt;
}
export function creditAfter(before:number,delta:number):number|undefined {
  if(!Number.isSafeInteger(before)||!Number.isSafeInteger(delta))return undefined;
  const after=BigInt(before)+BigInt(delta);
  return after<0n||after>BigInt(creditLimit)?undefined:Number(after);
}
