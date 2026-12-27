// Overtex: Share Changes / Get Changes. One click saves your edits as a version, gets your co-authors'
// versions from every remote and sends the result to your own online copy, through the built-in Git
// extension so that its sign-in and credential handling apply.
import * as vscode from 'vscode';
import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { API, GitExtension, Repository } from './types/git';
import {
  coauthorRef,
  commitMessage,
  describeGitError,
  isBuildOutput,
  missingIgnoreLines,
  needsIdentity,
  pushRemote,
  startingRef,
  syncStatus,
  unrelatedHistories,
  withIgnoreLines,
} from './shared/gitSync';
import { GitHubClient, GitHubError, normalizeUsername, parseGitHubRemote, repoNameFor, validRepoName, type GitHubRepo } from './shared/github';
import { CreatedProject, ForgeError, tokenVerdict } from './shared/forge';
import { CODEBERG_HOST_KEY, CODEBERG_WEB, GiteaClient } from './shared/gitea';
import { GitLabClient, GitLabError, validProjectName } from './shared/gitlab';
import { guessOwnHost, type HostEvidence, type HostGuess } from './ownHost';
import {
  READ_ONLY_PUSH_URL,
  coauthorRemoteName,
  coauthorUrl,
  encodeCode,
  hostKeyFingerprint,
  isBuiltinHost,
  isOurSshCommand,
  knownHosts,
  normalizeHostKey,
  normalizePublicKey,
  parseCode,
  parseRemote,
  safeConfigPath,
  sameCopy,
  sshCommand,
  sshConfig,
  validHostname,
  serverPath,
  validKeyId,
  validPort,
  webOrigin,
  type AliasEntry,
  type BuiltinHost,
  type Code,
  type Host,
  type HostedRepo,
} from './inviteCode';
import { readSent, withSent, withoutSent, type SentInvite } from './sentInvites';
import { SteadyState } from './steadyState';
import { tellNoGit } from './tell';
import { newProjectFolder, openProjectFolder, projectsBase } from './projectFolder';
import { WAIT_FOR, clearWaiting, readProblem, readWaiting, stillLooking, writeWaiting, type ReadProblem, type Waiting } from './waiting';

export interface SyncArgs {
  /** A file or folder inside the repository; the active file's repository otherwise. */
  uri?: vscode.Uri;
  /** Skips the message box (tests, keybindings). */
  message?: string;
}

export interface InviteArgs extends SyncArgs {
  /** Skips the username box. */
  username?: string;
  /** Skips the name box when a new GitHub repository has to be made. */
  repoName?: string;
}

export interface CodeArgs extends SyncArgs {
  /** Skips the paste box. */
  code?: string;
  /** Skips the confirmations (tests). */
  yes?: boolean;
  /** Skips the name box when a new online copy has to be made. */
  repoName?: string;
  /** Where to make a new online copy, instead of working it out (tests). */
  host?: BuiltinHost;
  /** A Git server of your own (its https address), instead of asking for it (tests). */
  server?: string;
  /** With server: what that server runs, and with yes, what an unknown server of your copy runs (tests). GitLab if not given. */
  forge?: Forge;
  /** With host: reach a new GitLab copy over ssh rather than https (tests). */
  ssh?: boolean;
  /** The projects folder to make a new project in, instead of asking where it goes (end-to-end tests only). */
  folder?: string;
}

/** An open project that waits for a co-author to enter its answer code. */
interface WaitingProject {
  repo: Repository;
  dir: string;
  waiting: Waiting;
  /** What went wrong at the last look, for the status item; not set while it is only waiting. */
  problem?: string;
  /** Problems this window already warned about on its own. */
  warned?: Set<string>;
}

/** How often Overtex looks whether a co-author let you in: while the window is in front, and when it comes back. */
const WAITING_EVERY = 5 * 60_000;
const WAITING_FOCUS_EVERY = 60_000;

interface Deps {
  /** The main document's PDF, absolute, if there is a main document. */
  builtPdf: () => string | undefined;
  requireTrust: (action: string) => boolean;
  log: (text: string) => void;
  /** Saves unsaved files without building for each; gives those that could not be saved. */
  saveDocuments: (which: (d: vscode.TextDocument) => boolean) => Promise<vscode.TextDocument[]>;
  /** The status item is for LaTeX projects; other Git repositories in the window don't get it. */
  showStatus: () => boolean;
  onDidChangeShowStatus: vscode.Event<void>;
}

/** Thrown to end a flow after the person has already been told why. */
class Stop extends Error {}

/** Thrown to end a flow with a message for the person. */
class Refusal extends Error {}

const GITLAB_TOKEN = 'overtex.gitlabToken';
const GITLAB_WEB = 'https://gitlab.com';
/** globalState: the Git servers of your own Overtex has used, as ServerRecord[]. */
const SERVERS = 'overtex.gitServers';
/** globalState: the invite codes you made that are not answered yet, as SentInvite[]. */
const SENT = 'overtex.sentInvites';

/** What a server other than GitHub runs. Forgejo (Codeberg's) answers like Gitea. */
type Forge = 'gitlab' | 'gitea';

/**
 * Where your own copy is kept: GitHub, or a GitLab, Gitea or Forgejo server (gitlab.com, Codeberg or
 * your own) by web address.
 */
type Server = { kind: 'github' } | { kind: Forge; web: string };

/** The calls Overtex makes to a GitLab or Gitea server. */
interface ForgeClient {
  createPrivateProject(name: string): Promise<CreatedProject>;
  getProject(projectPath: string): Promise<CreatedProject>;
  addDeployKey(projectPath: string, title: string, key: string): Promise<'added' | 'already'>;
}

interface OwnCopy {
  /** How a co-author's Git reaches it: what goes into your codes. */
  repo: HostedRepo;
  /** Where Overtex makes copies and gives read access. */
  server: Server;
}

interface ServerRecord {
  /** https origin (plus path, for a server under a sub-path), no trailing slash. */
  web: string;
  kind: Forge;
  /** The ssh address the server gives for its projects, which may differ from the web one. */
  sshHost: string;
  sshPort?: number;
  /** Its ed25519 ssh host key, once known. */
  hostKey?: string;
}

function isServerRecord(x: any): x is ServerRecord {
  return (
    !!x &&
    (x.kind === 'gitlab' || x.kind === 'gitea') &&
    typeof x.web === 'string' &&
    webOrigin(x.web) === x.web &&
    validHostname(x.sshHost) &&
    (x.sshPort === undefined || validPort(x.sshPort)) &&
    (x.hostKey === undefined || normalizeHostKey(x.hostKey) === x.hostKey)
  );
}

/** gitlab.com and the GitLab servers of your own Overtex has used (web addresses only, never a secret). */
export function gitlabServers(context: vscode.ExtensionContext): string[] {
  const list = context.globalState.get<unknown[]>(SERVERS);
  const own = (Array.isArray(list) ? list : []).filter(isServerRecord).filter((s) => s.kind === 'gitlab').map((s) => s.web);
  return [GITLAB_WEB, ...own.filter((w) => w !== GITLAB_WEB)];
}

/** Codeberg, known without asking: its ssh host key is the one Codeberg documents. */
const CODEBERG: ServerRecord = { web: CODEBERG_WEB, kind: 'gitea', sshHost: 'codeberg.org', hostKey: CODEBERG_HOST_KEY };

/** Each server's token under its own name; gitlab.com keeps the name it always had. */
export function tokenKey(web: string): string {
  return web === GITLAB_WEB ? GITLAB_TOKEN : `overtex.token.${web}`;
}


/** Asks for an access token for a GitLab or Gitea server. Does not keep it. */
export async function askToken(kind: Forge, web: string, purpose: string): Promise<string | undefined> {
  const site = serverName({ kind, web });
  const how =
    kind === 'gitlab'
      ? 'with the "api" scope (GitLab: Preferences > Access tokens)'
      : 'with "repository" and "user" set to Read and Write (Settings > Applications > Generate New Token)';
  const token = await vscode.window.showInputBox({
    title: `Access token for ${site}`,
    prompt: `${purpose}, Overtex needs an access token for ${web} ${how}. It is sent only to ${site}, and VS Code keeps it in its secret storage.`,
    password: true,
    ignoreFocusOut: true,
  });
  return token?.trim() || undefined;
}

/** An ed25519 key for `name` (host, or [host]:port) in your own known_hosts, if there is one. */
function knownHostKey(name: string): Promise<string | undefined> {
  const file = (process.env.OVERTEX_E2E && process.env.OVERTEX_E2E_KNOWN_HOSTS) || path.join(os.homedir(), '.ssh', 'known_hosts');
  if (!fs.existsSync(file)) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    execFile('ssh-keygen', ['-F', name, '-f', file], { timeout: 10000 }, (err, stdout) => {
      resolve(err ? undefined : firstHostKey(stdout));
    });
  });
}

/** Asks the server itself for its ed25519 host key (what ssh does on a first connection). */
function scanHostKey(host: string, port: number | undefined): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('ssh-keyscan', ['-T', '10', '-t', 'ed25519', ...(port ? ['-p', String(port)] : []), host], { timeout: 20000 }, (err, stdout) => {
      resolve(err ? undefined : firstHostKey(stdout));
    });
  });
}

/** The first ed25519 key in known_hosts-style lines. */
function firstHostKey(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const m = /^\S+ ssh-ed25519 (\S+)/.exec(line.trim());
    const key = m && normalizeHostKey(m[1]);
    if (key) {
      return key;
    }
  }
  return undefined;
}

export function registerGitSync(context: vscode.ExtensionContext, deps: Deps): void {
  const sync = new GitSync(context, deps);
  context.subscriptions.push(
    sync,
    vscode.commands.registerCommand('overtex.shareChanges', (args?: CodeArgs | vscode.Uri) => sync.share(asArgs(args))),
    vscode.commands.registerCommand('overtex.getChanges', (args?: SyncArgs | vscode.Uri) => sync.get(asArgs(args))),
    vscode.commands.registerCommand('overtex.inviteCoauthor', (args?: InviteArgs | vscode.Uri) => sync.invite(asArgs(args))),
    vscode.commands.registerCommand('overtex.createInviteCode', (args?: CodeArgs | vscode.Uri) => sync.createInviteCode(asArgs(args))),
    vscode.commands.registerCommand('overtex.enterInviteCode', (args?: CodeArgs | vscode.Uri) => sync.enterInviteCode(asArgs(args))),
    // The status item's command; not in the command palette.
    vscode.commands.registerCommand('overtex.waitingForCoauthor', (args?: SyncArgs) => sync.openWaiting(asArgs(args))),
    vscode.commands.registerCommand('overtex.sentInvites', (args?: SyncArgs) => sync.openSent(asArgs(args)))
  );
  void sync.start();
}

