// What the GitLab and Gitea clients share. No vscode import.

/** A failed call to a Git server's API, with the HTTP status and a message the person can act on. */
export class ForgeError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/**
 * What to do with an access token after a call made with it: `forget` one the server does not know,
 * `ask` about one that may lack a permission (or you may lack it yourself), `keep` one it took.
 * `unsure`: no answer (0) or the server's own trouble, which says nothing about the token.
 * `status` is not set when the call worked.
 */
export function tokenVerdict(status: number | undefined): 'keep' | 'forget' | 'ask' | 'unsure' {
  if (status === 401) {
    return 'forget';
  }
  if (status === 403) {
    return 'ask';
  }
  return status !== undefined && (status < 200 || status >= 500) ? 'unsure' : 'keep';
}

export interface CreatedProject {
  /** owner/name (or namespace/name) */
  path: string;
  sshUrl: string;
  httpUrl: string;
}

export type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; redirect?: 'error' }
) => Promise<{
  status: number;
  json(): Promise<unknown>;
}>;
