import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

import type { OvertexApi, OvertexE2e } from './api';
import { BibIndex } from './latex/bibIndex';
import { registerLabels } from './labels';
import { registerInsertHelpers } from './insertHelpers';
import { registerSymbolPalette } from './symbolPalette';
import { registerLibrary } from './library';
import type { E2eFromViewerMessage } from './shared/messages';
import { buildSettings, settings } from './config';
import { registerBibCompletion } from './latex/bibCompletion';
import { BuildResult, Builder, isToolMissingMessage, outputPaths } from './latex/builder';
import { LATEX_WORKSHOP_ID, LW_AUTOBUILD_SETTING, hasBuildConflict } from './latex/conflicts';
import { BuildDiagnostics } from './latex/diagnostics';
import { findMainFile } from './latex/mainFile';
import { Texlab } from './latex/texlab';
import { TEXLAB_EXTENSION_ID } from './latex/texlabConfig';
import { BuildStatus } from './statusBar';
import { toWorkspacePath } from './synctex/paths';
import { SyncTex } from './synctex/synctex';
import { findWord } from './shared/clickedWord';
import type { ClickedWord } from './shared/clickedWord';
import { PdfPanel } from './viewer/pdfPanel';
import { notesFilePath } from './shared/notes';
import { checkSetupCommand, nudgeIfSetupMissing, openWalkthrough, useMainFile } from './setupCheck';
import { TEMPLATES, placeTemplate } from './latex/templates';
import { addCitation } from './addCitation';
import { citeFromZotero } from './citeFromZotero';
import { CompareArgs, compareVersionsCommand } from './compareVersions';
import { ReviewArgs, exportReviewPdfCommand } from './reviewPdf';
import { exportArxiv } from './exportArxiv';
import { exportPdfWithNotesCommand } from './pdfWithNotes';
import { SubmissionCheck } from './checkSubmission';
import { BibliographyCheck } from './checkBib';
import { GrammarCheck } from './grammarCheck';
import { WordCounter } from './wordCount';
import { Highlighter } from './highlighter';
import { MathRenderer, registerMathPreview } from './mathPreview';
import { registerRefHover } from './refHover';
import { registerHistory } from './history';
import { registerTrackChanges } from './trackChanges';
import { registerSourceNotes } from './sourceNotes';
import { registerGitSync } from './gitSync';
import { registerInbox } from './inbox';
import { LatexWorkspace } from './latexWorkspace';
import { registerTodos } from './todos';
import { OutlineSync } from './outlineSync';
import { tellNoDocument } from './tell';

const TEX_LANGUAGES = new Set(['latex', 'tex']);

let texlab: Texlab | undefined;

