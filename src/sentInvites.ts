// The invite codes you made that nobody has answered yet, over all your projects: so that the inviter
// sees what is awaited, and an answer code finds its project whichever window it is entered in.
// Nothing here is secret: a code holds an address and a public key. No vscode import.
import { validKeyId } from './inviteCode';

export interface SentInvite {
  /** The invite's key id, which its answer carries too. */
  id: string;
  /** The project folder the invite was made in. */
  root: string;
  /** That project's .git/overtex folder, where the invite's key is. */
  dir: string;
  /** The code, to copy again. */
  code: string;
  since: number;
}

/** How many are remembered; the oldest go first. */
const KEEP = 100;

/** The stored list, without anything that does not look like an invite. */
export function readSent(stored: unknown): SentInvite[] {
  return (Array.isArray(stored) ? stored : []).filter(
    (x): x is SentInvite =>
      !!x &&
      validKeyId(x.id) &&
      typeof x.root === 'string' &&
      typeof x.dir === 'string' &&
      typeof x.code === 'string' &&
      x.code.startsWith('overtex-invite:') &&
      typeof x.since === 'number'
  );
}

export function withSent(list: SentInvite[], invite: SentInvite): SentInvite[] {
  return [...list.filter((i) => i.id !== invite.id), invite].slice(-KEEP);
}

export function withoutSent(list: SentInvite[], id: string): SentInvite[] {
  return list.filter((i) => i.id !== id);
}
