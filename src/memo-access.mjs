import {isSelfMention} from './balance-access.mjs';
// Addressing is required for every group memo command, not just contextual extraction.
// Owner/private ACLs are still enforced by MemoStore.context after this routing check.
export function memoAddressed(kind,event,selfId){
 return kind==='private'||(kind==='group'&&isSelfMention(event,selfId));
}