export function activate(context: vscode.ExtensionContext): OvertexApi {
  const output = vscode.window.createOutputChannel('Overtex');
  // Overtex activates in every window (for Pending Invitations); LaTeX-only work waits for this.
  const latex = new LatexWorkspace();
  context.subscriptions.push(latex);
  const log = (text: string) => output.append(text);

  const builder = new Builder(buildSettings, log);
  const diagnostics = new BuildDiagnostics();
  const status = new BuildStatus();
  const synctex = new SyncTex(settings.synctexPath);
  const onDidStartBuild = new vscode.EventEmitter<{ mainFile: string }>();
  const onDidEndBuild = new vscode.EventEmitter<BuildResult>();

  // OVERTEX_E2E is set only by the end-to-end test runner (test/e2e).
  const e2eEvents = process.env.OVERTEX_E2E ? new vscode.EventEmitter<E2eFromViewerMessage>() : undefined;
  const pdfPanel = new PdfPanel(
    context.extensionUri,
    (pdfFile, page, x, y, word) => void inverseSearch(pdfFile, page, x, y, word),
    log,
    settings.viewerColorScheme,
    context.workspaceState,
    e2eEvents && ((msg) => e2eEvents.fire(msg))
  );
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(PdfPanel.viewType, {
      deserializeWebviewPanel: (panel) => pdfPanel.restore(panel),
    })
  );
  if (e2eEvents) {
    context.subscriptions.push(e2eEvents);
  }

  texlab = new Texlab(context, log);
  const server = texlab;
  // TexLab completes citations too; the built-in completion is the fallback when it is not running.
  const bibIndex = new BibIndex();
  const bibCompletion = registerBibCompletion(bibIndex, () => !server.isRunning);

  context.subscriptions.push(output, diagnostics, status, pdfPanel, onDidStartBuild, onDidEndBuild, texlab, bibIndex, bibCompletion);
  // Submission findings describe one build; the next build clears them.
  const submission = new SubmissionCheck(mainFile, build);
  const version = (context.extension.packageJSON as { version?: string }).version ?? '';
  const userAgent = `Overtex/${version} (https://github.com/tansuasici/Overtex)`;
  const bibCheck = new BibliographyCheck(mainFile, userAgent);
  const grammar = new GrammarCheck(mainFile, context.extensionPath);
  context.subscriptions.push(grammar);
  const papers = registerLibrary(context, {
    index: bibIndex,
    mainFile,
    userAgent,
    showPdf: (pdf) => pdfPanel.show(pdf),
    pdfFor,
    forward: (pdf, file, line, column) => synctex.forward(pdf, file, line, column),
    onDidBuild: onDidEndBuild.event,
  });
  const labels = registerLabels(context, {
    useFallbackProviders: () => !server.isRunning && !vscode.extensions.getExtension(TEXLAB_EXTENSION_ID),
  });
  const insertHelpers = registerInsertHelpers(context, {
    mainFile,
    labelKeys: async () => (await labels.groups()).flatMap((g) => g.keys),
  });
  context.subscriptions.push(bibCheck);
  context.subscriptions.push(submission, onDidStartBuild.event(() => submission.clear()));
  const words = new WordCounter(mainFile);
  context.subscriptions.push(
    words,
    onDidEndBuild.event((result) => result.success && void words.update(result.mainFile)),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('overtex.wordCount') && words.refresh())
  );
  // A snapshot after each successful build feeds the History panel.
  const history = registerHistory(context, {
    mainFile,
    outDir: (main) => outputPaths(main, buildSettings().outDir).dir,
    showPdf: (pdf) => pdfPanel.show(pdf),
    log,
  });
  context.subscriptions.push(onDidEndBuild.event((result) => result.success && !result.cancelled && history.record(result.mainFile, result.pdfFile, 'build')));
  const trackChanges = registerTrackChanges(context, {
    mainFile,
    outDir: (main) => outputPaths(main, buildSettings().outDir).dir,
    requireTrust: (action) => requireTrust(action),
  });
  const mathRenderer = new MathRenderer(context.extensionPath, mainFile);
  const symbolPalette = registerSymbolPalette(context, mathRenderer, mainFile);
  context.subscriptions.push(
    new Highlighter(context.extensionUri),
    registerMathPreview(mathRenderer),
    registerRefHover({
      entry: (key) => labels.entry(key),
      auxFile: () => {
        const main = mainFile();
        return main ? outputPaths(main, buildSettings().outDir).aux : undefined;
      },
      renderer: mathRenderer,
    })
  );
  registerSourceNotes(context);
  registerGitSync(context, {
    builtPdf: () => {
      const main = mainFile();
      return main ? pdfFor(main) : undefined;
    },
    requireTrust,
    log,
    saveDocuments,
    showStatus: () => latex.active,
    onDidChangeShowStatus: latex.onDidBecomeLatex,
  });
  registerInbox(context);
  registerTodos(context);
  latex.whenLatex(() => void server.start());

  // ---- Main file and output paths ----

  function mainFile(): string | null {
    const editor = vscode.window.activeTextEditor;
    const active =
      editor && TEX_LANGUAGES.has(editor.document.languageId) && editor.document.uri.scheme === 'file'
        ? { path: editor.document.uri.fsPath, text: editor.document.getText() }
        : undefined;
    const folder = editor ? vscode.workspace.getWorkspaceFolder(editor.document.uri) : vscode.workspace.workspaceFolders?.[0];
    return findMainFile({
      workspaceRoot: folder?.uri.fsPath,
      configured: settings.mainFile(),
      active,
    });
  }

  useMainFile(mainFile);

  function pdfFor(main: string): string {
    return outputPaths(main, buildSettings().outDir).pdf;
  }

  // ---- Build ----

  let savingForBuild = false;

  /** latexmk can run arbitrary Perl from a project's .latexmkrc, so never run it in an untrusted workspace. */
  function requireTrust(action: string): boolean {
    if (vscode.workspace.isTrusted) {
      return true;
    }
    void vscode.window
      .showWarningMessage(`Overtex: ${action} is disabled because this workspace is not trusted.`, 'Manage Workspace Trust')
      .then((choice) => {
        if (choice) {
          void vscode.commands.executeCommand('workbench.trust.manage');
        }
      });
    return false;
  }

  /** Unsaved edits in other files would otherwise be missing from the PDF. */
  async function saveSources(): Promise<void> {
    await saveDocuments((d) => /\.(tex|bib|sty|cls)$/i.test(d.fileName));
  }

  /** Saves unsaved files without starting a build for each; gives those that could not be saved. */
  async function saveDocuments(which: (d: vscode.TextDocument) => boolean): Promise<vscode.TextDocument[]> {
    savingForBuild = true;
    try {
      const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === 'file' && which(d));
      const saved = await Promise.all(dirty.map((d) => d.save()));
      return dirty.filter((_, i) => !saved[i]);
    } finally {
      savingForBuild = false;
    }
  }

  async function build(target?: string): Promise<BuildResult | undefined> {
    if (!requireTrust('Building')) {
      return undefined;
    }
    const main = target ?? mainFile();
    if (!main) {
      tellNoDocument('build');
      return undefined;
    }

    await saveSources();

    status.building();
    onDidStartBuild.fire({ mainFile: main });
    const result = await builder.build(main);
    status.finished(result);
    diagnostics.update(result.entries, main);
    onDidEndBuild.fire(result);

    if (result.cancelled) {
      return result;
    }
    if (result.pdfFile) {
      if (pdfPanel.isOpen) {
        await pdfPanel.refresh(result.pdfFile, notesFilePath(main));
      } else if (result.success && settings.autoOpenViewer()) {
        await pdfPanel.show(result.pdfFile, true, notesFilePath(main));
      }
    }
    if (!result.success) {
      const errors = result.entries.filter((e) => e.severity === 'error');
      const first = errors[0]?.message ?? 'see the build log';
      // A missing build tool shows up as a spawn error; point at the setup check instead of the log.
      const notInstalled = errors.some((e) => isToolMissingMessage(e.message));
      const buttons = notInstalled ? ['Check Setup', 'Show Log'] : ['Show Problems', 'Show Log'];
      const choice = await vscode.window.showErrorMessage(`Overtex: build failed: ${first}`, ...buttons);
      if (choice === 'Check Setup') {
        void vscode.commands.executeCommand('overtex.checkSetup');
      } else if (choice === 'Show Problems') {
        void vscode.commands.executeCommand('workbench.actions.view.problems');
      } else if (choice === 'Show Log') {
        output.show(true);
      }
    }
    return result;
  }

  // ---- PDF and SyncTeX ----

  async function viewPdf(): Promise<void> {
    const main = mainFile();
    if (!main) {
      tellNoDocument('show');
      return;
    }
    const pdf = pdfFor(main);
    if (fs.existsSync(pdf)) {
      await pdfPanel.show(pdf, false, notesFilePath(main));
    } else {
      await build(main);
    }
  }

  async function forwardSearch(): Promise<void> {
    // Run from the PDF or Getting Started, no text editor is active: use the LaTeX file next to it.
    const editor = vscode.window.activeTextEditor ?? vscode.window.visibleTextEditors.find((e) => TEX_LANGUAGES.has(e.document.languageId));
    const main = mainFile();
    if (!main) {
      tellNoDocument('show');
      return;
    }
    if (!editor) {
      void vscode.window.showInformationMessage('Overtex: click a line in your .tex file first, then run Jump to PDF again.');
      return;
    }
    const pdf = pdfFor(main);
    if (!fs.existsSync(pdf)) {
      void vscode.window.showInformationMessage('Overtex: build the project first.');
      return;
    }
    if (pdfPanel.currentPdf !== pdf) {
      await pdfPanel.show(pdf, true, notesFilePath(main));
    }
    const pos = editor.selection.active;
    try {
      const target = await synctex.forward(pdf, editor.document.uri.fsPath, pos.line + 1, pos.character);
      if (target) {
        pdfPanel.reveal(target);
      } else {
        log(`SyncTeX: no PDF location for ${path.basename(editor.document.fileName)}:${pos.line + 1}\n`);
        void vscode.window.showInformationMessage(
          `Overtex: line ${pos.line + 1} of ${path.basename(editor.document.fileName)} has no place in the PDF. Pick a line with text, or build again if you changed the file.`
        );
      }
    } catch (err) {
      reportSynctexError(err);
    }
  }

  async function inverseSearch(pdfFile: string, page: number, x: number, y: number, word?: ClickedWord): Promise<void> {
    try {
      const source = await synctex.inverse(pdfFile, page, x, y);
      if (!source) {
        return;
      }
      const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
      const doc = await vscode.workspace.openTextDocument(toWorkspacePath(source.file, folders, fs.realpathSync.native));
      // SyncTeX knows the line, not the word: find the clicked word on or just before that line.
      const found = word && findWord(doc.getText().split(/\r?\n/), source.line - 1, word);
      const position = found ? new vscode.Position(found.line, found.column) : new vscode.Position(source.line - 1, source.column);
      outlineSync.suppress(doc.uri.fsPath, position.line);
      const viewColumn =
        vscode.window.visibleTextEditors.find((e) => e.document.uri.fsPath === doc.uri.fsPath)?.viewColumn ??
        vscode.window.visibleTextEditors.find((e) => TEX_LANGUAGES.has(e.document.languageId))?.viewColumn ??
        vscode.ViewColumn.One;
      const editor = await vscode.window.showTextDocument(doc, { viewColumn, selection: new vscode.Range(position, position) });
      editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    } catch (err) {
      reportSynctexError(err);
    }
  }

  function reportSynctexError(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    log(`${message}\n`);
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' || /ENOENT/.test(message)) {
      void vscode.window
        .showErrorMessage('Overtex: could not run synctex. Install TeX Live/MiKTeX or set overtex.synctex.path.', 'Check Setup')
        .then((choice) => choice && vscode.commands.executeCommand('overtex.checkSetup'));
    }
  }

  const outlineSync = new OutlineSync({
    mainFile,
    pdfFor,
    shownPdf: () => (pdfPanel.isOpen ? pdfPanel.currentPdf : undefined),
    forward: (pdf, file, line, column) => synctex.forward(pdf, file, line, column),
    reveal: (target) => pdfPanel.reveal(target),
    build: (main) => build(main),
    isBuilding: () => builder.isBuilding,
    onDidEndBuild: onDidEndBuild.event,
    log,
  });
  context.subscriptions.push(outlineSync);

  // ---- Commands ----

  context.subscriptions.push(
    vscode.commands.registerCommand('overtex.build', () => build()),
    vscode.commands.registerCommand('overtex.cancelBuild', () => builder.cancel()),
    vscode.commands.registerCommand('overtex.viewPdf', viewPdf),
    vscode.commands.registerCommand('overtex.viewer.moveToNewWindow', async () => {
      if (!pdfPanel.isOpen) {
        await viewPdf();
      }
      await pdfPanel.moveToNewWindow();
    }),
    vscode.commands.registerCommand('overtex.viewer.present', async () => {
      if (!pdfPanel.isOpen) {
        await viewPdf();
      }
      pdfPanel.present();
    }),
    vscode.commands.registerCommand('overtex.forwardSearch', forwardSearch),
    vscode.commands.registerCommand('overtex.showLog', () => output.show()),
    vscode.commands.registerCommand('overtex.checkSetup', () => checkSetupCommand(output)),
    vscode.commands.registerCommand('overtex.gettingStarted', openWalkthrough),
    vscode.commands.registerCommand('overtex.newDocument', newDocument),
    vscode.commands.registerCommand('overtex.addCitation', () => addCitation(mainFile)),
    vscode.commands.registerCommand('overtex.citeFromZotero', () => citeFromZotero(mainFile)),
    vscode.commands.registerCommand('overtex.exportArxiv', () => exportArxiv(mainFile, build)),
    vscode.commands.registerCommand('overtex.checkSubmission', () => submission.run()),
    vscode.commands.registerCommand('overtex.checkBibliography', (uri?: vscode.Uri) => bibCheck.run(uri instanceof vscode.Uri ? uri : undefined)),
    vscode.commands.registerCommand('overtex.countWords', () => words.run()),
    vscode.commands.registerCommand('overtex.checkGrammar', () => grammar.run()),
    vscode.commands.registerCommand('overtex.compareVersions', (args?: CompareArgs) =>
      requireTrust('Comparing versions')
        ? compareVersionsCommand({ mainFile, saveSources, showPdf: (pdf) => pdfPanel.show(pdf), log, showLog: () => output.show() }, args)
        : undefined
    ),
    vscode.commands.registerCommand('overtex.exportReviewPdf', (args?: ReviewArgs) =>
      requireTrust('Exporting a review PDF')
        ? exportReviewPdfCommand(
            {
              mainFile,
              build,
              inverse: (pdf, page, x, y) => synctex.inverse(pdf, page, x, y),
              saveSources,
              showPdf: (pdf) => pdfPanel.show(pdf),
              log,
              showLog: () => output.show(),
            },
            args
          )
        : undefined
    ),
    vscode.commands.registerCommand('overtex.exportPdfWithNotes', () => exportPdfWithNotesCommand({ mainFile, pdfFor, build })),
    vscode.commands.registerCommand('overtex.viewer.toggleDarkMode', () => pdfPanel.toggleColorScheme()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('overtex.viewer.colorScheme')) {
        pdfPanel.updateColorScheme();
      }
    }),
    vscode.commands.registerCommand('overtex.clean', async () => {
      const main = mainFile();
      if (!main) {
        tellNoDocument('clean up after');
        return;
      }
      if (!requireTrust('Cleaning')) {
        return;
      }
      const problem = await builder.clean(main);
      if (problem) {
        log(`Clean failed: ${problem}\n`);
        const choice = await vscode.window.showErrorMessage(`Overtex: could not remove the auxiliary files: ${problem}`, 'Check Setup', 'Show Log');
        if (choice === 'Check Setup') {
          void vscode.commands.executeCommand('overtex.checkSetup');
        } else if (choice === 'Show Log') {
          output.show(true);
        }
        return;
      }
      diagnostics.clear();
      void vscode.window.setStatusBarMessage('Overtex: auxiliary files removed', 3000);
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      const isSource = TEX_LANGUAGES.has(doc.languageId) || doc.languageId === 'bibtex';
      // Untrusted workspaces skip build-on-save silently instead of warning on every save.
      if (isSource && doc.uri.scheme === 'file' && !savingForBuild && vscode.workspace.isTrusted && settings.buildOnSave()) {
        void build();
      }
    })
  );

  // ---- Status bar only in LaTeX workspaces ----

  const updateStatusVisibility = () => {
    const editor = vscode.window.activeTextEditor;
    if (editor && TEX_LANGUAGES.has(editor.document.languageId)) {
      status.show();
    }
  };
  updateStatusVisibility();
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(updateStatusVisibility));

  latex.whenLatex(() => {
    // The Overtex sidebar (Papers, Labels, History...) shows only in LaTeX windows.
    void vscode.commands.executeCommand('setContext', 'overtex.active', true);
    warnAboutLatexWorkshop(context);
    nudgeIfSetupMissing(context);
  });

  const e2e: OvertexE2e | undefined = e2eEvents && {
    onViewerMessage: e2eEvents.event,
    sendToViewer: (msg) => pdfPanel.postE2e(msg),
    viewerColumn: () => pdfPanel.column,
    restoreViewer: (panel) => pdfPanel.restore(panel),
    paperGroups: () => papers.groups(),
    paperUses: (key) => papers.uses(key),
    labelGroups: () => labels.groups(),
    insertFiles: (files) => insertHelpers.insertFiles(files),
    snapshots: () => history.snapshots(),
    symbolSearch: (query) => symbolPalette.search(query),
    insertSymbol: (cmd, options) => symbolPalette.insert(cmd, options),
    symbolPaletteReady: () => symbolPalette.ready(),
    symbolPaletteSearch: (query) => symbolPalette.webviewSearch(query),
    trackingChanges: () => trackChanges.active(),
    trackedFiles: () => trackChanges.changedFiles(),
    trackedHunks: (file) => trackChanges.hunks(file),
    trackedMarks: (file) => trackChanges.marks(file),
    texlabRunning: () => server.isRunning,
  };

  return {
    version: 1,
    ...(e2e && { e2e }),
    build: (main?: string) => build(main),
    onDidStartBuild: onDidStartBuild.event,
    onDidEndBuild: onDidEndBuild.event,
    viewPdf,
    forwardSearch,
  };
}

