// Pure helpers for joining a project you were invited to: where its folder goes on your computer. No
// vscode import, so they are unit tested.
import * as path from 'path';
import { parseRemote, serverPath } from './inviteCode';

/** The projects folder from the setting: `~` is your home folder, an empty or relative value means ~/Overtex. */
export function projectsFolder(setting: string | undefined, home: string): string {
  const raw = (setting ?? '').trim();
  const expanded = raw === '~' ? home : raw.startsWith('~/') || raw.startsWith('~\\') ? path.join(home, raw.slice(2)) : raw;
  return expanded && path.isAbsolute(expanded) ? path.normalize(expanded) : path.join(home, 'Overtex');
}

/**
 * A folder name for the project inside the projects folder: the repository's name, with -2, -3, … when a
 * folder of that name is there already. undefined if the name could step out of the folder.
 */
export function cloneFolderName(name: string, exists: (folder: string) => boolean): string | undefined {
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(name) || /^\.+$/.test(name) || name.startsWith('-')) {
    return undefined;
  }
  for (let n = 1; n < 1000; n++) {
    const folder = n === 1 ? name : `${name}-${n}`;
    if (!exists(folder)) {
      return folder;
    }
  }
  return undefined;
}

/** Whether a background look is due: never looked, or the last look was at least `every` ms ago. */
export function shouldCheck(now: number, last: number | undefined, every: number): boolean {
  return typeof last !== 'number' || !Number.isFinite(last) || now - last >= every || now < last;
}

/** What to say when no invitation is waiting: only about the sites that were really asked. */
export function nothingWaiting(github: boolean, gitlab: string[]): string {
  const sites = [...(github ? ['GitHub'] : []), ...gitlab];
  const where = sites.length > 1 ? `${sites.slice(0, -1).join(', ')} or ${sites[sites.length - 1]}` : sites[0];
  if (!github) {
    return where
      ? `no new projects on ${where}. GitHub was not checked, because you are not signed in to it.`
      : 'could not look for invitations, because you are not signed in to GitHub.';
  }
  return `no invitations are waiting on ${where}. If you already accepted one in an email or on the web, open the project by its address.`;
}

/**
 * A project address someone pasted (a web page of the project, or what Git clones from), if it is on
 * GitHub or one of these GitLab servers. `web` is that server; not set for GitHub.
 */
export function projectAddress(text: string, gitlab: string[]): { label: string; web?: string } | undefined {
  // The address bar of a page inside the project: /owner/name/tree/main, /group/name/-/issues.
  const cut = text
    .trim()
    .replace(/[?#].*$/, '')
    .replace(/^(https:\/\/[^/]+\/.+?)\/-(?:\/.*)?$/i, '$1')
    .replace(/^(https:\/\/(?:www\.)?github\.com\/[^/]+\/[^/]+)\/.*$/i, '$1')
    .replace(/^https:\/\/www\.github\.com\//i, 'https://github.com/');
  const at = parseRemote(cut);
  if (!at) {
    return undefined;
  }
  if (at.host === 'github.com') {
    return at.port ? undefined : { label: at.path };
  }
  for (const web of gitlab) {
    const url = new URL(web);
    const same = at.ssh ? url.hostname === at.host : url.host === (at.port ? `${at.host}:${at.port}` : at.host);
    const label = same ? (at.ssh ? at.path : serverPath(web, at.path)) : undefined;
    if (label) {
      return { label, web };
    }
  }
  return undefined;
}
