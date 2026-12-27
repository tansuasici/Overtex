// Messages several commands share, each with a button for the way out: Git is missing, and there is no
// LaTeX document to work on.
import * as vscode from 'vscode';

const TEX_LANGUAGES = new Set(['latex', 'tex']);

/** Git is turned off in VS Code, or not installed: what to do about it. */
export function tellNoGit(): void {
  if (vscode.workspace.getConfiguration('git').get<boolean>('enabled') === false) {
    void vscode.window
      .showErrorMessage('Overtex: sharing needs Git, which is turned off in VS Code\'s settings (git.enabled).', 'Open Settings')
      .then((c) => c && vscode.commands.executeCommand('workbench.action.openSettings', 'git.enabled'));
    return;
  }
  void vscode.window
    .showErrorMessage(
      'Overtex: sharing needs Git, and VS Code did not find it. Install Git, then quit VS Code completely and open it again.',
      'Download Git'
    )
    .then((c) => c && vscode.env.openExternal(vscode.Uri.parse('https://git-scm.com/downloads')));
}

/**
 * No main document for a command: `action` ends the sentence "no LaTeX document found to …". An
 * unsaved new document in front is the usual reason, since Overtex works on files on disk.
 */
export function tellNoDocument(action: string): void {
  const doc = vscode.window.activeTextEditor?.document;
  if (doc?.isUntitled && TEX_LANGUAGES.has(doc.languageId)) {
    void vscode.window
      .showWarningMessage('Overtex: save this document first. Overtex works on files on your disk.', 'Save')
      .then(async (c) => {
        if (c) {
          await vscode.window.showTextDocument(doc);
          await vscode.commands.executeCommand('workbench.action.files.save');
        }
      });
    return;
  }
  const buttons = vscode.workspace.workspaceFolders?.length ? ['New Document'] : ['New Document', 'Open Folder'];
  void vscode.window.showWarningMessage(`Overtex: no LaTeX document found to ${action}.`, ...buttons).then((c) => {
    if (c) {
      void vscode.commands.executeCommand(c === 'New Document' ? 'overtex.newDocument' : 'vscode.openFolder');
    }
  });
}