function asArgs<T extends SyncArgs>(args?: T | vscode.Uri): T {
  return (args instanceof vscode.Uri ? { uri: args } : args ?? {}) as T;
}

class GitSync implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('overtex.sync', vscode.StatusBarAlignment.Left, 49);
  private readonly disposables: vscode.Disposable[] = [this.item];
  private repoListener: vscode.Disposable | undefined;
  private api: API | undefined;
  private busy = false;
  private started = false;
  private retry: vscode.Disposable | undefined;
  private readonly waitingItem = vscode.window.createStatusBarItem('overtex.waiting', vscode.StatusBarAlignment.Left, 47);
  private readonly sentItem = vscode.window.createStatusBarItem('overtex.sentInvites', vscode.StatusBarAlignment.Left, 46);
  private readonly state: SteadyState;
  /** Open projects waiting for a co-author, by root folder. */
  private readonly waiting = new Map<string, WaitingProject>();
  private lastLook = 0;
  private looking = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly deps: Deps
  ) {
    this.item.name = 'Overtex Sync';
    this.item.command = 'overtex.shareChanges';
    this.waitingItem.name = 'Overtex Waiting for Co-author';
    this.waitingItem.command = 'overtex.waitingForCoauthor';
    this.sentItem.name = 'Overtex Waiting for Answer Code';
    this.sentItem.command = 'overtex.sentInvites';
    this.state = new SteadyState(context.globalState);
    this.disposables.push(this.waitingItem, this.sentItem, this.state);
    this.disposables.push(deps.onDidChangeShowStatus(() => this.render()));
  }

  /** Waits for the Git extension in the background and keeps the status item current. */
  async start(): Promise<void> {
    const api = await this.gitApi();
    if (this.started) {
      return;
    }
    if (!api) {
      // The Git extension is off until the workspace is trusted, as a folder Overtex just made may be.
      if (!this.retry) {
        this.retry = vscode.extensions.onDidChange(() => void this.start());
        this.disposables.push(this.retry, vscode.workspace.onDidGrantWorkspaceTrust(() => void this.start()));
      }
      return;
    }
    this.started = true;
    this.startWaiting(api);
    this.disposables.push(
      api.onDidOpenRepository(() => this.watch()),
      api.onDidCloseRepository(() => this.watch()),
      vscode.window.onDidChangeActiveTextEditor(() => this.watch()),
      // Another window may have entered the answer.
      vscode.window.onDidChangeWindowState((s) => s.focused && this.renderSent())
    );
    this.watch();
  }

  private async gitApi(): Promise<API | undefined> {
    if (this.api) {
      return this.api;
    }
    const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
    if (!ext) {
      return undefined;
    }
    try {
      const exports = ext.isActive ? ext.exports : await ext.activate();
      if (!exports.enabled) {
        return undefined;
      }
      const api = exports.getAPI(1);
      if (api.state !== 'initialized') {
        await new Promise<void>((resolve) => {
          const sub = api.onDidChangeState((state) => {
            if (state === 'initialized') {
              sub.dispose();
              resolve();
            }
          });
        });
      }
      this.api = api;
      return api;
    } catch {
      return undefined;
    }
  }

  /** The repository for the given file, else the active file, else the first workspace folder. */
  private repoFor(api: API, uri?: vscode.Uri): Repository | undefined {
    if (uri) {
      return api.getRepository(uri) ?? undefined;
    }
    const candidates = [vscode.window.activeTextEditor?.document.uri, vscode.workspace.workspaceFolders?.[0]?.uri];
    for (const candidate of candidates) {
      const repo = candidate && candidate.scheme === 'file' ? api.getRepository(candidate) : null;
      if (repo) {
        return repo;
      }
    }
    return api.repositories.length === 1 ? api.repositories[0] : undefined;
  }

  // ---- Status bar ----

  private watched: Repository | undefined;

  private watch(): void {
    const repo = this.api && this.repoFor(this.api);
    if (repo !== this.watched) {
      this.repoListener?.dispose();
      this.watched = repo;
      this.repoListener = repo?.state.onDidChange(() => this.render());
    }
    this.render();
    this.renderSent();
  }

  private render(): void {
    const repo = this.watched;
    if (!repo || !repo.state.remotes.length || !this.deps.showStatus()) {
      this.item.hide();
      return;
    }
    const head = repo.state.HEAD;
    const { text, tooltip } = syncStatus({
      changes: changeCount(repo),
      ahead: head?.ahead ?? 0,
      behind: head?.behind ?? 0,
      busy: this.busy,
    });
    this.item.text = text;
    this.item.tooltip = tooltip;
    this.item.show();
  }

  // ---- Commands ----

  async share(args: CodeArgs): Promise<void> {
    await this.run('Sharing changes', args, async (repo, branch) => {
      if (changeCount(repo)) {
        await this.offerIgnore(repo);
        const message = args.message !== undefined ? commitMessage(args.message) : commitMessage(await askMessage());
        if (message === undefined) {
          throw new Stop();
        }
        await this.withIdentity(repo, () => repo.commit(message, { all: true, postCommitCommand: null }));
      }
      const warnings = await this.getAll(repo, branch);
      if (!ownRemotes(repo).length) {
        if (!repo.state.HEAD?.commit) {
          throw new Refusal('there is nothing to share yet. Add a file to the project first.');
        }
        const own = await this.makeOwnCopy(repo, repo.state.HEAD.name ?? branch, args, 'This project has no online copy yet.');
        const text = `Overtex: the project is online, in your private copy ${own.repo.path} on ${serverName(own.server)}. To let a co-author in, use Invite Co-author (GitHub) or Create Invite Code.`;
        void (warnings.length ? vscode.window.showWarningMessage(`${text} But ${warnings.join('; ')}`) : vscode.window.showInformationMessage(text));
        return;
      }
      const remote = await this.chooseRemote(repo);
      const head = repo.state.HEAD;
      const nothing = head?.upstream?.remote === remote && head.ahead === 0;
      await repo.push(remote, head?.name ?? branch, !head?.upstream);
      done(nothing ? 'nothing new to share' : `changes shared to ${remote}`, warnings);
    }, { needsRemote: false });
  }

  async get(args: SyncArgs): Promise<void> {
    await this.run('Getting changes', args, async (repo, branch) => {
      const before = repo.state.HEAD?.commit;
      const warnings = await this.getAll(repo, branch);
      await repo.status();
      done(repo.state.HEAD?.commit === before ? 'already up to date' : 'got the latest changes', warnings);
    });
  }

  /**
   * Invites a co-author by GitHub username. If the project has no GitHub copy yet, first makes a private
   * repository under your account and sends the project there.
   */
  async invite(args: InviteArgs): Promise<void> {
    await this.run(
      'Inviting a co-author',
      args,
      async (repo, branch) => {
        const gh = await githubClient();
        const target = (await this.githubCopy(repo)) ?? asGitHubRepo((await this.publish(repo, branch, { kind: 'github' }, false, args)).repo);
        const typed =
          args.username ??
          (await vscode.window.showInputBox({
            title: `Invite a co-author to ${target.owner}/${target.name}`,
            prompt: 'Their GitHub username. GitHub emails them an invitation; once they accept, they can edit and share.',
            placeHolder: 'octocat',
            ignoreFocusOut: true,
            validateInput: (v) => (!v.trim() || normalizeUsername(v) ? undefined : 'That is not a GitHub username.'),
          }));
        if (typed === undefined) {
          throw new Stop();
        }
        const username = normalizeUsername(typed);
        if (!username) {
          throw new GitHubError(0, `"${typed}" is not a GitHub username.`);
        }
        if (username.toLowerCase() === (await gh.login()).toLowerCase()) {
          throw new GitHubError(0, 'That is your own username. Type the username of the person you want to invite.');
        }
        const result = await gh.invite(target, username);
        const link = `https://github.com/${target.owner}/${target.name}`;
        const text =
          result === 'already'
            ? `Overtex: ${username} can already edit ${target.owner}/${target.name}.`
            : `Overtex: invited ${username} to ${target.owner}/${target.name}. In VS Code with Overtex, they run Overtex: Pending Invitations (or click the invitation in the status bar) to join and open the project.`;
        void vscode.window.showInformationMessage(text, 'Copy Link').then((c) => c && vscode.env.clipboard.writeText(link));
      },
      { needsRemote: false }
    );
  }

  /**
   * Makes a code that asks a co-author to give your project read access to their copy, and that says
   * where your copy is. The code itself is not sent anywhere: you pass it on yourself. A project without
   * an online copy first gets one, on GitHub or GitLab, wherever you keep your other projects.
   */
  async createInviteCode(args: CodeArgs): Promise<string | undefined> {
    let result: string | undefined;
    await this.run(
      'Creating an invite code',
      args,
      async (repo, branch) => {
        const own =
          (await this.ownCopy(repo, args)) ??
          (await this.makeOwnCopy(repo, branch, args, 'An invite code says where your copy is, so your project needs its own online copy.'));
        const dir = await this.overtexDir(repo);
        await this.checkSshCommand(repo);
        const id = newKeyId();
        const key = await newKey(dir, id, { role: 'invite' });
        result = encodeCode({ kind: 'invite', repo: own.repo, key, id });
        await vscode.env.clipboard.writeText(result);
        await this.setSent(withSent(readSent(this.state.get(SENT)), { id, root: repo.rootUri.fsPath, dir, code: result, since: Date.now() }));
        void vscode.window.showInformationMessage(
          'Overtex: invite code copied. Send it to your co-author: they paste it with "Overtex: Enter Invite Code" and send you back an answer code, which you enter the same way. The status bar shows that you are waiting for it.'
        );
      },
      { needsRemote: false }
    );
    return result;
  }

  /**
   * Overtex: Enter Invite Code. An invite needs no open project: Overtex makes a folder for it in your
   * projects folder and opens it. With a project open it asks which of the two you mean.
   */
  async enterInviteCode(args: CodeArgs): Promise<string | undefined> {
    if (!this.deps.requireTrust('Entering an invite code')) {
      return undefined;
    }
    const text =
      args.code ??
      (await vscode.window.showInputBox({
        title: 'Enter Invite Code',
        prompt: 'Paste the code your co-author sent you.',
        placeHolder: 'overtex-invite:… or overtex-join:…',
        ignoreFocusOut: true,
        validateInput: (v) => {
          if (!v.trim()) {
            return undefined;
          }
          try {
            parseCode(v);
            return undefined;
          } catch (err) {
            return (err as Error).message;
          }
        },
      }));
    if (!text?.trim()) {
      return undefined;
    }
    let code: Code;
    try {
      code = parseCode(text);
    } catch (err) {
      void vscode.window.showWarningMessage(`Overtex: ${(err as Error).message}`);
      return undefined;
    }
    const open = vscode.workspace.workspaceFolders?.[0];
    if (code.kind === 'join') {
      return this.enterAnswer(code, args, !!open);
    }
    if (args.uri) {
      return this.connect(code, args, false);
    }
    // Only the end-to-end tests may choose the folder.
    const base = projectsBase(process.env.OVERTEX_E2E ? args.folder : undefined);
    if (open && !(process.env.OVERTEX_E2E && args.folder)) {
      const picked = await vscode.window.showQuickPick(
        [
          { label: '$(new-folder) A new folder', description: base, detail: "Starts from your co-author's files", fresh: true },
          { label: `$(folder-opened) The open project, ${open.name}`, detail: 'Only if it started from the same copy as theirs', fresh: false },
        ],
        { title: `Where should ${code.repo.path} go?`, ignoreFocusOut: true }
      );
      if (!picked) {
        return undefined;
      }
      if (!picked.fresh) {
        return this.connect(code, args, false);
      }
    }
    try {
      return await this.enterInNewFolder(code, args, base);
    } catch (err) {
      this.deps.log(`Making a project folder failed: ${err instanceof Error ? err.message : String(err)}\n`);
      void vscode.window.showErrorMessage(`Overtex: could not set up the project folder: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** Connects an answer code in the project its invite was made in, whichever project is open here. */
  private async enterAnswer(code: Code, args: CodeArgs, open: boolean): Promise<string | undefined> {
    const sent = readSent(this.state.get(SENT)).find((i) => i.id === code.id);
    if (!sent) {
      if (!open && !args.uri) {
        void vscode.window.showWarningMessage(
          'Overtex: this is an answer to an invite you made. Open the project you made the invite in (File > Open Folder…) and enter the code there.'
        );
        return undefined;
      }
      return this.connect(code, args, false);
    }
    if (!readMeta(sent.dir, sent.id)) {
      // Moved or deleted since. The open project may be that one, in its new place.
      const api = await this.gitApi();
      const here = api && this.repoFor(api, args.uri);
      const dir = here && (await this.overtexDir(here).catch(() => undefined));
      if (dir && readMeta(dir, sent.id)) {
        return this.connect(code, { ...args, uri: here.rootUri }, false);
      }
      void vscode.window.showWarningMessage(
        `Overtex: this answers an invite you made in ${sent.root}, but that project is not there any more. If you moved it, open it in its new place and enter the code there.`
      );
      return undefined;
    }
    const api = await this.gitApi();
    if (!api) {
      tellNoGit();
      return undefined;
    }
    const root = vscode.Uri.file(sent.root);
    const had = api.repositories.some((r) => r.rootUri.fsPath === sent.root);
    if (!had && !(await api.openRepository(root))) {
      const c = await vscode.window.showWarningMessage(
        `Overtex: this answers the invite you made in ${sent.root}, which Git did not open here. Open that project and enter the code there.`,
        'Open Project'
      );
      if (c) {
        await openProjectFolder(sent.root, path.basename(sent.root));
      }
      return undefined;
    }
    try {
      return await this.connect(code, { ...args, uri: root }, false);
    } finally {
      if (!had) {
        // Opened only for this: it is not a project of this window.
        await vscode.commands.executeCommand('git.close', root).then(undefined, () => undefined);
      }
    }
  }

  // ---- Invites you made, waiting for their answer ----

  /** Invites not answered yet whose project is still where it was. */
  private sent(wanted: (i: SentInvite) => boolean): SentInvite[] {
    return readSent(this.state.get(SENT)).filter((i) => {
      if (!wanted(i)) {
        return false;
      }
      const meta = readMeta(i.dir, i.id);
      return meta?.role === 'invite' && !meta.host;
    });
  }

  /** Those of the projects open in this window, for 30 days. */
  private sentHere(): SentInvite[] {
    const api = this.api;
    const open = new Set(api?.repositories.filter((r) => this.inWindow(api, r)).map((r) => r.rootUri.fsPath));
    return this.sent((i) => open.has(i.root) && Date.now() - i.since < WAIT_FOR);
  }

  private async setSent(list: SentInvite[]): Promise<void> {
    await this.state.update(SENT, list);
    this.renderSent();
  }

  private renderSent(): void {
    const n = this.sentHere().length;
    if (!n) {
      this.sentItem.hide();
      return;
    }
    this.sentItem.text = `$(key) Waiting for ${n === 1 ? 'an answer code' : `${n} answer codes`}`;
    this.sentItem.tooltip = 'Overtex: your co-author enters your invite code and sends you an answer code back. Click to enter it, or to copy the invite code again.';
    this.sentItem.show();
  }

  /** The status item for sent invites. With `uri` (tests), only gives how many that project waits for. */
  async openSent(args: SyncArgs): Promise<number | undefined> {
    if (args.uri) {
      return this.sent((i) => i.root === args.uri!.fsPath).length;
    }
    const list = this.sentHere();
    const when = (i: SentInvite) => new Date(i.since).toLocaleString();
    const one =
      list.length > 1
        ? (
            await vscode.window.showQuickPick(
              list.map((i) => ({ label: `Invite made ${when(i)}`, description: path.basename(i.root), invite: i })).reverse(),
              { title: 'Overtex: invites waiting for an answer code' }
            )
          )?.invite
        : list[0];
    if (!one) {
      this.renderSent();
      return undefined;
    }
    const c = await vscode.window.showInformationMessage(
      `Overtex: the invite you made on ${when(one)} has no answer yet. Your co-author enters the invite code with "Overtex: Enter Invite Code" and sends you an answer code.`,
      'Enter Answer Code',
      'Copy Invite Code',
      'Stop Reminding'
    );
    if (c === 'Enter Answer Code') {
      await vscode.commands.executeCommand('overtex.enterInviteCode');
    } else if (c === 'Copy Invite Code') {
      await vscode.env.clipboard.writeText(one.code);
      vscode.window.setStatusBarMessage('Overtex: invite code copied.', 4000);
    } else if (c === 'Stop Reminding') {
      // The answer still works, entered in its project.
      await this.setSent(withoutSent(readSent(this.state.get(SENT)), one.id));
    }
    return undefined;
  }

  /** Makes a project folder for an invite, connects it and opens it. A folder nothing came of is removed again. */
  private async enterInNewFolder(code: Code, args: CodeArgs, base: string): Promise<string | undefined> {
    const label = `${code.repo.path} on ${hostName(code.repo.host)}`;
    const name = code.repo.path.split('/').pop()!;
    const before = joinedFolder(base, name, code.repo);
    if (before) {
      const c = await vscode.window.showInformationMessage(`Overtex: you already entered an invite for ${label}. The project is in ${before}.`, 'Open Folder');
      if (c) {
        await openProjectFolder(before, label);
      }
      return undefined;
    }
    const api = await this.gitApi();
    if (!api) {
      tellNoGit();
      return undefined;
    }
    const target = newProjectFolder(name, base);
    fs.mkdirSync(target);
    let repo: Repository | undefined;
    let result: string | undefined;
    let removed = false;
    try {
      repo = await this.initFolder(api, target);
      result = await this.connect(code, { ...args, uri: vscode.Uri.file(target) }, true);
    } finally {
      // Cancelled, refused or failed, and the reason is on screen. Without an online copy yet, nothing is lost.
      removed = !result && (await this.removeUnused(target, repo));
    }
    if (result) {
      await openProjectFolder(target, label);
      return result;
    }
    if (removed) {
      return undefined;
    }
    const c = await vscode.window.showWarningMessage(
      `Overtex: the project is not connected to ${label} yet. Its folder ${target} is still there: open it and enter the invite code again.`,
      'Open Folder'
    );
    if (c) {
      await openProjectFolder(target, label);
    }
    return undefined;
  }

  /**
   * Starts a project in a new folder outside the open one. Not with the Git extension's own init: that
   * makes the repository but does not open one outside the workspace, and gives nothing back.
   */
  private async initFolder(api: API, target: string): Promise<Repository> {
    await new Promise<void>((resolve, reject) => {
      execFile(api.git.path, ['init', '-q'], { cwd: target }, (err, _stdout, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve()));
    });
    const repo = await api.openRepository(vscode.Uri.file(target));
    if (!repo) {
      throw new Error(`Git did not open ${target}. If VS Code asked whether you trust that folder, choose Yes and enter the code again.`);
    }
    return repo;
  }

  /** Removes a folder Overtex just made, only if it has no online copy and nothing in it but .git. */
  private async removeUnused(target: string, repo: Repository | undefined): Promise<boolean> {
    try {
      const remotes = repo ? await this.git(repo, ['remote']) : '';
      if (remotes.trim() || fs.readdirSync(target).some((f) => f !== '.git')) {
        return false;
      }
      if (repo) {
        // So that the Git extension does not go on asking about a folder that is gone.
        await vscode.commands.executeCommand('git.close', repo.rootUri).then(undefined, () => undefined);
      }
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      return true;
    } catch (err) {
      this.deps.log(`Could not remove ${target}: ${err instanceof Error ? err.message : String(err)}\n`);
      return false;
    }
  }

  /**
   * Connects a project with a co-author's. An invite: gives them read access to your copy, adds theirs as
   * a copy you get changes from, and makes the answer code. An answer: the same for the invite you made.
   * `fresh`: the project was just made for this invite, and the window that opens it says what is next.
   */
  private async connect(code: Code, args: CodeArgs, fresh: boolean): Promise<string | undefined> {
    let result: string | undefined;
    await this.run(
      'Entering an invite code',
      args,
      async (repo, branch) => {
        const dir = await this.overtexDir(repo);
        await this.checkSshCommand(repo);
        const theirs = `${code.repo.path} on ${hostName(code.repo.host)}`;
        // An answer code may be for a project that is not the one on screen: then say which.
        const project = path.basename(repo.rootUri.fsPath);
        const elsewhere = !fresh && !this.inWindow(this.api!, repo);
        const connected = coauthorRemote(repo, dir, code.repo);
        if (connected) {
          throw new Refusal(`${elsewhere ? project : 'this project'} already gets changes from ${theirs} (as ${connected}).`);
        }
        if (code.kind === 'join') {
          const meta = readMeta(dir, code.id);
          if (meta?.role !== 'invite') {
            throw new Refusal('this answer code is for an invite made in another project. Open that project and enter it there.');
          }
          if ((meta.host || meta.path) && !sameCopy(meta, code.repo)) {
            throw new Refusal(
              `this invite code was already answered for ${meta.path ?? 'another copy'}. Make a new invite code for each co-author.`
            );
          }
        }

        if (code.kind === 'invite' && !args.yes && (repo.state.HEAD?.commit || changeCount(repo))) {
          // Said before an online copy is made: two projects that started apart cannot be combined.
          const go = await vscode.window.showWarningMessage(
            `Did this project start from the same copy as ${theirs}?`,
            {
              modal: true,
              detail: `This project already has files of its own. If it started separately, Overtex cannot combine the two. In that case cancel, enter the code again and choose "A new folder".`,
            },
            'Yes, Connect'
          );
          if (!go) {
            throw new Stop();
          }
        }

        let own = await this.ownCopy(repo, args);
        if (!own) {
          if (code.kind === 'join') {
            throw new Refusal(`${elsewhere ? project : 'the project'} has no online copy of its own any more. Put it on GitHub or GitLab and make a new invite code.`);
          }
          own = await this.makeOwnCopy(
            repo,
            branch,
            args,
            `Your co-author's copy is ${theirs}. To share your changes back, your project needs its own online copy.`
          );
        }
        if (sameCopy(own.repo, code.repo)) {
          throw new Refusal('that code is for your own copy. Send it to your co-author instead.');
        }

        const ok =
          args.yes ||
          (await vscode.window.showInformationMessage(
            `Give ${theirs} read access to your copy ${own.repo.path}? Your co-author can then get your changes, but cannot change your copy.`,
            { modal: true, detail: elsewhere ? `This is for ${project} (${repo.rootUri.fsPath}), where you made the invite.` : undefined },
            'Give Read Access'
          ));
        if (!ok) {
          throw new Stop();
        }
        await this.addDeployKey(own, code.key, `Overtex co-author: ${code.repo.host}/${code.repo.path}`.slice(0, 100));

        // The key this project reads the co-author's copy with: new for an invite, the invite's for an answer.
        const readId = code.kind === 'invite' ? newKeyId() : code.id;
        const where = { host: code.repo.host, port: code.repo.port, path: code.repo.path, hostKey: code.repo.hostKey };
        const readKey =
          code.kind === 'invite'
            ? await newKey(dir, readId, { role: 'join', ...where })
            : (writeMeta(dir, readId, { role: 'invite', ...where }), undefined);
        const name = coauthorRemoteName(code.repo, repo.state.remotes.map((r) => r.name));
        await this.git(repo, ['remote', 'add', name, coauthorUrl(code.repo, readId)]);
        await this.git(repo, ['remote', 'set-url', '--push', name, READ_ONLY_PUSH_URL]);
        await this.writeSsh(repo, dir);
        await repo.status();

        if (code.kind === 'invite') {
          result = encodeCode({ kind: 'join', repo: own.repo, key: readKey!, id: code.id });
          await vscode.env.clipboard.writeText(result);
          // Nothing of theirs can be read until they enter the answer: remember that, and the answer.
          const waiting: Waiting = { remote: name, label: theirs, answer: result, since: Date.now(), told: !fresh };
          writeWaiting(dir, waiting);
          if (!fresh) {
            this.waitFor({ repo, dir, waiting });
            this.tellWaiting(waiting);
          }
        } else {
          result = name;
          await this.setSent(withoutSent(readSent(this.state.get(SENT)), code.id));
          if (!elsewhere) {
            void vscode.window
              .showInformationMessage(`Overtex: connected. You can now get changes from ${theirs}, and they from you.`, 'Get Changes')
              .then((c) => c && vscode.commands.executeCommand('overtex.getChanges', { uri: repo.rootUri }));
          } else {
            void vscode.window
              .showInformationMessage(`Overtex: connected ${project}, where you made the invite. It can now get changes from ${theirs}, and they from you.`, 'Open Project')
              .then((c) => c && openProjectFolder(repo.rootUri.fsPath, project));
          }
        }
      },
      { needsRemote: false }
    );
    return result;
  }

  // ---- Waiting for a co-author to enter the answer code ----

  private startWaiting(api: API): void {
    // The end-to-end tests check every request: they look only when the command runs.
    if (process.env.OVERTEX_E2E) {
      return;
    }
    const find = async (repo: Repository) => {
      const found = this.inWindow(api, repo) ? await this.waitingIn(repo) : undefined;
      if (!found) {
        return;
      }
      this.waitFor(found);
      if (!found.waiting.told) {
        found.waiting.told = true;
        writeWaiting(found.dir, found.waiting);
        this.tellWaiting(found.waiting);
      }
      void this.look(0);
    };
    api.repositories.forEach((r) => void find(r));
    const timer = setInterval(() => vscode.window.state.focused && void this.look(WAITING_EVERY / 2), WAITING_EVERY);
    this.disposables.push(
      { dispose: () => clearInterval(timer) },
      api.onDidOpenRepository((r) => void find(r)),
      api.onDidCloseRepository((r) => {
        this.waiting.delete(r.rootUri.fsPath);
        this.renderWaiting();
      }),
      vscode.window.onDidChangeWindowState((s) => s.focused && void this.look(WAITING_FOCUS_EVERY))
    );
  }

  /** Whether the project is one this window has open, not one the Git extension opened for a single file. */
  private inWindow(api: API, repo: Repository): boolean {
    return (
      !!vscode.workspace.getWorkspaceFolder(repo.rootUri) ||
      !!vscode.workspace.workspaceFolders?.some((f) => f.uri.scheme === repo.rootUri.scheme && api.getRepository(f.uri)?.rootUri.fsPath === repo.rootUri.fsPath)
    );
  }

  private async waitingIn(repo: Repository): Promise<WaitingProject | undefined> {
    const dir = await this.overtexDir(repo).catch(() => undefined);
    const waiting = dir && readWaiting(dir);
    return waiting ? { repo, dir, waiting } : undefined;
  }

  private waitFor(p: WaitingProject): void {
    this.waiting.set(p.repo.rootUri.fsPath, p);
    this.renderWaiting();
  }

  private doneWaiting(p: WaitingProject): void {
    clearWaiting(p.dir);
    this.waiting.delete(p.repo.rootUri.fsPath);
    this.renderWaiting();
  }

  private renderWaiting(): void {
    const [first] = this.waiting.values();
    if (!first) {
      this.waitingItem.hide();
      return;
    }
    this.waitingItem.text = `$(${first.problem ? 'warning' : 'watch'}) Waiting for co-author`;
    this.waitingItem.tooltip = `${first.problem ? `Overtex: ${first.problem}\n\n` : ''}Overtex: ${first.waiting.label} opens to you once your co-author enters your answer code. Click to copy the code again or to check now.`;
    this.waitingItem.show();
  }

  private tellWaiting(w: Waiting): void {
    void vscode.window
      .showInformationMessage(
        `Overtex: one step left. Send the answer code (it is copied) back to your co-author. Once they enter it, you can get the files of ${w.label}; Overtex keeps looking and tells you.`,
        'Copy Answer Code'
      )
      .then((c) => c && vscode.env.clipboard.writeText(w.answer));
  }

  /** The waiting status item: copy the answer code again, or look now. With `uri` (tests), looks at that project. */
  async openWaiting(args: SyncArgs): Promise<boolean> {
    if (args.uri) {
      const api = await this.gitApi();
      const repo = api && this.repoFor(api, args.uri);
      const p = repo && (await this.waitingIn(repo));
      return !!p && this.lookAt(p, true);
    }
    const [p] = this.waiting.values();
    if (!p) {
      return false;
    }
    const c = await vscode.window.showInformationMessage(
      `Overtex: ${p.waiting.label} opens to you once your co-author enters your answer code (Overtex: Enter Invite Code).`,
      'Copy Answer Code',
      'Check Now'
    );
    if (c === 'Copy Answer Code') {
      await vscode.env.clipboard.writeText(p.waiting.answer);
      vscode.window.setStatusBarMessage('Overtex: answer code copied.', 4000);
      return false;
    }
    if (c !== 'Check Now') {
      return false;
    }
    if (this.busy) {
      void vscode.window.showInformationMessage('Overtex: already syncing. Wait for it to finish.');
      return false;
    }
    try {
      const open = await this.lookAt(p, true);
      if (!open && !p.problem && this.waiting.has(p.repo.rootUri.fsPath)) {
        void vscode.window.showInformationMessage(
          `Overtex: ${p.waiting.label} cannot be read yet. Ask your co-author whether they entered your answer code.`
        );
      }
      return open;
    } catch (err) {
      this.lookFailed(p, err, true);
      return false;
    }
  }

  /** A background look at every waiting project, unless the last one was under `every` ms ago. */
  private async look(every: number): Promise<void> {
    if (this.looking || Date.now() - this.lastLook < every) {
      return;
    }
    this.looking = true;
    this.lastLook = Date.now();
    try {
      for (const p of [...this.waiting.values()]) {
        if (!stillLooking(p.waiting, Date.now())) {
          this.problem(p, `your co-author has not entered your answer code for ${p.waiting.label} in 30 days, so Overtex stopped checking on its own. Send it again, or ask for a new invite.`, false);
          continue;
        }
        try {
          await this.lookAt(p, false);
        } catch (err) {
          this.lookFailed(p, err, false);
        }
      }
    } finally {
      this.looking = false;
    }
  }

  private lookFailed(p: WaitingProject, err: unknown, asked: boolean): void {
    this.deps.log(`Looking for a co-author's copy failed: ${err instanceof Error ? err.message : String(err)}\n`);
    this.problem(p, `could not check ${p.waiting.label}: ${describeGitError(err)}`, asked);
  }

  /**
   * Shows a problem with a waiting project in its status item, and as a warning: each time you `asked`,
   * else once per window. `quiet` problems (no internet) only warn when you asked.
   */
  private problem(p: WaitingProject, text: string, asked: boolean, quiet = false): void {
    p.problem = text;
    this.renderWaiting();
    p.warned ??= new Set();
    if (asked || (!quiet && !p.warned.has(text))) {
      p.warned.add(text);
      void vscode.window
        .showWarningMessage(`Overtex: ${text}`, 'Copy Answer Code')
        .then((c) => c && vscode.env.clipboard.writeText(p.waiting.answer));
    }
  }

  /**
   * Whether the co-author's copy can be read now. If so, an empty project gets their files; one with work
   * of its own is only told, since getting changes combines them with yours.
   */
  private async lookAt(p: WaitingProject, asked: boolean): Promise<boolean> {
    const { repo, waiting } = p;
    if (this.busy || !vscode.workspace.isTrusted) {
      return false;
    }
    await repo.status();
    if (!readWaiting(p.dir) || !repo.state.remotes.some((r) => r.name === waiting.remote && r.pushUrl === READ_ONLY_PUSH_URL)) {
      // Another window was first, or the co-author was removed from the project.
      this.doneWaiting(p);
      return false;
    }
    const found = await this.canRead(repo, waiting.remote);
    if (found === 'offline') {
      this.problem(p, `could not reach the server of ${waiting.label}. Check your internet connection.`, asked, true);
      return false;
    }
    if (found === 'hostkey') {
      this.problem(p, `the server of ${waiting.label} did not show the ssh key Overtex expects, so nothing was sent to it. Ask your co-author for a new invite code, or your server's admin about the key.`, asked);
      return false;
    }
    if (typeof found === 'object') {
      this.problem(p, `could not check ${waiting.label}: ${found.message}`, asked);
      return false;
    }
    p.problem = undefined;
    this.renderWaiting();
    if (found === 'waiting' || this.busy) {
      return false;
    }
    if (repo.state.HEAD?.commit || changeCount(repo)) {
      this.doneWaiting(p);
      void vscode.window
        .showInformationMessage(`Overtex: you can now get changes from ${waiting.label}.`, 'Get Changes')
        .then((c) => c && this.get({ uri: repo.rootUri }));
      return true;
    }
    await this.get({ uri: repo.rootUri });
    await repo.status();
    if (repo.state.HEAD?.commit) {
      void vscode.window.showInformationMessage(`Overtex: the files of ${waiting.label} are here. Share Changes sends your edits to your own copy.`);
    }
    return true;
  }

  /**
   * Whether a co-author remote answers and has something in it, or why not. Asks nothing: no password
   * or key prompts.
   */
  private async canRead(repo: Repository, remote: string): Promise<'open' | Exclude<ReadProblem, 'other'> | { message: string }> {
    const ssh = (await this.git(repo, ['config', '--local', '--get', 'core.sshCommand']).catch(() => '')).trim();
    if (!ssh || !isOurSshCommand(ssh)) {
      return { message: "the project's Git ssh command (core.sshCommand) was changed. Remove it and enter the invite code again." };
    }
    return new Promise((resolve) => {
      execFile(
        this.api!.git.path,
        ['ls-remote', '--heads', remote],
        {
          cwd: repo.rootUri.fsPath,
          timeout: 30_000,
          // English messages, so that readProblem can tell them apart.
          env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: `${ssh} -o BatchMode=yes -o ConnectTimeout=15` },
        },
        (err, stdout, stderr) => {
          if (!err) {
            resolve(stdout.trim() ? 'open' : 'waiting');
            return;
          }
          const why = err.killed ? 'offline' : readProblem(stderr);
          if (why !== 'waiting') {
            this.deps.log(`Checking ${remote}: ${stderr.trim() || err.message}\n`);
          }
          resolve(why === 'other' ? { message: describeGitError(Object.assign(new Error(stderr || err.message), { stderr })) } : why);
        }
      );
    });
  }

  /** Gives a co-author's public key read-only access to your own copy. */
  private async addDeployKey(own: OwnCopy, key: string, title: string): Promise<void> {
    if (own.server.kind === 'github') {
      const [owner, name] = own.repo.path.split('/');
      await (await githubClient()).addDeployKey({ owner, name }, title, key);
      return;
    }
    await this.withForge(own.server, 'To give your co-author read access', (c) => c.addDeployKey(own.repo.path, title, key));
  }

  /**
   * Runs a server's calls. A token is kept once the server took it. One the server does not know is
   * forgotten; one it does not let do this can be replaced on the spot, as it may lack a permission.
   */
  private async withForge<T>(server: { kind: Forge; web: string }, purpose: string, fn: (c: ForgeClient) => Promise<T>): Promise<T> {
    const key = tokenKey(server.web);
    let replace = false;
    for (;;) {
      const { client, fresh } = await this.forgeClient(server, purpose, replace);
      let failed: unknown;
      let result: T | undefined;
      try {
        result = await fn(client);
      } catch (err) {
        failed = err;
      }
      const verdict = tokenVerdict(failed instanceof ForgeError ? failed.status : failed ? 0 : undefined);
      if (verdict === 'forget') {
        await this.context.secrets.delete(key);
      } else if (verdict === 'keep' && fresh) {
        await this.context.secrets.store(key, fresh);
      }
      if (!failed) {
        return result as T;
      }
      if (verdict === 'ask' && !process.env.OVERTEX_E2E) {
        const c = await vscode.window.showWarningMessage((failed as ForgeError).message, { modal: true }, 'Enter a New Token');
        if (!c) {
          throw new Stop();
        }
        replace = true;
        continue;
      }
      throw failed;
    }
  }

  /**
   * A client for the GitLab or Gitea server at `web` (gitlab.com, Codeberg or your own), with that
   * server's access token kept in VS Code's secret storage (asked for once). A token only ever goes to
   * the server it was given for; `web` comes from your own remote or what you typed, never from a
   * co-author's code. Under the end-to-end tests only, OVERTEX_E2E_GITLAB_API and OVERTEX_E2E_GITEA_API
   * point every server of that kind at a local fake. `replace`: ask for a token even if one is kept.
   * `fresh` is a token just typed, not kept yet.
   */
  private async forgeClient({ kind, web }: { kind: Forge; web: string }, purpose: string, replace: boolean): Promise<{ client: ForgeClient; fresh?: string }> {
    const make = (token: string, base?: string): ForgeClient =>
      kind === 'gitlab' ? new GitLabClient(token, fetch, base ?? `${web}/api/v4`) : new GiteaClient(token, fetch, base ?? `${web}/api/v1`);
    const fake = process.env.OVERTEX_E2E && (kind === 'gitlab' ? process.env.OVERTEX_E2E_GITLAB_API : process.env.OVERTEX_E2E_GITEA_API);
    if (fake) {
      return { client: make('e2e', fake) };
    }
    const kept = replace ? undefined : await this.context.secrets.get(tokenKey(web));
    if (kept) {
      return { client: make(kept) };
    }
    const fresh = await askToken(kind, web, purpose);
    if (!fresh) {
      throw new Stop();
    }
    return { client: make(fresh), fresh };
  }

  /** The Git servers of your own you told Overtex about (never a secret: addresses and host keys), and Codeberg. */
  private servers(): ServerRecord[] {
    return [CODEBERG, ...this.savedServers()];
  }

  private savedServers(): ServerRecord[] {
    const list = this.context.globalState.get<unknown[]>(SERVERS);
    return (Array.isArray(list) ? list : []).filter(isServerRecord).filter((s) => s.web !== CODEBERG_WEB);
  }

  private async saveServer(rec: ServerRecord): Promise<void> {
    if (rec.web === CODEBERG_WEB) {
      return;
    }
    await this.context.globalState.update(SERVERS, [...this.savedServers().filter((s) => s.web !== rec.web), rec]);
  }

  /**
   * Your own copy and the server it is on: GitHub, gitlab.com, Codeberg, or a GitLab, Gitea or Forgejo
   * server of your own (which Overtex asks about the first time). undefined: the project has no copy Overtex can use.
   */
  private async ownCopy(repo: Repository, args: CodeArgs): Promise<OwnCopy | undefined> {
    const remote = ownRemote(repo);
    const r = parseRemote(remote?.pushUrl ?? remote?.fetchUrl);
    if (!r) {
      return undefined;
    }
    if (isBuiltinHost(r.host) && !r.port) {
      return { repo: { host: r.host, path: r.path }, server: r.host === 'github.com' ? { kind: 'github' } : { kind: 'gitlab', web: GITLAB_WEB } };
    }
    const where = r.port ? `${r.host}:${r.port}` : r.host;
    let rec = this.servers().find((s) => (r.ssh ? s.sshHost === r.host && (s.sshPort ?? 22) === (r.port ?? 22) : new URL(s.web).host === where));
    if (!rec) {
      const gitea = 'Gitea or Forgejo';
      const ok = args.yes
        ? args.forge ?? 'gitlab'
        : await vscode.window.showInformationMessage(
            `Your copy ${r.path} is on ${r.host}, which Overtex does not know yet. Is it a GitLab, Gitea or Forgejo server (your university's or company's, say)?`,
            { modal: true },
            'GitLab',
            gitea,
            'Make a New Copy'
          );
      if (!ok) {
        throw new Stop();
      }
      if (ok === 'Make a New Copy') {
        return undefined;
      }
      const kind: Forge = ok === gitea || ok === 'gitea' ? 'gitea' : 'gitlab';
      const web = args.server ? webOrigin(args.server) : await this.askServer(kind, r.ssh ? `https://${r.host}` : `https://${where}`);
      if (!web || (!r.ssh && (new URL(web).host !== where || !serverPath(web, r.path)))) {
        throw new Refusal(`your copy's address ${r.host}${r.ssh ? '' : '/' + r.path} is not on ${web ?? 'that server'}.`);
      }
      const project = await this.withForge({ kind, web }, `To use your copy on ${r.host}`, (c) => c.getProject((r.ssh ? r.path : serverPath(web, r.path)) ?? r.path));
      rec = await this.recordServer(web, kind, project.sshUrl, project.path);
    }
    const repoPath = r.ssh ? r.path : serverPath(rec.web, r.path);
    if (!repoPath) {
      return undefined;
    }
    const hostKey = rec.hostKey ?? (await this.learnHostKey(rec));
    return { repo: { host: rec.sshHost, ...(rec.sshPort ? { port: rec.sshPort } : {}), path: repoPath, hostKey }, server: { kind: rec.kind, web: rec.web } };
  }

  /** Asks for a GitLab or Gitea server's web address (https only). */
  private async askServer(kind: Forge, value: string): Promise<string> {
    const example = kind === 'gitlab' ? 'https://gitlab.example.edu' : 'https://git.example.edu';
    const text = await vscode.window.showInputBox({
      title: kind === 'gitlab' ? 'Your GitLab server' : 'Your Gitea or Forgejo server',
      prompt: `The web address you open your ${kind === 'gitlab' ? 'projects' : 'repositories'} at, for example ${example}.`,
      value,
      ignoreFocusOut: true,
      validateInput: (v) => (webOrigin(v) ? undefined : `Use an https:// address, such as ${example}.`),
    });
    const web = text && webOrigin(text);
    if (!web) {
      throw new Stop();
    }
    return web;
  }

  /** Remembers a server with the ssh address it gives for one of its projects. */
  private async recordServer(web: string, kind: Forge, sshUrl: string, projectPath: string): Promise<ServerRecord> {
    const ssh = parseRemote(sshUrl);
    if (!ssh?.ssh || ssh.path.toLowerCase() !== projectPath.toLowerCase()) {
      throw new Refusal(`${new URL(web).host} gave an ssh address Overtex does not recognise for ${projectPath}.`);
    }
    if (web === CODEBERG_WEB) {
      // Its address and host key are known: only the ones Codeberg documents are used.
      if (ssh.host !== CODEBERG.sshHost || (ssh.port ?? 22) !== 22) {
        throw new Refusal(`Codeberg gave an ssh address Overtex does not recognise for ${projectPath}.`);
      }
      return CODEBERG;
    }
    const old = this.servers().find((s) => s.web === web);
    const same = old && old.sshHost === ssh.host && old.sshPort === ssh.port;
    const rec: ServerRecord = { web, kind, sshHost: ssh.host, ...(ssh.port ? { sshPort: ssh.port } : {}), ...(same && old.hostKey ? { hostKey: old.hostKey } : {}) };
    await this.saveServer(rec);
    return rec;
  }

  /**
   * The ed25519 ssh host key of your own server, which goes into your codes so your co-author's Git
   * talks to that server and no other. Taken from your own known_hosts when you already use the
   * server over ssh; otherwise asked from the server and shown to you to confirm.
   */
  private async learnHostKey(rec: ServerRecord): Promise<string> {
    const name = rec.sshPort ? `[${rec.sshHost}]:${rec.sshPort}` : rec.sshHost;
    let hostKey = await knownHostKey(name);
    if (!hostKey) {
      const scanned = await scanHostKey(rec.sshHost, rec.sshPort);
      if (!scanned) {
        throw new Refusal(
          `Overtex could not get an ed25519 ssh key from ${name}. Your co-author's Git needs one to reach your copy safely; ask your server's admin whether it has one.`
        );
      }
      // Always asked, even with `yes`: a key read off the network is trusted only by you.
      const ok = await vscode.window.showWarningMessage(
          `Your co-author's Git will reach ${rec.sshHost} over ssh. Its ssh key fingerprint is ${hostKeyFingerprint(scanned)}. Check that it is the one your server's help pages or admin give, then trust it.`,
          { modal: true },
          'Trust This Key'
        );
      if (!ok) {
        throw new Stop();
      }
      hostKey = scanned;
    }
    await this.saveServer({ ...rec, hostKey });
    return hostKey;
  }

  /** The folder with this project's co-author keys and ssh config, inside .git (never shared). */
  private async overtexDir(repo: Repository): Promise<string> {
    const gitDir = (await this.git(repo, ['rev-parse', '--absolute-git-dir'])).trim();
    const dir = path.join(gitDir, 'overtex').replace(/\\/g, '/');
    if (!safeConfigPath(dir)) {
      throw new Refusal('the project folder has a character in its path that ssh cannot read (a quote, $, % or backslash). Move or rename it and try again.');
    }
    return dir;
  }

  /** Overtex sets core.sshCommand for the project; it never replaces one you set yourself. */
  private async checkSshCommand(repo: Repository): Promise<void> {
    const current = (await this.git(repo, ['config', '--local', '--get', 'core.sshCommand']).catch(() => '')).trim();
    if (!isOurSshCommand(current)) {
      throw new Refusal('this project has its own Git ssh command (core.sshCommand), so Overtex cannot add a co-author copy to it.');
    }
  }

  /** Writes the project's ssh config and pinned host keys, and points Git at them. */
  private async writeSsh(repo: Repository, dir: string): Promise<void> {
    const entries: AliasEntry[] = [];
    const keys = path.join(dir, 'keys');
    for (const file of fs.existsSync(keys) ? fs.readdirSync(keys) : []) {
      const id = file.replace(/\.json$/, '');
      const meta = file.endsWith('.json') && validKeyId(id) ? readMeta(dir, id) : undefined;
      if (meta?.host) {
        entries.push({ id, host: meta.host, port: meta.port, hostKey: meta.hostKey });
      }
    }
    fs.writeFileSync(path.join(dir, 'known_hosts'), knownHosts(entries));
    // ssh reads a backslash in its config as an escape, so Windows paths go in with forward slashes.
    const sshDir = dir.replace(/\\/g, '/');
    const config = `${sshDir}/ssh_config`;
    fs.writeFileSync(config, sshConfig(sshDir, entries));
    await this.git(repo, ['config', '--local', 'core.sshCommand', sshCommand(config)]);
  }

  /** The GitHub repository your changes go to, if the project already has one. */
  private async githubCopy(repo: Repository): Promise<GitHubRepo | undefined> {
    // Only your own copy: a co-author's GitHub remote is theirs to invite people to.
    const own = ownRemote(repo);
    return parseGitHubRemote(own?.pushUrl ?? own?.fetchUrl);
  }

  /**
   * Makes the project's own online copy where you keep your other projects (GitHub, GitLab, or another
   * server you pick: Codeberg or a GitLab, Gitea or Forgejo server of your own; see ownHost.ts). Asks which only when nothing on this computer points
   * either way.
   */
  private async makeOwnCopy(repo: Repository, branch: string, args: CodeArgs, lead: string): Promise<OwnCopy> {
    if (args.server) {
      const web = webOrigin(args.server);
      if (!web) {
        throw new Refusal('that is not an https address of a Git server.');
      }
      return this.publish(repo, branch, { kind: args.forge ?? 'gitlab', web }, args.ssh, args);
    }
    const builtin = (host: BuiltinHost): Server => (host === 'github.com' ? { kind: 'github' } : { kind: 'gitlab', web: GITLAB_WEB });
    const other = 'Other Server…';
    const guess: HostGuess = args.host ? { host: args.host, ssh: args.ssh, why: '' } : guessOwnHost(await this.hostEvidence(repo));
    let host = guess.host;
    if (!host) {
      const picked = args.yes
        ? 'GitHub'
        : await vscode.window.showInformationMessage(
            `${lead} Overtex could not tell whether you keep your projects on GitHub or GitLab. Where should it make a private copy?`,
            { modal: true },
            'GitHub',
            'GitLab',
            other
          );
      if (!picked) {
        throw new Stop();
      }
      if (picked === other) {
        return this.publish(repo, branch, await this.otherServer(), undefined, args);
      }
      host = picked === 'GitLab' ? 'gitlab.com' : 'github.com';
    } else if (!args.yes) {
      const why = guess.why ? ` (${guess.why})` : '';
      const second: BuiltinHost = host === 'github.com' ? 'gitlab.com' : 'github.com';
      const make = `Make ${hostName(host)} Copy`;
      const instead = `Use ${hostName(second)} Instead`;
      const picked = await vscode.window.showInformationMessage(
        `${lead} Make a private one on ${hostName(host)}, where you keep your projects${why}?`,
        { modal: true },
        make,
        instead,
        other
      );
      if (!picked) {
        throw new Stop();
      }
      if (picked === other) {
        return this.publish(repo, branch, await this.otherServer(), undefined, args);
      }
      host = picked === instead ? second : host;
    }
    // The guess says how you reach that host only if it is the host you kept.
    return this.publish(repo, branch, builtin(host), host === guess.host ? guess.ssh : undefined, args);
  }

  /** Codeberg, or a GitLab, Gitea or Forgejo server of your own. */
  private async otherServer(): Promise<Server> {
    const picked = await vscode.window.showQuickPick(
      [
        { label: 'Codeberg', description: 'codeberg.org', forge: 'codeberg' as const },
        { label: 'A GitLab server of your own', description: "your university's or company's, say", forge: 'gitlab' as const },
        { label: 'A Gitea or Forgejo server of your own', forge: 'gitea' as const },
      ],
      { title: 'Where should Overtex make a private copy?', ignoreFocusOut: true }
    );
    if (!picked) {
      throw new Stop();
    }
    return picked.forge === 'codeberg' ? { kind: 'gitea', web: CODEBERG_WEB } : { kind: picked.forge, web: await this.askServer(picked.forge, 'https://') };
  }

  /** What this computer shows about where you keep projects. Reads no secret and makes no network call. */
  private async hostEvidence(repo: Repository): Promise<HostEvidence> {
    const urls = (r: Repository) => r.state.remotes.flatMap((x) => [x.fetchUrl, x.pushUrl]).filter((u): u is string => !!u);
    const api = await this.gitApi();
    let githubSession = false;
    try {
      githubSession = !!(await vscode.authentication.getSession('github', ['repo'], { silent: true }));
    } catch {
      githubSession = false;
    }
    let sshText = '';
    try {
      sshText = fs.readFileSync(path.join(os.homedir(), '.ssh', 'config'), 'utf8');
    } catch {
      sshText = '';
    }
    return {
      project: ownRemotes(repo).flatMap((r) => [r.fetchUrl, r.pushUrl]).filter((u): u is string => !!u),
      others: (api?.repositories ?? []).filter((r) => r.rootUri.fsPath !== repo.rootUri.fsPath).flatMap(urls),
      // Only whether a token is kept, never its value.
      gitlabToken: !!(await this.context.secrets.get(GITLAB_TOKEN)),
      // Names only: values (a credential helper's settings, say) are never read.
      gitConfigNames: await this.git(repo, ['config', '--global', '--name-only', '--list']).catch(() => ''),
      sshConfig: sshText,
      githubSession,
    };
  }

  /** Makes a private repository (GitHub, Gitea) or project (GitLab) for the project and sends the project there. */
  private async publish(repo: Repository, branch: string, target: Server, ssh: boolean | undefined, args: InviteArgs): Promise<OwnCopy> {
    const site = serverName(target);
    const valid = target.kind === 'github' ? validRepoName : validProjectName;
    let suggested = repoNameFor(path.basename(repo.rootUri.fsPath));
    const current = ownRemote(repo)?.name;
    const moving = current ? ` From now on Share Changes sends to it; ${current} stays as a copy you get changes from.` : '';
    for (;;) {
      const name =
        args.repoName ??
        (await vscode.window.showInputBox({
          title: `Put this project on ${site}`,
          prompt: `Overtex makes a private ${target.kind === 'gitlab' ? 'project' : 'repository'} under your ${site} account. Only people you let in can see it.${moving}`,
          value: suggested,
          ignoreFocusOut: true,
          validateInput: (v) => (valid(v.trim()) ? undefined : 'Use letters, numbers, dots, dashes and underscores, starting and ending with a letter or number.'),
        }));
      if (name === undefined) {
        throw new Stop();
      }
      // Everything that asks you something comes before the online copy is made, so that stopping here
      // leaves no empty one behind.
      await repo.status();
      if (changeCount(repo)) {
        await this.offerIgnore(repo);
        await this.withIdentity(repo, () => repo.commit(commitMessage(args.message ?? '') ?? 'Update', { all: true, postCommitCommand: null }));
        await repo.status();
      }
      try {
        let made: HostedRepo;
        let url: string;
        let rec: ServerRecord | undefined;
        if (target.kind === 'github') {
          const created = await (await githubClient()).createPrivateRepo(name.trim());
          made = { host: 'github.com', path: `${created.owner}/${created.name}` };
          url = created.cloneUrl;
        } else {
          const created = await this.withForge(target, `To make your copy on ${site}`, (c) => c.createPrivateProject(name.trim()));
          if (target.kind === 'gitlab' && target.web === GITLAB_WEB) {
            made = { host: 'gitlab.com', path: created.path };
          } else {
            rec = await this.recordServer(target.web, target.kind, created.sshUrl, created.path);
            made = { host: rec.sshHost, ...(rec.sshPort ? { port: rec.sshPort } : {}), path: created.path };
          }
          // The way you reach the server from your other projects. With nothing to go on, ssh if your own keys
          // get in, else https. The token is never put in the URL.
          const viaSsh = ssh ?? (await this.sshGetsIn(repo, created.sshUrl));
          url = viaSsh ? created.sshUrl : created.httpUrl;
          const at = parseRemote(url);
          const atPath = at && (at.ssh ? at.path : serverPath(target.web, at.path));
          if (atPath?.toLowerCase() !== made.path.toLowerCase()) {
            throw new Refusal(`${site} gave an address Overtex does not recognise for ${made.path}.`);
          }
        }
        const remote = repo.state.remotes.some((r) => r.name === 'origin') ? remoteName(target) : 'origin';
        await this.git(repo, ['remote', 'add', remote, url]);
        try {
          await repo.status();
          // A new, empty project: nothing to send yet. Share Changes sends the first version.
          if (repo.state.HEAD?.commit) {
            await this.sendFirst(repo, remote, branch, made.path, args.repoName === undefined);
          }
        } catch (err) {
          // Not sent: drop the remote, so nobody is let in to an empty copy.
          await this.git(repo, ['remote', 'remove', remote]).catch(() => undefined);
          void vscode.window.showWarningMessage(
            `Overtex: the project was not sent to ${made.path}, which is still empty on ${site}. Delete it there, or pick another name when you try again.`
          );
          throw err;
        }
        if (rec) {
          made.hostKey = rec.hostKey ?? (await this.learnHostKey(rec));
        }
        return { repo: made, server: target };
      } catch (err) {
        const taken = (err instanceof GitHubError && err.status === 422) || (err instanceof ForgeError && err.status === 409);
        if (taken && args.repoName === undefined) {
          void vscode.window.showWarningMessage(`Overtex: ${err.message}`);
          suggested = `${name.trim()}-2`;
          continue;
        }
        throw err;
      }
    }
  }

  /** The first push to a copy just made. If it fails, offers to try again: the copy is there, and empty. */
  private async sendFirst(repo: Repository, remote: string, branch: string, where: string, ask: boolean): Promise<void> {
    for (;;) {
      try {
        await repo.push(remote, branch, true);
        return;
      } catch (err) {
        const again =
          ask &&
          (await vscode.window.showWarningMessage(`Your copy ${where} is made, but the project could not be sent to it.`, { modal: true, detail: describeGitError(err) }, 'Try Again'));
        if (!again) {
          throw err;
        }
      }
    }
  }

  private async run(
    title: string,
    args: SyncArgs,
    flow: (repo: Repository, branch: string) => Promise<void>,
    { needsRemote = true } = {}
  ): Promise<void> {
    if (!this.deps.requireTrust(title)) {
      return;
    }
    if (this.busy) {
      void vscode.window.showInformationMessage('Overtex: already syncing. Wait for it to finish, or answer its question first.');
      return;
    }
    const api = await this.gitApi();
    if (!api) {
      tellNoGit();
      return;
    }
    this.busy = true;
    this.render();
    try {
      const repo = await this.ensureRepo(api, args.uri);
      // What you see in the editor is what is shared, and what a co-author's changes are combined with.
      const unsaved = await this.deps.saveDocuments((d) => api.getRepository(d.uri)?.rootUri.toString() === repo.rootUri.toString());
      if (unsaved.length) {
        throw new Refusal(`${unsaved.map((d) => path.basename(d.fileName)).join(', ')} could not be saved, so nothing was done. Save it and try again.`);
      }
      await repo.status();
      if (repo.state.rebaseCommit) {
        void vscode.window.showWarningMessage('Overtex: a Git rebase is in progress. Finish or abort it in Source Control first.');
        throw new Stop();
      }
      await this.concludeMerge(repo);
      const branch = repo.state.HEAD?.name;
      if (!branch) {
        void vscode.window.showWarningMessage('Overtex: you are looking at an older version, not a branch. Switch back to your branch (Git: Checkout to…) and try again.');
        throw new Stop();
      }
      if (needsRemote && !repo.state.remotes.length) {
        const choice = await vscode.window.showWarningMessage(
          'This project has no online copy to get changes from.',
          // Modal: a notification that slips away would leave every sharing command waiting for it.
          { modal: true, detail: 'Share Changes puts it online. If a co-author sent you an invite code, enter it instead.' },
          'Share Changes',
          'Enter Invite Code'
        );
        if (choice) {
          // Once this run is over: it holds the busy flag.
          setTimeout(() => void vscode.commands.executeCommand(choice === 'Share Changes' ? 'overtex.shareChanges' : 'overtex.enterInviteCode', repo.rootUri), 0);
        }
        throw new Stop();
      }
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Overtex: ${title}…` }, () => flow(repo, branch));
    } catch (err) {
      if (err instanceof GitHubError || err instanceof ForgeError) {
        this.deps.log(`${title} failed: ${err instanceof GitHubError ? 'GitHub' : err instanceof GitLabError ? 'GitLab' : 'Gitea'} ${err.status}\n`);
        void vscode.window.showErrorMessage(`Overtex: ${err.message}`);
      } else if (err instanceof Refusal) {
        void vscode.window.showWarningMessage(`Overtex: ${err.message}`);
      } else if (!(err instanceof Stop)) {
        this.deps.log(`${title} failed: ${err instanceof Error ? err.message : String(err)}\n`);
        void vscode.window.showErrorMessage(`Overtex: ${describeGitError(err)}`);
      }
    } finally {
      this.busy = false;
      this.watch();
    }
  }

  private async ensureRepo(api: API, uri?: vscode.Uri): Promise<Repository> {
    const found = this.repoFor(api, uri) ?? (uri ? (await api.openRepository(uri)) ?? undefined : undefined);
    if (found) {
      return found;
    }
    const folder = (uri && vscode.workspace.getWorkspaceFolder(uri)) ?? vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      void vscode.window.showWarningMessage('Overtex: open your project folder first (File > Open Folder…).');
      throw new Stop();
    }
    const choice = await vscode.window.showInformationMessage(
      `"${folder.name}" is not set up for sharing yet. Set it up?`,
      { modal: true, detail: 'This starts keeping versions of your files with Git.' },
      'Set Up'
    );
    if (!choice) {
      throw new Stop();
    }
    const repo = await api.init(folder.uri);
    if (!repo) {
      throw new Error('Git could not set up this folder.');
    }
    return repo;
  }

  /** Fetches every remote and combines each remote's copy of the branch into yours. */
  private async getAll(repo: Repository, branch: string): Promise<string[]> {
    const warnings: string[] = [];
    const waiting = await this.waitingIn(repo);
    for (const remote of repo.state.remotes) {
      try {
        await repo.fetch({ remote: remote.name });
      } catch (err) {
        warnings.push(
          remote.name === waiting?.waiting.remote
            ? `${waiting.waiting.label} cannot be read yet: your co-author still has to enter your answer code`
            : `could not get changes from ${remote.name}: ${describeGitError(err)}`
        );
        continue;
      }
      if (waiting && remote.name === waiting.waiting.remote && (await this.git(repo, ['for-each-ref', `refs/remotes/${remote.name}/`])).trim()) {
        this.doneWaiting(waiting);
      }
    }
    const remoteBranches = new Set((await repo.getBranches({ remote: true })).map((r) => r.name).filter((n): n is string => !!n));
    if (!repo.state.HEAD?.commit) {
      // A new project with no versions yet: start from a copy that has some (yours first).
      const order = [...ownRemotes(repo), ...repo.state.remotes.filter((r) => !ownRemotes(repo).includes(r))].map((r) => r.name);
      const start = startingRef([...remoteBranches], order, branch);
      if (start) {
        if (start.branch !== branch) {
          await this.git(repo, ['symbolic-ref', 'HEAD', `refs/heads/${start.branch}`]);
          branch = start.branch;
        }
        await this.git(repo, ['merge', '--no-edit', start.ref]);
        await repo.status();
      }
    }
    for (const remote of repo.state.remotes) {
      if (!repo.state.HEAD?.commit) {
        continue;
      }
      const theirs = remote.pushUrl === READ_ONLY_PUSH_URL;
      const found = theirs ? coauthorRef([...remoteBranches], remote.name, branch) : remoteBranches.has(`${remote.name}/${branch}`) ? { ref: `${remote.name}/${branch}` } : undefined;
      if (!found) {
        continue;
      }
      if ('others' in found) {
        warnings.push(`${remote.name} has no "${branch}" version, only ${found.others.join(', ')}, so its changes were left out`);
        continue;
      }
      const ref = found.ref;
      try {
        await this.git(repo, ['merge', '--no-edit', ref]);
      } catch (err) {
        await repo.status();
        const unmerged = await this.unmerged(repo);
        if (unmerged.length) {
          await showConflicts(unmerged, `You and a co-author (${remote.name}) changed the same lines. Choose which version to keep in each marked file, save, then run Share Changes again.`);
          throw new Stop();
        }
        if (theirs && unrelatedHistories(err)) {
          // Not a reason to stop you from sending your own work to your own copy.
          warnings.push(
            `the project of ${remote.name} started separately from yours, so the two cannot be combined. To work on theirs, ask for a new invite code and choose "A new folder" when you enter it`
          );
          continue;
        }
        throw err;
      }
    }
    await repo.status();
    return warnings;
  }

  /**
   * A merge stopped by a conflict stays in progress until it is committed. Once no file has conflict
   * markers left (the person picked a version and saved, or kept their own exactly), commit it so that
   * the share can go on; otherwise point at the files still to fix.
   */
  private async concludeMerge(repo: Repository): Promise<void> {
    const inProgress = await this.git(repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).then(
      () => true,
      () => false
    );
    if (!inProgress) {
      return;
    }
    const unmerged = await this.unmerged(repo);
    const marked = unmerged.filter((uri) => hasConflictMarkers(uri.fsPath));
    if (marked.length) {
      await showConflicts(marked, 'Finish combining the changes first: choose which version to keep in each marked file, save, then share again.');
      throw new Stop();
    }
    await this.git(repo, ['add', '-A']);
    await this.withIdentity(repo, () => this.git(repo, ['commit', '--no-edit']).then(() => undefined));
    await repo.status();
  }

  /** Files git still lists as unmerged. */
  private async unmerged(repo: Repository): Promise<vscode.Uri[]> {
    const out = await this.git(repo, ['diff', '--name-only', '--diff-filter=U', '-z']);
    return out
      .split('\0')
      .filter(Boolean)
      .map((rel) => vscode.Uri.file(path.join(repo.rootUri.fsPath, rel)));
  }

  /**
   * Whether your own ssh keys get in to a copy, without asking anything: no passphrase, password or
   * unknown host key prompt (BatchMode). Runs only `git ls-remote` on the copy just made.
   */
  private sshGetsIn(repo: Repository, url: string): Promise<boolean> {
    return new Promise((resolve) => {
      execFile(
        this.api!.git.path,
        ['ls-remote', url],
        {
          cwd: repo.rootUri.fsPath,
          timeout: 30_000,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=15' },
        },
        (err) => resolve(!err)
      );
    });
  }

  /** Runs git for a local operation (no network, so no credentials needed), with English messages. */
  private git(repo: Repository, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(this.api!.git.path, args, { cwd: repo.rootUri.fsPath, env: { ...process.env, LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8', GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => {
        if (err) {
          reject(Object.assign(new Error(stderr || err.message), { stderr }));
        } else {
          resolve(stdout);
        }
      });
    });
  }

  private async chooseRemote(repo: Repository): Promise<string> {
    const names = ownRemotes(repo).map((r) => r.name);
    const remote = pushRemote(names, repo.state.HEAD?.upstream?.remote);
    if (remote) {
      return remote;
    }
    const picked = await vscode.window.showQuickPick(names, { placeHolder: 'Which online copy is yours? Overtex sends your changes there.', ignoreFocusOut: true });
    if (!picked) {
      throw new Stop();
    }
    return picked;
  }

  /** Before the first share with build files among the changes, offers to leave them out. */
  private async offerIgnore(repo: Repository): Promise<void> {
    const root = repo.rootUri.fsPath;
    const pdf = this.deps.builtPdf();
    const builtPdf = pdf && !path.relative(root, pdf).startsWith('..') ? path.relative(root, pdf) : undefined;
    const changed = allChanges(repo).map((c) => path.relative(root, c.uri.fsPath));
    const builds = changed.filter((rel) => isBuildOutput(rel, builtPdf));
    const key = `overtex.sync.ignoreAsked:${root}`;
    if (!builds.length || this.context.workspaceState.get(key)) {
      return;
    }
    const file = path.join(root, '.gitignore');
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const lines = missingIgnoreLines(existing, builtPdf);
    if (!lines.length) {
      return;
    }
    const shown = builds.slice(0, 3).map((b) => path.basename(b)).join(', ') + (builds.length > 3 ? '…' : '');
    const choice = await vscode.window.showInformationMessage(
      `Some changes are files LaTeX makes on every build (${shown}). Leave them out of sharing? Your co-authors can build them themselves.`,
      { modal: true },
      'Leave Out',
      'Share Them Too'
    );
    if (!choice) {
      throw new Stop();
    }
    await this.context.workspaceState.update(key, true);
    if (choice === 'Leave Out') {
      fs.writeFileSync(file, withIgnoreLines(existing, lines));
      await repo.status();
    }
  }

  /** Runs a commit; if Git has no name/email for you, asks once and retries. */
  private async withIdentity(repo: Repository, commit: () => Promise<void>): Promise<void> {
    try {
      await commit();
    } catch (err) {
      if (!needsIdentity(err)) {
        throw err;
      }
      const name = await vscode.window.showInputBox({
        title: 'Your name',
        prompt: 'Git labels every shared change with your name and email. They are saved in this project only.',
        ignoreFocusOut: true,
      });
      const email = name && (await vscode.window.showInputBox({ title: 'Your email', prompt: 'Shown next to your changes.', ignoreFocusOut: true }));
      if (!name || !email) {
        throw new Stop();
      }
      await repo.setConfig('user.name', name);
      await repo.setConfig('user.email', email);
      await commit();
    }
  }

  dispose(): void {
    this.repoListener?.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}

/**
 * A GitHub client signed in through VS Code's own GitHub account (Accounts menu); VS Code keeps the
 * token. Under the end-to-end tests only, OVERTEX_E2E_GITHUB_API points it at a local fake server.
 */
async function githubClient(): Promise<GitHubClient> {
  const fake = process.env.OVERTEX_E2E && process.env.OVERTEX_E2E_GITHUB_API;
  if (fake) {
    return new GitHubClient('e2e', fetch, fake);
  }
  let session: vscode.AuthenticationSession | undefined;
  try {
    session = await vscode.authentication.getSession('github', ['repo'], { createIfNone: true });
  } catch {
    session = undefined;
  }
  if (!session) {
    void vscode.window.showWarningMessage('Overtex: inviting a co-author needs you to sign in to GitHub.');
    throw new Stop();
  }
  return new GitHubClient(session.accessToken, fetch);
}

/** Remotes Share Changes may send to: not a co-author's read-only copy. */
function ownRemotes(repo: Repository) {
  return repo.state.remotes.filter((r) => r.pushUrl !== READ_ONLY_PUSH_URL);
}

/** The remote your changes go to, if it is clear which one it is. */
function ownRemote(repo: Repository) {
  const name = pushRemote(
    ownRemotes(repo).map((r) => r.name),
    repo.state.HEAD?.upstream?.remote
  );
  return repo.state.remotes.find((r) => r.name === name);
}

/** The name of the remote that already gets changes from this co-author copy, if any. */
function coauthorRemote(repo: Repository, dir: string, target: HostedRepo): string | undefined {
  for (const r of repo.state.remotes) {
    const m = /^git@overtex-([0-9a-f]{16}):(.+)\.git$/.exec(r.fetchUrl ?? '');
    const meta = m ? readMeta(dir, m[1]) : undefined;
    if (m && meta && sameCopy({ host: meta.host, port: meta.port, path: m[2] }, target)) {
      return r.name;
    }
  }
  return undefined;
}

function asGitHubRepo(r: HostedRepo): GitHubRepo {
  const [owner, name] = r.path.split('/');
  return { owner, name };
}

function hostName(host: Host): string {
  return host === 'github.com' ? 'GitHub' : host === 'gitlab.com' ? 'GitLab' : host;
}

function serverName(server: Server): string {
  if (server.kind === 'github') {
    return 'GitHub';
  }
  return server.web === GITLAB_WEB ? 'GitLab' : server.web === CODEBERG_WEB ? 'Codeberg' : new URL(server.web).host;
}

/** The remote a new copy is added as, when the project already has an origin. */
function remoteName(server: Server): string {
  return server.kind === 'gitea' ? (server.web === CODEBERG_WEB ? 'codeberg' : 'gitea') : server.kind;
}

interface KeyMeta {
  /** invite: made by Create Invite Code; join: made when entering someone's invite. */
  role: 'invite' | 'join';
  /** The co-author copy the key reads, once known. */
  host?: Host;
  port?: number;
  path?: string;
  /** That copy's server's ssh host key, for a host that is not built in. */
  hostKey?: string;
}

/** The project folder that already entered an invite for this copy, if there is one in the projects folder. */
function joinedFolder(base: string, name: string, target: HostedRepo): string | undefined {
  for (let n = 1; n < 1000; n++) {
    const folder = path.join(base, n === 1 ? name : `${name}-${n}`);
    if (!fs.existsSync(folder)) {
      return undefined;
    }
    const dir = path.join(folder, '.git', 'overtex');
    const keys = path.join(dir, 'keys');
    for (const file of fs.existsSync(keys) ? fs.readdirSync(keys) : []) {
      const meta = file.endsWith('.json') ? readMeta(dir, file.slice(0, -'.json'.length)) : undefined;
      if (meta?.role === 'join' && sameCopy(meta, target)) {
        return folder;
      }
    }
  }
  return undefined;
}

function newKeyId(): string {
  return randomBytes(8).toString('hex');
}

function readMeta(dir: string, id: string): KeyMeta | undefined {
  if (!validKeyId(id)) {
    return undefined;
  }
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'keys', `${id}.json`), 'utf8'));
    if (m?.role !== 'invite' && m?.role !== 'join') {
      return undefined;
    }
    const host = validHostname(m.host) ? m.host : undefined;
    const port = validPort(m.port) ? m.port : undefined;
    const hostKey = normalizeHostKey(m.hostKey);
    return { role: m.role, host, port, path: typeof m.path === 'string' ? m.path : undefined, hostKey };
  } catch {
    return undefined;
  }
}

function writeMeta(dir: string, id: string, meta: KeyMeta): void {
  fs.writeFileSync(path.join(dir, 'keys', `${id}.json`), JSON.stringify(meta) + '\n');
}

/** Makes a new ed25519 key for the project with ssh-keygen (it comes with Git) and returns its public half. */
async function newKey(dir: string, id: string, meta: KeyMeta): Promise<string> {
  const keys = path.join(dir, 'keys');
  fs.mkdirSync(keys, { recursive: true, mode: 0o700 });
  const file = path.join(keys, id);
  await new Promise<void>((resolve, reject) => {
    execFile('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'overtex', '-f', file], (err) =>
      err ? reject(new Refusal('making a key needs ssh-keygen, which comes with Git. Install Git (or OpenSSH) and try again.')) : resolve()
    );
  });
  fs.chmodSync(file, 0o600);
  const key = normalizePublicKey(fs.readFileSync(`${file}.pub`, 'utf8'));
  if (!key) {
    throw new Refusal('ssh-keygen made a key Overtex cannot read. Try again.');
  }
  writeMeta(dir, id, meta);
  return key;
}

function allChanges(repo: Repository) {
  const s = repo.state;
  return [...s.indexChanges, ...s.workingTreeChanges, ...(s.untrackedChanges ?? [])];
}

function changeCount(repo: Repository): number {
  return new Set(allChanges(repo).map((c) => c.uri.toString())).size;
}

function askMessage(): Thenable<string | undefined> {
  return vscode.window.showInputBox({
    title: 'Share Changes',
    prompt: 'What did you change? (optional, press Enter to skip)',
    placeHolder: 'Update',
    ignoreFocusOut: true,
  });
}

function hasConflictMarkers(file: string): boolean {
  try {
    return /^<{7}(?: |$)[\s\S]*^>{7}(?: |$)/m.test(fs.readFileSync(file, 'utf8'));
  } catch {
    return false; // Deleted on one side: nothing to mark.
  }
}

async function showConflicts(files: vscode.Uri[], message: string): Promise<void> {
  if (files[0]) {
    await vscode.commands.executeCommand('vscode.open', files[0]);
  }
  void vscode.commands.executeCommand('workbench.view.scm');
  void vscode.window.showWarningMessage(`Overtex: ${message}`);
}

function done(what: string, warnings: string[]): void {
  if (warnings.length) {
    void vscode.window.showWarningMessage(`Overtex: ${what}, but ${warnings.join('; ')}`);
  } else {
    void vscode.window.setStatusBarMessage(`Overtex: ${what}`, 4000);
  }
}