/** Creates main.tex in the first workspace folder, or an untitled document when no folder is open. */
async function newDocument(): Promise<void> {
  const pick = await vscode.window.showQuickPick(
    TEMPLATES.map((t) => ({ label: t.label, description: t.description, template: t })),
    { title: 'New LaTeX Document', placeHolder: 'Choose a template' }
  );
  if (!pick) {
    return;
  }
  const template = pick.template;

  let root = vscode.workspace.workspaceFolders?.[0]?.uri;
  const openAfter = !root;
  if (!root) {
    if (template.files.length === 1) {
      const doc = await vscode.workspace.openTextDocument({ language: 'latex', content: template.files[0].content });
      await vscode.window.showTextDocument(doc);
      return;
    }
    const chosen = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      openLabel: 'Create Project Here',
      title: `New ${template.label}: choose a folder`,
    });
    if (!chosen?.[0]) {
      return;
    }
    root = chosen[0];
  }

  const base = root;
  const dir = placeTemplate(template, (rel) => fs.existsSync(path.join(base.fsPath, ...rel.split('/'))));
  const projectDir = dir ? vscode.Uri.joinPath(base, dir) : base;
  for (const file of template.files) {
    await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(projectDir, ...file.path.split('/')), Buffer.from(file.content, 'utf8'));
  }

  if (openAfter) {
    await vscode.commands.executeCommand('vscode.openFolder', projectDir);
    return;
  }
  await vscode.window.showTextDocument(vscode.Uri.joinPath(projectDir, template.main));
  if (dir) {
    void vscode.window.setStatusBarMessage(`Overtex: created the ${template.label.toLowerCase()} in ${dir}/`, 5000);
  }
}

