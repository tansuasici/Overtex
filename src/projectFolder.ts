// Where a project you join goes on your computer (overtex.projectsFolder), and opening it. Shared by
// Pending Invitations and invite codes; the pure parts are in joinProject.ts.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cloneFolderName, projectsFolder } from './joinProject';

/** The folder projects go into. `override` is for the end-to-end tests. */
export function projectsBase(override?: string): string {
  return projectsFolder(override ?? vscode.workspace.getConfiguration('overtex').get<string>('projectsFolder'), os.homedir());
}

/** A folder for the project that is not there yet, inside the projects folder (which is made if needed). */
export function newProjectFolder(name: string, base: string): string {
  fs.mkdirSync(base, { recursive: true });
  const folder = cloneFolderName(name, (f) => fs.existsSync(path.join(base, f)));
  const target = folder && path.join(base, folder);
  const rel = target && path.relative(base, target);
  if (!target || !rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Overtex cannot make a folder for "${name}" in ${base}.`);
  }
  return target;
}

/** Opens a project folder: in this window if it has none open, else in a new one. Does nothing under the end-to-end tests. */
export async function openProjectFolder(target: string, label: string): Promise<void> {
  if (process.env.OVERTEX_E2E) {
    return;
  }
  // In a remote window (SSH, WSL, a container) Overtex runs, and made the folder, on the remote machine.
  const remote = vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === 'vscode-remote')?.uri.authority;
  if (vscode.env.remoteName && !remote) {
    void vscode.window.showInformationMessage(`Overtex: ${label} is in ${target} on ${vscode.env.remoteName}. Open that folder to work on it.`);
    return;
  }
  const uri = remote ? vscode.Uri.from({ scheme: 'vscode-remote', authority: remote, path: vscode.Uri.file(target).path }) : vscode.Uri.file(target);
  // Opening the folder in this window restarts the extension host: nothing may come after it.
  await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: !!vscode.workspace.workspaceFolders?.length });
}
