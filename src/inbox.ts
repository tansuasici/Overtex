// Invitations waiting for you: GitHub repositories someone invited you to edit, and GitLab projects
// someone added you to. Overtex looks for them quietly (only with a sign-in or token you already gave
// it, never asking for one in the background), shows how many there are in the status bar, and lets you
// join, decline or open them without leaving VS Code. Joining clones the project into your projects
// folder (overtex.projectsFolder) and opens it.
import * as vscode from 'vscode';
import { execFile } from 'child_process';
import type { GitExtension } from './types/git';
import { GitHubClient, GitHubError, type Invitation } from './shared/github';
import { GitLabClient } from './shared/gitlab';
import { ForgeError } from './shared/forge';
import { validRepoPath } from './inviteCode';
import { nothingWaiting, projectAddress, shouldCheck } from './joinProject';
import { newProjectFolder, openProjectFolder, projectsBase } from './projectFolder';
import { askToken, gitlabServers, tokenKey } from './gitSync';
import { SteadyState } from './steadyState';
import { tellNoGit } from './tell';

/** globalState keys. Nothing here is a secret: names of projects and when Overtex last looked. */
const LAST_CHECK = 'overtex.inbox.lastCheck';
const ITEMS = 'overtex.inbox.items';
const NOTIFIED = 'overtex.inbox.notified';
const GITLAB = 'overtex.inbox.gitlab';
const TO_CLONE = 'overtex.inbox.toClone';

const OPEN_PROJECT = 'Open a Project…';

const STARTUP_EVERY = 10 * 60_000;
const FOCUS_EVERY = 15 * 60_000;

/** Something waiting for you. */
export interface InboxItem {
  /** Stable across checks: names it in the notified list. */
  key: string;
  kind: 'github' | 'gitlab' | 'joined';
  /** owner/name or group/name, checked. */
  label: string;
  /** GitHub, gitlab.com or the server's host. */
  site: string;
  /** Your server's web address, for GitLab (and joined GitLab projects). */
  web?: string;
  /** The login of whoever invited you (GitHub only). */
  from?: string;
  inviteId?: number;
  expired?: boolean;
  /** https address, built from the checked label, never taken from an answer as is. */
  cloneUrl: string;
  /** The repository's own name: the folder it is cloned into. */
  name: string;
}

/**
 * What the end-to-end tests pass to Overtex: Pending Invitations, so nothing waits on a prompt.
 * `label` picks the project, `choice` is the button pressed (a decline is then not asked again),
 * `folder` is the projects folder.
 */
export interface InboxArgs {
  label?: string;
  choice?: string;
  folder?: string;
  /** The address typed for Open a Project…. */
  address?: string;
}

/** The sites a look got an answer from. */
interface Checked {
  github: boolean;
  gitlab: string[];
}

interface GitLabState {
  /** ISO time: projects you were added to after this are new. */
  since: string;
  pending: InboxItem[];
}

export function registerInbox(context: vscode.ExtensionContext): void {
  const inbox = new Inbox(context);
  context.subscriptions.push(
    inbox,
    // The answers in `args` skip every question, so only the end-to-end tests may pass them.
    vscode.commands.registerCommand('overtex.pendingInvitations', (args?: InboxArgs) => inbox.open(process.env.OVERTEX_E2E ? args : undefined))
  );
  inbox.start();
}