/**
 * Both extensions building on save would run TeX twice on every save. Offer to turn off one
 * of the two auto-builds; stays quiet once either is off.
 */
function warnAboutLatexWorkshop(context: vscode.ExtensionContext): void {
  const key = 'overtex.latexWorkshopWarningDismissed';
  if (context.globalState.get(key)) {
    return;
  }
  const lw = vscode.workspace.getConfiguration('latex-workshop');
  const conflict = hasBuildConflict({
    latexWorkshopInstalled: vscode.extensions.getExtension(LATEX_WORKSHOP_ID) !== undefined,
    latexWorkshopAutoBuild: lw.get<string>(LW_AUTOBUILD_SETTING),
    overtexBuildOnSave: settings.buildOnSave(),
  });
  if (!conflict) {
    return;
  }
  const target = vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  const disableLw = 'Turn Off LaTeX Workshop Auto-Build';
  const disableOvertex = 'Turn Off Overtex Build on Save';
  const dismiss = "Don't Show Again";
  void vscode.window
    .showWarningMessage(
      'Overtex: LaTeX Workshop also builds on save, so every save would run TeX twice. Turn off one of them?',
      disableLw,
      disableOvertex,
      dismiss
    )
    .then(async (choice) => {
      if (choice === disableLw) {
        await lw.update(LW_AUTOBUILD_SETTING, 'never', target);
      } else if (choice === disableOvertex) {
        await vscode.workspace.getConfiguration('overtex').update('build.onSave', false, target);
      } else if (choice === dismiss) {
        await context.globalState.update(key, true);
      }
    });
}

export function deactivate(): Promise<void> | undefined {
  return texlab?.stop();
}