class Inbox implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('overtex.invitations', vscode.StatusBarAlignment.Left, 48);
  private readonly disposables: vscode.Disposable[] = [this.item];
  private quiet: Promise<{ items: InboxItem[]; checked: Checked }> | undefined;

  private readonly state: SteadyState;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.state = new SteadyState(context.globalState);
    this.disposables.push(this.state);
    this.item.name = 'Overtex Invitations';
    this.item.command = 'overtex.pendingInvitations';
  }

  start(): void {
    this.show(this.cached());
    // The end-to-end tests check every request: they look only when the command runs.
    if (process.env.OVERTEX_E2E) {
      return;
    }
    const timer = setTimeout(() => void this.quietly(STARTUP_EVERY), 5000);
    this.disposables.push(
      { dispose: () => clearTimeout(timer) },
      vscode.window.onDidChangeWindowState((s) => s.focused && void this.quietly(FOCUS_EVERY)),
      vscode.authentication.onDidChangeSessions((e) => e.provider.id === 'github' && void this.quietly(0))
    );
  }

  /** Overtex: Pending Invitations. Asks you to sign in to GitHub if you have not. */
  async open(args?: InboxArgs): Promise<string | undefined> {
    if (args?.address !== undefined) {
      return this.openByAddress(args);
    }
    let items: InboxItem[];
    let checked: Checked;
    try {
      ({ items, checked } = await this.check(true));
    } catch (err) {
      void vscode.window.showErrorMessage(`Overtex: ${message(err)}`);
      return undefined;
    }
    // You are looking at them now: a background look should not bring them up again.
    await this.markNotified(items);
    if (args?.label !== undefined) {
      const item = items.find((i) => i.label === args.label);
      return item && this.offer(item, args);
    }
    const signIn = 'Sign In to GitHub';
    if (!items.length) {
      const text = `Overtex: ${nothingWaiting(checked.github, checked.gitlab)}`;
      const c = await (checked.github
        ? vscode.window.showInformationMessage(text, OPEN_PROJECT)
        : vscode.window.showWarningMessage(text, signIn, OPEN_PROJECT));
      if (c === signIn) {
        return (await githubClient(true)) ? this.open() : undefined;
      }
      return c === OPEN_PROJECT ? this.openByAddress() : undefined;
    }
    if (!checked.github) {
      void vscode.window
        .showWarningMessage('Overtex: GitHub was not checked for invitations, because you are not signed in to it.', signIn)
        .then(async (c) => c && (await githubClient(true)) && this.open());
    }
    if (items.length === 1) {
      return this.offer(items[0]);
    }
    const chosen = await vscode.window.showQuickPick(
      [
        ...items.map((i) => ({ label: i.label, description: describe(i), item: i as InboxItem | undefined })),
        { label: OPEN_PROJECT, description: 'one you were given access to already', item: undefined },
      ],
      { title: 'Overtex: invitations waiting for you', placeHolder: 'Pick a project to join, decline or open' }
    );
    if (!chosen) {
      return undefined;
    }
    return chosen.item ? this.offer(chosen.item) : this.openByAddress();
  }

  /**
   * Gets a project you can already see, by its address: one you accepted from GitHub's email, say, which
   * is on no list Overtex can ask for.
   */
  private async openByAddress(args?: InboxArgs): Promise<string | undefined> {
    const servers = gitlabServers(this.context);
    const typed =
      args?.address ??
      (await vscode.window.showInputBox({
        title: 'Open a project you were given access to',
        prompt: "Paste the project's web address. Overtex gets the project into your projects folder and opens it.",
        placeHolder: 'https://github.com/owner/paper',
        ignoreFocusOut: true,
        validateInput: (v) =>
          !v.trim() || projectAddress(v, servers) ? undefined : `Use the address of a project on GitHub or ${servers.map(siteOf).join(', ')}. For another server, run Git: Clone.`,
      }));
    const at = typed ? projectAddress(typed, servers) : undefined;
    if (!at) {
      return undefined;
    }
    try {
      if (!(await haveGit())) {
        tellNoGit();
        return undefined;
      }
      const name = at.label.split('/').pop()!;
      if (!at.web) {
        if (!(await githubClient(true)) && !process.env.OVERTEX_E2E) {
          return undefined;
        }
        const item: InboxItem = { key: `joined:GitHub:${at.label}`, kind: 'joined', label: at.label, site: 'GitHub', cloneUrl: `https://github.com/${at.label}.git`, name };
        return await this.cloneAndOpen(item, args?.folder);
      }
      const item = fromGitLab(at.web, at.label);
      if (!item) {
        return undefined;
      }
      const kept = process.env.OVERTEX_E2E ? 'e2e' : await this.context.secrets.get(tokenKey(at.web));
      const fresh = kept ? undefined : await askToken('gitlab', at.web, `To get ${at.label}`);
      if (!kept && !fresh) {
        return undefined;
      }
      return await this.cloneAndOpen(item, args?.folder, fresh);
    } catch (err) {
      void vscode.window.showErrorMessage(`Overtex: ${message(err)}`);
      return undefined;
    }
  }

  /** A background look, at most every `every` ms across all windows. Errors stay quiet. */
  private async quietly(every: number): Promise<void> {
    if (!shouldCheck(Date.now(), this.state.get<number>(LAST_CHECK), every)) {
      this.show(this.cached());
      return;
    }
    let items: InboxItem[];
    try {
      ({ items } = await this.check(false));
    } catch {
      return;
    }
    const notified = new Set(this.state.get<string[]>(NOTIFIED) ?? []);
    const fresh = items.filter((i) => !notified.has(i.key) && !i.expired);
    if (!fresh.length) {
      return;
    }
    await this.markNotified(fresh);
    if (fresh.length === 1) {
      await this.offer(fresh[0]);
    } else if ((await vscode.window.showInformationMessage(`Overtex: ${fresh.length} new project invitations are waiting for you.`, 'Show')) === 'Show') {
      await this.open();
    }
  }

  private async markNotified(items: InboxItem[]): Promise<void> {
    const notified = this.state.get<string[]>(NOTIFIED) ?? [];
    const add = items.map((i) => i.key).filter((k) => !notified.includes(k));
    if (add.length) {
      await this.state.update(NOTIFIED, [...notified, ...add].slice(-200));
    }
  }

  /**
   * Looks for invitations now. `interactive`: you asked, so GitHub may ask you to sign in and
   * problems are shown. Background looks share one request; yours waits for it, then looks itself.
   */
  private async check(interactive: boolean): Promise<{ items: InboxItem[]; checked: Checked }> {
    if (!interactive) {
      this.quiet ??= this.doCheck(false).finally(() => (this.quiet = undefined));
      return this.quiet;
    }
    await this.quiet?.catch(() => undefined);
    return this.doCheck(true);
  }

  private async doCheck(interactive: boolean): Promise<{ items: InboxItem[]; checked: Checked }> {
    const checked: Checked = { github: false, gitlab: [] };
    await this.state.update(LAST_CHECK, Date.now());
    const hasGitLab = await this.hasGitLabToken();
    // Each site on its own: GitHub being offline does not hide GitLab projects, or the other way round.
    let github: InboxItem[] = [];
    let problem: unknown;
    try {
      // Someone who only uses GitLab is not asked to sign in to GitHub every time.
      const gh = await githubClient(interactive && !hasGitLab, false);
      github = gh ? (await gh.invitations()).map(fromInvitation) : [];
      checked.github = !!gh;
    } catch (err) {
      problem = err;
    }
    const gitlab = await this.gitlabItems(interactive, checked);
    const joined = this.state.get<InboxItem[]>(TO_CLONE) ?? [];
    const items = [...joined, ...github.filter((g) => !joined.some((j) => j.label === g.label && j.site === g.site)), ...gitlab];
    await this.state.update(ITEMS, items);
    this.show(items);
    if (problem && !items.length) {
      throw problem;
    }
    if (problem && interactive) {
      checked.github = true; // Tried, and the reason it failed is shown here.
      void vscode.window.showWarningMessage(`Overtex: could not look for GitHub invitations: ${message(problem)}`);
    }
    return { items, checked };
  }

  private async hasGitLabToken(): Promise<boolean> {
    if (process.env.OVERTEX_E2E) {
      return false;
    }
    for (const web of gitlabServers(this.context)) {
      if (await this.context.secrets.get(tokenKey(web))) {
        return true;
      }
    }
    return false;
  }

  /** New GitLab projects on each server you gave Overtex a token for. A server that fails is skipped. */
  private async gitlabItems(interactive: boolean, checked: Checked): Promise<InboxItem[]> {
    const states = { ...(this.state.get<Record<string, GitLabState>>(GITLAB) ?? {}) };
    const out: InboxItem[] = [];
    const fake = process.env.OVERTEX_E2E && process.env.OVERTEX_E2E_GITLAB_API;
    if (process.env.OVERTEX_E2E && !fake) {
      // The tests never reach a real server.
      return out;
    }
    for (const web of gitlabServers(this.context)) {
      const token = fake ? 'e2e' : await this.context.secrets.get(tokenKey(web));
      if (!token) {
        continue;
      }
      const now = new Date().toISOString();
      const state = states[web];
      if (!state) {
        // The first look only notes the time: projects you were in already are not news.
        states[web] = { since: now, pending: [] };
        checked.gitlab.push(siteOf(web));
        continue;
      }
      try {
        const client = new GitLabClient(token, fetch, fake || `${web}/api/v4`);
        let since = state.since;
        for (const e of await client.joinedSince(state.since)) {
          let p: { path: string } | undefined;
          try {
            p = await client.getProject(String(e.projectId));
          } catch (err) {
            // Gone or not yours any more: skip it. Anything else: try this one again next time.
            if (!(err instanceof ForgeError && err.status === 404)) {
              break;
            }
          }
          const item = p && fromGitLab(web, p.path);
          if (item && !state.pending.some((x) => x.key === item.key)) {
            state.pending.push(item);
          }
          since = Date.parse(e.at) > Date.parse(since) ? new Date(Date.parse(e.at)).toISOString() : since;
        }
        state.since = since;
        checked.gitlab.push(siteOf(web));
      } catch (err) {
        if (interactive) {
          this.lookFailed(web, err);
        }
      }
      out.push(...state.pending);
    }
    await this.state.update(GITLAB, states);
    return out;
  }

  /** Says why a GitLab server could not be asked; a token it does not take can be replaced here. */
  private lookFailed(web: string, err: unknown): void {
    const rejected = err instanceof ForgeError && err.status === 401;
    void vscode.window
      .showWarningMessage(`Overtex: could not look for new projects on ${siteOf(web)}: ${message(err)}`, ...(rejected ? ['Enter a New Token'] : []))
      .then(async (c) => {
        const token = c && (await askToken('gitlab', web, 'To look for projects you were added to'));
        if (token) {
          await this.context.secrets.store(tokenKey(web), token);
          await this.open();
        }
      });
  }

  /**
   * The question for one item, with the buttons that answer it. Gives the folder the project was
   * cloned into, or 'declined' / 'forgotten'.
   */
  private async offer(item: InboxItem, args?: InboxArgs): Promise<string | undefined> {
    const ask = async (text: string, warn: boolean, ...buttons: string[]) =>
      args?.choice ?? (warn ? vscode.window.showWarningMessage(text, ...buttons) : vscode.window.showInformationMessage(text, ...buttons));
    try {
      if (item.kind === 'github' && item.expired) {
        const c = await ask(
          `Overtex: ${item.from}'s invitation to ${item.label} has run out (GitHub keeps them for 7 days). Ask ${item.from} to invite you again.`,
          true,
          'Remove It'
        );
        return c === 'Remove It' ? this.decline(item, false) : undefined;
      }
      if (item.kind === 'github') {
        const c = await ask(`Overtex: ${item.from} invited you to edit ${item.label} on GitHub.`, false, 'Join', 'Decline', 'Later');
        if (c === 'Join') {
          return await this.join(item, args?.folder);
        }
        return c === 'Decline' ? await this.decline(item, !args?.choice) : undefined;
      }
      const what = item.kind === 'gitlab' ? `You were added to ${item.label} on ${item.site}.` : `You joined ${item.label}, but it is not on this computer yet.`;
      const c = await ask(`Overtex: ${what}`, false, 'Open', 'Later', "Don't Show Again");
      if (c === 'Open') {
        return await this.cloneAndOpen(item, args?.folder);
      }
      if (c === "Don't Show Again") {
        await this.forget(item);
        return 'forgotten';
      }
      return undefined;
    } catch (err) {
      void vscode.window.showErrorMessage(`Overtex: ${message(err)}`);
      return undefined;
    }
  }

  private async join(item: InboxItem, folder?: string): Promise<string | undefined> {
    if (!(await haveGit())) {
      // Before accepting: without Git the project could not be brought here.
      tellNoGit();
      return undefined;
    }
    const gh = await githubClient(true);
    if (!gh || item.inviteId === undefined) {
      return undefined;
    }
    await gh.acceptInvitation(item.inviteId);
    // Accepted: GitHub forgets the invitation, so Overtex remembers the project until it is cloned.
    const joined: InboxItem = { ...item, kind: 'joined', key: `joined:${item.site}:${item.label}`, inviteId: undefined };
    const list = (this.state.get<InboxItem[]>(TO_CLONE) ?? []).filter((j) => j.key !== joined.key);
    await this.state.update(TO_CLONE, [...list, joined]);
    await this.drop(item);
    // Still listed if the clone fails, so Open can try again.
    await this.state.update(ITEMS, [joined, ...this.cached().filter((i) => i.key !== joined.key)]);
    return this.cloneAndOpen(joined, folder);
  }

  private async decline(item: InboxItem, ask: boolean): Promise<string | undefined> {
    if (ask) {
      const c = await vscode.window.showWarningMessage(
        `Decline ${item.from}'s invitation to ${item.label}?`,
        { modal: true, detail: `${item.from} would have to invite you again to let you in.` },
        'Decline'
      );
      if (c !== 'Decline') {
        return undefined;
      }
    }
    const gh = await githubClient(true);
    if (!gh || item.inviteId === undefined) {
      return undefined;
    }
    await gh.declineInvitation(item.inviteId);
    await this.drop(item);
    vscode.window.setStatusBarMessage(`Overtex: declined the invitation to ${item.label}.`, 5000);
    return 'declined';
  }

  /** Clones the project into your projects folder and opens it. */
  private async cloneAndOpen(item: InboxItem, folder?: string, token?: string): Promise<string | undefined> {
    if (!(await haveGit())) {
      tellNoGit();
      return undefined;
    }
    const target = newProjectFolder(item.name, projectsBase(folder));
    const header = await this.authHeader(item, token);
    const url = process.env.OVERTEX_E2E && process.env.OVERTEX_E2E_CLONE_BASE ? `${process.env.OVERTEX_E2E_CLONE_BASE}/${item.label}.git` : item.cloneUrl;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Overtex: getting ${item.label}` },
      () => clone(url, target, header)
    );
    if (token && item.web) {
      // Typed for this project, and the server took it.
      await this.context.secrets.store(tokenKey(item.web), token);
    }
    if (item.kind !== 'github') {
      await this.forget(item);
    }
    await openProjectFolder(target, item.label);
    return target;
  }

  /**
   * The Authorization header git sends for this one clone, to the project's own server only. It goes
   * to git in its environment (not its arguments or a file), so it is not kept in the clone's config.
   */
  private async authHeader(item: InboxItem, typed?: string): Promise<{ origin: string; value: string } | undefined> {
    if (process.env.OVERTEX_E2E) {
      return undefined;
    }
    if (item.site === 'GitHub') {
      const session = await vscode.authentication.getSession('github', ['repo'], { silent: true }).then(
        (s) => s,
        () => undefined
      );
      return session && { origin: 'https://github.com/', value: basic(`x-access-token:${session.accessToken}`) };
    }
    const token = typed ?? (item.web && (await this.context.secrets.get(tokenKey(item.web))));
    return token ? { origin: `${item.web}/`, value: basic(`oauth2:${token}`) } : undefined;
  }

  private async forget(item: InboxItem): Promise<void> {
    await this.drop(item);
    const joined = (this.state.get<InboxItem[]>(TO_CLONE) ?? []).filter((j) => j.key !== item.key);
    await this.state.update(TO_CLONE, joined);
    const states = { ...(this.state.get<Record<string, GitLabState>>(GITLAB) ?? {}) };
    for (const s of Object.values(states)) {
      s.pending = s.pending.filter((p) => p.key !== item.key);
    }
    await this.state.update(GITLAB, states);
    this.show(this.cached());
  }

  /** Takes an item off the list shown in the status bar. */
  private async drop(item: InboxItem): Promise<void> {
    await this.state.update(
      ITEMS,
      this.cached().filter((i) => i.key !== item.key)
    );
    this.show(this.cached());
  }

  private cached(): InboxItem[] {
    const items = this.state.get<unknown>(ITEMS);
    return Array.isArray(items) ? (items as InboxItem[]) : [];
  }

  private show(items: InboxItem[]): void {
    const n = items.filter((i) => !i.expired).length;
    if (!n) {
      this.item.hide();
      return;
    }
    this.item.text = `$(mail) ${n}`;
    this.item.tooltip = `Overtex: ${n} project invitation${n === 1 ? '' : 's'} waiting for you. Click to see them.`;
    this.item.show();
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}

/**
 * GitHub through VS Code's own account. In the background only a sign-in you already gave Overtex is
 * used; `ask` lets VS Code ask you to sign in, and `tell` says so if you did not.
 */
async function githubClient(ask: boolean, tell = ask): Promise<GitHubClient | undefined> {
  const fake = process.env.OVERTEX_E2E && process.env.OVERTEX_E2E_GITHUB_API;
  if (fake) {
    return new GitHubClient('e2e', fetch, fake);
  }
  if (process.env.OVERTEX_E2E) {
    return undefined;
  }
  const session = await vscode.authentication.getSession('github', ['repo'], ask ? { createIfNone: true } : { silent: true }).then(
    (s) => s,
    () => undefined
  );
  if (!session && tell) {
    void vscode.window.showWarningMessage('Overtex: this needs you to sign in to GitHub.');
  }
  return session && new GitHubClient(session.accessToken, fetch);
}

function fromInvitation(i: Invitation): InboxItem {
  const label = `${i.repo.owner}/${i.repo.name}`;
  return { key: `github:${i.id}`, kind: 'github', label, site: 'GitHub', from: i.inviter, inviteId: i.id, expired: i.expired, cloneUrl: i.cloneUrl, name: i.repo.name };
}

/** A GitLab project as an inbox item, if its path is one Overtex accepts for that server. */
export function fromGitLab(web: string, projectPath: string): InboxItem | undefined {
  const host = new URL(web).hostname;
  if (!validRepoPath(host, projectPath)) {
    return undefined;
  }
  const name = projectPath.split('/').pop()!;
  return { key: `gitlab:${web}:${projectPath}`, kind: 'gitlab', label: projectPath, site: siteOf(web), web, cloneUrl: `${web}/${projectPath}.git`, name };
}

function siteOf(web: string): string {
  return new URL(web).host;
}

function describe(i: InboxItem): string {
  if (i.kind === 'joined') {
    return 'joined, not on this computer yet';
  }
  if (i.kind === 'gitlab') {
    return `added on ${i.site}`;
  }
  return i.expired ? `from ${i.from}, ran out` : `from ${i.from} on GitHub`;
}

function basic(userPass: string): string {
  return `Basic ${Buffer.from(userPass, 'utf8').toString('base64')}`;
}

function message(err: unknown): string {
  return err instanceof GitHubError || err instanceof ForgeError || err instanceof Error ? err.message : String(err);
}

function gitAtLeast(git: string, major: number, minor: number): Promise<boolean> {
  return new Promise((resolve) =>
    execFile(git, ['--version'], { timeout: 10_000 }, (err, stdout) => {
      const m = /(\d+)\.(\d+)/.exec(stdout ?? '');
      resolve(!err && !!m && (Number(m[1]) > major || (Number(m[1]) === major && Number(m[2]) >= minor)));
    })
  );
}

/** Whether there is a Git to run at all. */
async function haveGit(): Promise<boolean> {
  return gitAtLeast(await gitPath(), 1, 0);
}

async function gitPath(): Promise<string> {
  try {
    const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
    const exports = ext && (ext.isActive ? ext.exports : await ext.activate());
    return exports?.enabled ? exports.getAPI(1).git.path : 'git';
  } catch {
    return 'git';
  }
}

/** git clone, with no prompts; the header (if any) only for the project's own server. */
async function clone(url: string, target: string, header: { origin: string; value: string } | undefined): Promise<void> {
  const git = await gitPath();
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (header) {
    if (!(await gitAtLeast(git, 2, 31))) {
      throw new Error('Getting a project you were invited to needs git 2.31 or newer. Update git and try again.');
    }
    // Added after any GIT_CONFIG_* you set yourself, not over them.
    const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10);
    const i = Number.isSafeInteger(n) && n > 0 ? n : 0;
    env.GIT_CONFIG_COUNT = String(i + 1);
    env[`GIT_CONFIG_KEY_${i}`] = `http.${header.origin}.extraHeader`;
    env[`GIT_CONFIG_VALUE_${i}`] = `Authorization: ${header.value}`;
  }
  await new Promise<void>((resolve, reject) => {
    execFile(git, ['clone', '--', url, target], { env, timeout: 10 * 60_000 }, (err, _stdout, stderr) => {
      if (!err) {
        resolve();
        return;
      }
      const why = /Authentication failed|could not read Username|The requested URL returned error: 40[13]\b/i.test(stderr)
        ? 'the server did not let you in. Check that you accepted the invitation with the same account.'
        : /not found|does not exist/i.test(stderr)
          ? 'the project was not found. It may have been renamed or removed.'
          : 'git could not clone it. Check your internet connection and try again.';
      reject(new Error(`Could not get ${url}: ${why}`));
    });
  });
}
